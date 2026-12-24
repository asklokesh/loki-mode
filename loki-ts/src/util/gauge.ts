// New file: no file owns reading a number out of a request line or deciding "met beyond the spread"; intent_card.ts and proof_rerun.ts both import it, so it imports nothing.
export type GaugeSense = "at_most" | "at_least";
/** One number a line asks for. n is the 1-based index of the acceptance line. */
export interface NumberAsk { n: number; sense: GaugeSense; strict: boolean; value: number; unit: string; words: string; what: string }
export type GaugeVerdict = "met" | "within_spread" | "not_met" | "not_measured";
export interface GaugeSide { values: number[]; mid: number; spread: number }
export interface Gauge { n: number; name: string; unit: string; command: string; asked: NumberAsk; before: GaugeSide | null; after: GaugeSide | null; verdict: GaugeVerdict; missing: string }
export const GAUGE_MIN_RUNS = 3;
export const gaugeRuns = (env: NodeJS.ProcessEnv = process.env): number => {
  const v = env["LOKI_E10_GAUGE_RUNS"] ?? "";
  return /^\d+$/.test(v) && Number(v) >= GAUGE_MIN_RUNS ? Number(v) : 5;
};

/** Every written spelling: [canonical unit, factor to it]. */
const UNITS = new Map<string, readonly [string, number]>([["", ["", 1]]]);
for (const [unit, factor, words] of [
  ["ms", 1, "ms millisecond milliseconds"], ["ms", 1000, "s sec secs second seconds"], ["ms", 60000, "min mins minute minutes"], ["ms", 3600000, "h hour hours"],
  ["B", 1, "B byte bytes"], ["B", 1000, "kB KB"], ["B", 1e6, "MB"], ["B", 1e9, "GB"], ["B", 1024, "KiB"], ["B", 1048576, "MiB"], ["B", 1073741824, "GiB"],
  ["%", 1, "% percent"], ["rows", 1, "row rows"],
] as const) for (const w of words.split(" ")) UNITS.set(w, [unit, factor]);
/** Units Loki cannot convert: a number carrying one is not read, so it is never taken for a plain count. */
const UNREAD_UNITS = /^(?:ns|us|days?|weeks?|months?|years?|TB|TiB|Mb|Gb|kb)$/;

const SENSE = /(?:(?<![A-Za-z])(no\s+more\s+than|no\s+less\s+than|less\s+than|more\s+than|at\s+most|at\s+least|up\s+to|under|below|within|over|above)(?![A-Za-z])|(?<![-=<>!])(<=|>=|<|>)(?![-=<>]))\s*(\d{1,3}(?:,\d{3})+(?!\d)|\d+)(\.\d+)?(?:(\s*)([A-Za-z]+|%))?/gi;
const AT_LEAST: readonly string[] = ["at least", "over", "above", "more than", "no less than", ">", ">="];
const STRICT: readonly string[] = ["under", "below", "less than", "over", "above", "more than", "<", ">"];

