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

/** A bare count of letters is the length of an input, not a number to reach. */
const TEXT_LENGTH = /^\s*(?:[\w-]+\s+)?(?:characters?|chars?|letters?|digits?|symbols?)\b/i;
/** A line that turns something away past a size or a count names a limit: a check shows it, no measurement can. */
const TURNS_AWAY = /\b(?:reject|refus|ignor|truncat|disallow|forbid|den(?:y|ies|ied)\b)/i;
/** Whether the comparison says when a rule applies ("when there are more than 10 rows, show a pager") and not what to reach. "When 1000 users search, results come in under 500 ms" stays an ask. */
function isCondition(before: string, after: string, atLeast: boolean, bare: boolean): boolean {
  const when = /(?:^|\s)(?:when|whenever|if|unless)\s[^,;:]*$/i.exec(before);
  return when !== null && (atLeast || bare) && (when[0].startsWith(" ") || /^[^.;]*,/.test(after));
}

/** A request line without its list mark, label and check command: the text a NumberAsk's words are cut from. */
const bare = (raw: string): string => raw.replace(/[\x00-\x1f\x7f-\x9f`]+/g, " ").replace(/^\s*acceptance(?:\s+criteria)?(?:\s+\d+)?\s*:\s*/i, "").replace(/^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]\s*)?/, "").replace(/\s*\(check:[^)]*\)\s*\.?\s*$/i, "").replace(/\s+/g, " ").trim();

export function numberAsks(lines: readonly string[]): NumberAsk[] {
  const out: NumberAsk[] = [];
  lines.forEach((raw, i) => {
    const line = bare(raw);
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
      const rest = line.slice(numberEnd), atLeast = AT_LEAST.includes(sense), bare = !unit || unit[0] === "";
      if (!unit && TEXT_LENGTH.test(rest)) continue;
      if ((bare || unit[0] === "B" || unit[0] === "rows") && TURNS_AWAY.test(line)) continue;
      if (isCondition(before, rest, atLeast, bare)) continue;
      const end = unit ? m.index! + all.length : numberEnd;
      const lead = before.trim().replace(/(?:^|\s+)(?:in|is|of|to|at|be|are|takes)$/i, "");
      const what = `${lead} ${line.slice(end).trim()}`.trim().replace(/[\s.,;:!?]+$/, "");
      out.push({ n: i + 1, sense: atLeast ? "at_least" : "at_most", strict: STRICT.includes(sense), value, unit: unit?.[0] ?? "", words: line.slice(m.index, end), what: what || "this line" });
    }
  });
  return out;
}

/** What a number bounds. 1: an argument of a function the repository declares, and the line says what happens then. 2: how far results are from each other.
 *  3: everything else and anything unclear (a unit, a time, a size, a rate, a percentage, a counted thing); it is measured. */
export type NumberClass = 1 | 2 | 3;
/** What happens then, right after the number. A noun after the number names a counted thing, so nothing may stand between but the other side of a range. */
const OUTCOME = /^(?:\s+or\s+(?:above|over|below|under|more\s+than|less\s+than)\s+[\w -]{1,40}?)?\s*\)?\s*,?\s*(?:then\s+)?(?:it\s+)?(?:(?:must|should|shall|will|does|has\s+to|is\s+to)\s+)?(?:not\s+)?(?:returns?|raises?|throws?|exits?|gives?|yields?|errors|fails)\b/i;
const DIFFER = /\bdiffer(?:s|ing)?(?:\s+from\s+(?:each\s+other|one\s+another))?\s+by$/i;
const APART = /^\s*(?:apart|of\s+each\s+other|of\s+one\s+another)\b/i;
const NOTHING_COUNTED = /^\s*(?:[.,;:)]|$)/;

/** The class of one number of a line. `params`: the parameter names of the functions the repository declares. */
export function numberClass(raw: string, ask: NumberAsk, params: readonly string[]): NumberClass {
  const line = bare(raw), at = line.indexOf(ask.words);
  if (ask.unit !== "" || at < 0 || line.indexOf(ask.words, at + 1) >= 0) return 3;
  const before = line.slice(0, at).trim(), rest = line.slice(at + ask.words.length);
  if (APART.test(rest) || (DIFFER.test(before) && NOTHING_COUNTED.test(rest))) return 2;
  const said = before.replace(/[\s("']+$/, "").replace(/(?:\s+(?:that|which))?(?:\s+(?:is|of))$/i, "").split(/[\s("']+/);
  const name = (s: string): string => s.toLowerCase().replace(/_/g, ""), declared = new Set(params.map(name).filter(Boolean));
  const named = declared.has(name(said.at(-1) ?? "")) || (said.length > 1 && declared.has(name(said.slice(-2).join(""))));
  return named && OUTCOME.test(rest) ? 1 : 3;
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

const WORST_FIRST: readonly GaugeVerdict[] = ["not_measured", "not_met", "within_spread", "met"];
/** Loki's own steps of the value ask start with it (engine10/proof_rerun.ts). */
export const VALUE_STEP = "loki value ";
/** Whether a step measures this number: one of Loki's own names the limit it was read against, and says nothing of another. A step of a session is taken at its line. */
function measures(name: string | undefined, a: NumberAsk): boolean {
  if (!name?.startsWith(VALUE_STEP)) return true;
  const m = / ([<>])=? (\S+)$/.exec(name); return m !== null && (m[1] === "<") === (a.sense === "at_most") && Number(m[2]) === a.value && a.unit === "";
}
/** The measuring step that decides one number of a line (`asked`, an entry of `wanted`): the worst of the line's steps whose unit compares, as one failing check decides a line.
 *  A line with several numbers of one unit and as many steps takes them in order. null: the line has no step. */
export function judged<T extends { n: number; name?: string; unit: string; values: readonly number[] }>(asked: NumberAsk, wanted: readonly NumberAsk[], steps: readonly T[]): { step: T; side: GaugeSide | null; verdict: GaugeVerdict; missing: string } | null {
  const mine = steps.filter((s) => s.n === asked.n && measures(s.name, asked)), fits = mine.filter((s) => inUnit(1, s.unit, asked.unit) !== null);
  const peers = wanted.filter((a) => a.n === asked.n && a.unit === asked.unit);
  const own = peers.length > 1 && peers.length === fits.length ? [fits[peers.indexOf(asked)]!] : fits.length ? fits : mine;
  const all = own.map((step) => {
    const side = sideOf(step.values);
    return { step, side, ...gaugeVerdict(asked, side, step.unit) };
  });
  return all.sort((a, b) => WORST_FIRST.indexOf(a.verdict) - WORST_FIRST.indexOf(b.verdict))[0] ?? null;
}
/** Whether a run of a kept proof script on another tree still shows its line `k`: a passing check, none that fails, and each number the line names still met by the steps that
 *  measured it. A script kept before numbers were measured has no such step and is judged by its checks alone. */
export function lineHolds(r: { refused?: string; lines: Record<string, { proved: number; failed: number }>; measures?: readonly { n: number; name?: string; unit: string; values: readonly number[] }[] } | null, k: number, line: string): boolean {
  const e = r && !r.refused ? r.lines[String(k)] : undefined;
  if (!e || e.proved < 1 || e.failed > 0) return false;
  const steps = (r!.measures ?? []).filter((m) => m.n === k), wanted = numberAsks([line]).map((a) => ({ ...a, n: k }));
  return !steps.length || wanted.every((a) => judged(a, wanted, steps)?.verdict === "met");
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