export function numberAsks(lines: readonly string[]): NumberAsk[] {
  const out: NumberAsk[] = [];
  lines.forEach((raw, i) => {
    const line = raw.replace(/[\x00-\x1f\x7f-\x9f`]+/g, " ").replace(/^\s*acceptance(?:\s+criteria)?(?:\s+\d+)?\s*:\s*/i, "").replace(/^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s*)?/, "").replace(/\s*\(check:[^)]*\)\s*\.?\s*$/i, "").replace(/\s+/g, " ").trim();
    for (const m of line.matchAll(SENSE)) {
      const [all, word, symbol, whole, fraction = "", gap = "", tail = ""] = m;
      const sense = (word ?? symbol!).toLowerCase().replace(/\s+/g, " "), before = line.slice(0, m.index);
      const unit = UNITS.get(tail), glued = tail !== "" && gap === "";
      if (/(?:\bnot|n['’]t)\s+$/i.test(before) || /\bversions?\s*$/i.test(before)) continue;
      if (UNREAD_UNITS.test(tail) || (glued && !unit)) continue;
      // Where the number itself ends, to see whether it is really a version, a date, a time or a fraction.
      const numberEnd = m.index! + all.length - tail.length - gap.length;
      if (/^(?:[.\-/:,]\d|-[A-Za-z]|_)/.test(line.slice(numberEnd))) continue;
      if (fraction && !unit) continue;
      const value = Number(whole!.replace(/,/g, "") + fraction) * (unit?.[1] ?? 1);
      if (!Number.isFinite(value)) continue;
      const end = unit ? m.index! + all.length : numberEnd;
      const lead = before.trim().replace(/(?:^|\s+)(?:in|is|of|to|at|be|are|takes)$/i, "");
      const what = `${lead} ${line.slice(end).trim()}`.trim().replace(/[\s.,;:!?]+$/, "");
      out.push({ n: i + 1, sense: AT_LEAST.includes(sense) ? "at_least" : "at_most", strict: STRICT.includes(sense), value, unit: unit?.[0] ?? "", words: line.slice(m.index, end), what: what || "this line" });
      break; // one number per line: a Gauge is found by n
    }
  });
  return out;
}

export function sideOf(values: readonly number[]): GaugeSide | null {
  const kept = values.filter((v) => Number.isFinite(v));
  if (kept.length < GAUGE_MIN_RUNS) return null;
  const s = [...kept].sort((a, b) => a - b), half = Math.floor(s.length / 2);
  const mid = s.length % 2 ? s[half]! : (s[half - 1]! + s[half]!) / 2;
  return { values: kept, mid, spread: s[s.length - 1]! - s[0]! };
}

export function inUnit(value: number, from: string, to: string): number | null {
  const a = UNITS.get(from), b = UNITS.get(to);
  return a && b && a[0] === b[0] ? (value * a[1]) / b[1] : null;
}

const amount = (v: number, unit: string): string => `${Math.round(v * 100) / 100}${unit === "" ? "" : unit === "%" ? "%" : ` ${unit}`}`;

export function gaugeVerdict(asked: NumberAsk, after: GaugeSide | null, measuredUnit: string): { verdict: GaugeVerdict; missing: string } {
  if (!after) return { verdict: "not_measured", missing: `it was not measured ${GAUGE_MIN_RUNS} times or more` };
  const mid = inUnit(after.mid, measuredUnit, asked.unit), spread = inUnit(after.spread, measuredUnit, asked.unit);
  if (mid === null || spread === null) return { verdict: "not_measured", missing: `measured in ${measuredUnit || "a plain count"}, asked in ${asked.unit || "a plain count"}` };
  const most = asked.sense === "at_most";
  const meets = (v: number): boolean => (!asked.strict && v === asked.value) || (most ? v < asked.value : v > asked.value);
  if (!meets(mid)) {
    const off = Math.abs(mid - asked.value);
    return { verdict: "not_met", missing: off === 0 ? "equal to the number asked" : `${amount(off, asked.unit)} ${most ? "over" : "under"}` };
  }
  if (meets(most ? mid + spread : mid - spread)) return { verdict: "met", missing: "" };
  return { verdict: "within_spread", missing: `${amount(mid, asked.unit)} is inside the ${amount(spread, asked.unit)} it moves by itself` };
}

export function gaugeLine(g: Gauge): string {
  const before = g.before ? amount(g.before.mid, g.unit) : "not measured";
  const after = g.after ? `${amount(g.after.mid, g.unit)}, moves by ${amount(g.after.spread, g.unit)} by itself` : "not measured";
  const ending = g.verdict === "met" ? "met" : `${g.verdict === "not_met" ? "not met" : g.verdict === "within_spread" ? "not shown" : "not measured"}: ${g.missing}`;
  return `asked ${g.asked.words} | before ${before} | after ${after} | ${ending}`;
}

export function numberCardLine(a: NumberAsk): string {
  return `Number: ${a.what}, asked ${a.words}. Loki measures it on the code before and after the change.`;
}

export function worseThan(sense: GaugeSense, before: GaugeSide, after: GaugeSide): boolean {
  const moved = sense === "at_most" ? after.mid - before.mid : before.mid - after.mid;
  return moved > Math.max(before.spread, after.spread);
}
