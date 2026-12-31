import "./home-guard.ts";
// New file: the pure rows of util/gauge.ts need no repository (checker-rules.ts builds repositories). Run by tests/min/false-verified.sh: no model, no network.
// Prints "PASS: <row>" or "FAIL: <row>: <why>", then "GAUGE-DONE". Usage: bun gauge.ts <repo root> <tmp dir>
import { join } from "node:path";
import type { Gauge, NumberAsk } from "../../../loki-ts/src/util/gauge.ts";

const [, , ROOT, TMP] = process.argv;
const src = (p: string) => import(join(ROOT!, "loki-ts/src", p));
const g: typeof import("../../../loki-ts/src/util/gauge.ts") = await src("util/gauge.ts");
const card = await src("util/intent_card.ts");
const expect = (row: string, cond: boolean, why: unknown): void => console.log(cond ? `  PASS: ${row}` : `  FAIL: ${row}: ${typeof why === "string" ? why : JSON.stringify(why)}`);
const one = (line: string): NumberAsk => g.numberAsks([line])[0]!;
const is = (line: string, want: Partial<NumberAsk>): boolean => {
  const a = one(line) as unknown as Record<string, unknown> | undefined;
  return !!a && Object.entries(want).every(([k, v]) => a[k] === v);
};

const first = g.numberAsks(["the search page answers in under 500 ms"]);
expect("gauge: a time ask is read", first.length === 1 && is("the search page answers in under 500 ms", { n: 1, sense: "at_most", strict: true, value: 500, unit: "ms", words: "under 500 ms", what: "the search page answers" }), first);
const not = ["closes #500", "listens on port 8080", "returns status 404", "version 2.3", "above 2.3.1", "before 2026-01-05", "overflow 500 items", "not more than 5 retries"];
expect("gauge: a number alone is no ask", g.numberAsks(not).length === 0, g.numberAsks(not));
expect("gauge: units are canonical", is("at most 2 s", { value: 2000, unit: "ms", strict: false }) && is("up to 10 MB", { value: 10000000, unit: "B" }) && is("at least 1 MiB", { value: 1048576, unit: "B" }) && is("over 90%", { sense: "at_least", strict: true, unit: "%" }), g.numberAsks(["at most 2 s", "up to 10 MB", "at least 1 MiB", "over 90%"]));
expect("gauge: no more than is a ceiling", is("no more than 5 errors", { sense: "at_most", value: 5 }), one("no more than 5 errors"));
// Plant: numberAsks without isCondition, TEXT_LENGTH or TURNS_AWAY; an ordinary input rule is then held until something measures it.
const rules = ["a password has at least 8 characters", "rejects files over 10 MB", "shows a pager when there are more than 10 items", "When the list has more than 10 items, it shows a pager"];
expect("gauge: a rule about what comes in is no ask", g.numberAsks(rules).length === 0, g.numberAsks(rules));
expect("gauge: a goal beside a condition stays an ask", is("When 1000 users search, results come in under 500 ms", { value: 500 }) && is("results come in under 500 ms when there are 1000 users", { value: 500 }) && is("rejects a wrong password in under 200 ms", { value: 200 }), "a goal was dropped");
// Plant: the loop stopping at the first number; the second is then neither measured nor said.
const both = g.numberAsks(["p50 under 200 ms and p95 under 500 ms"]), step = (v: number) => ({ n: 1, unit: "ms", values: [v, v, v] });
expect("gauge: each number of a line is asked and has its own step", both.length === 2 && g.judged(both[0]!, both, [step(150), step(450)])?.verdict === "met" && g.judged(both[1]!, both, [step(150), step(450)])?.verdict === "met" && g.judged(both[0]!, both, [step(450)])?.verdict === "not_met", both);
// Plant: judged taking the first step; a slow second one is then never read.
const wanted = g.numberAsks(["answers in under 500 ms"]);
expect("gauge: the worst step of a line decides it", g.judged(wanted[0]!, wanted, [step(100), step(900)])?.verdict === "not_met" && g.judged(wanted[0]!, wanted, [step(100), { n: 1, unit: "ms", values: [] }])?.verdict === "not_measured" && g.judged(wanted[0]!, wanted, []) === null, "judged");
// Plant: lineHolds reading the checks alone; a merge that made the number worse then stays proven.
const again = (values: number[] | null, failed = 0) => ({ lines: { "2": { proved: 1, failed } }, ...(values ? { measures: [{ n: 2, unit: "ms", values }] } : {}) });
const holds = [again([100, 100, 100]), again([900, 900, 900]), again([]), again(null), again([100, 100, 100], 1), null].map((r) => g.lineHolds(r, 2, "[L1] answers in under 500 ms"));
expect("gauge: a line is shown again on a merged tree only when its number still is; an older script is judged by its checks", JSON.stringify(holds) === "[true,false,false,true,false,false]", holds);
const mid = g.sideOf([400, 410, 445]);
expect("gauge: fewer than three values are no side, NaN is dropped", g.sideOf([1, 2]) === null && g.sideOf([1, 2, NaN]) === null && mid?.mid === 410 && mid.spread === 45, mid);
const side = (m: number, spread = 35) => ({ values: [m, m, m], mid: m, spread });
const under = one("under 500 ms"), upTo = one("at most 500 ms"), least = one("over 500 rows"), atLeast = one("at least 500 rows");
const v = (a: NumberAsk, m: number, u = a.unit) => g.gaugeVerdict(a, side(m), u);
expect("gauge: a ceiling is met only beyond the spread", v(under, 480).verdict === "within_spread" && v(under, 410).verdict === "met" && v(under, 590).missing === "90 ms over" && v(upTo, 465).verdict === "met" && v(under, 465).verdict === "within_spread", [v(under, 480), v(under, 590)]);
expect("gauge: a floor is met only beyond the spread", v(least, 520).verdict === "within_spread" && v(least, 590).verdict === "met" && v(least, 410).missing === "90 rows under" && v(atLeast, 535).verdict === "met" && v(least, 535).verdict === "within_spread", [v(least, 520), v(least, 410)]);
const secs = g.gaugeVerdict(under, { values: [0.41, 0.41, 0.41], mid: 0.41, spread: 0.01 }, "s"), rows = g.gaugeVerdict(under, side(3), "rows");
expect("gauge: units convert or are named", secs.verdict === "met" && rows.verdict === "not_measured" && rows.missing === "measured in rows, asked in ms", [secs, rows]);
const gauge = (before: number | null, after: number | null, unit = "ms"): Gauge => {
  const a = after === null ? null : side(after);
  return { n: 1, name: "search", unit: "ms", command: "c", asked: under, before: before === null ? null : side(before), after: a, ...g.gaugeVerdict(under, a, unit) };
};
const said = [gauge(640, 410), gauge(640, 590), gauge(640, 480), gauge(null, null), gauge(640, 410, "rows")].map(g.gaugeLine);
const want = [
  "asked under 500 ms | before 640 ms | after 410 ms, moves by 35 ms by itself | met",
  "asked under 500 ms | before 640 ms | after 590 ms, moves by 35 ms by itself | not met: 90 ms over",
  "asked under 500 ms | before 640 ms | after 480 ms, moves by 35 ms by itself | not shown: 480 ms is inside the 35 ms it moves by itself",
  "asked under 500 ms | before not measured | after not measured | not measured: it was not measured 3 times or more",
  "asked under 500 ms | before 640 ms | after 410 ms, moves by 35 ms by itself | not measured: measured in rows, asked in ms",
];
expect("gauge: one sentence for every surface", JSON.stringify(said) === JSON.stringify(want), said);
const understood = (lines: [string, string][]) => ({ title: "t", acceptance: lines.map(([source, line]) => ({ source, line, from: "x" })), assumptions: [{ assumption: "a", evidence: "" }] });
const c: string[] = card.understandCard(understood([["stated", "the page answers in under 500 ms"], ["added", "keeps under 2 s"]]));
const numbers = c.filter((l) => l.startsWith("Number:"));
expect("gauge: the card names the numbers of the Acceptance lines only", numbers.length === 1 && numbers[0] === "Number: the page answers, asked under 500 ms. Loki measures it on the code before and after the change." && c.indexOf(numbers[0]!) === c.length - 2 && card.acceptanceLines({ intent_card: c }).length === 1, c);
const runs = [undefined, "7", "2", "abc", "3.5"].map((x) => g.gaugeRuns({ LOKI_E10_GAUGE_RUNS: x }));
expect("gauge: runs are 3 or more, else 5", JSON.stringify(runs) === "[5,7,5,5,5]", runs);
expect("gauge: worse means beyond the larger spread", g.worseThan("at_most", side(400, 20), side(450, 30)) && !g.worseThan("at_most", side(400, 20), side(425, 30)) && g.worseThan("at_least", side(450, 20), side(400, 30)) && !g.worseThan("at_least", side(425, 20), side(400, 30)), "worseThan");
const hostile: string[] = card.understandCard(understood([["stated", "page \x1b[31m loads under 2 s"]]));
expect("gauge: a card line carries no control character", hostile.some((l) => l.startsWith("Number:")) && !hostile.some((l) => l.startsWith("Number:") && l.includes("\x1b")), hostile);

// What a number bounds. Plant: numberClass returning 1 or 2 for a counted thing or a unit; a query count is then never measured.
const PARAMS = ["page", "per_page", "parts", "total", "retries", "timeout", "rate", "limit"];
const classes = (line: string, params: readonly string[] = PARAMS): number[] => g.numberAsks([line]).map((a) => g.numberClass(line, a, params));
const all = (row: string, want: 1 | 2 | 3, lines: string[], params?: readonly string[]): void => {
  const got = lines.map((l) => [l, classes(l, params)] as const);
  expect(row, got.every(([, c]) => c.length > 0 && c.every((x) => x === want)), got);
};
all("gauge: class 1, a bound on an argument with the outcome said", 1, ["per_page below 1 raises ValueError", "An out-of-range page (below 1 or above the page count) returns an empty list", "page < 1 returns []", "a page that is below 1 returns nothing", "per page under 1, it must raise ValueError"]);
all("gauge: class 2, how far results are from each other", 2, ["split_cents(100, 3) == [34, 33, 33]; shares sum to total, differ by at most 1, larger first", "the shares differ from each other by no more than 2.", "all shares are within 1 of each other", "the shares are at most 1 apart"], []);
all("gauge: class 3, a counted thing is measured", 3, ["at most 3 queries per page", "a page takes at most 3 queries", "retries at most 3 requests and then raises", "at most 1 retry", "the shares differ by at most 1 cent"]);
all("gauge: class 3, a unit, a time, a size, a rate and a percentage are measured", 3, ["timeout under 2 s returns None", "limit below 1 MB raises", "rate above 50% returns 429", "limit above 100 rows returns an error", "the runs differ by at most 5 ms", "rate at most 5 per second"]);
all("gauge: class 3, anything unclear is measured", 3, ["page below 1", "a price below 1 returns nothing", "answers with at most 3 returns", "page below 1 shows nothing and page below 1 returns []"]);
expect("gauge: class 1 needs a declared parameter", JSON.stringify(classes("per_page below 1 raises ValueError", [])) === "[3]", classes("per_page below 1 raises ValueError", []));

// The receipt (run_outputs.ts gaugesBlock, receiptNumbers; seal.ts renderReceiptMd).
const ro = await src("util/run_outputs.ts"), seal = await src("engine10/stages/seal.ts"), same = (s: string): string => s;
const LINE = "answers in under 500 ms", measured = (over: Partial<Gauge> = {}): Gauge => ({ n: 1, name: "answer time", unit: "ms", command: "bench.sh", asked: one(LINE), before: side(640, 20), after: side(410, 35), verdict: "met", missing: "", ...over });
const md = (over: Record<string, unknown>): string => seal.renderReceiptMd({ run_id: "r", base_sha: "b", head_sha: "h", receipt_sha256: "s", verdict: "VERIFIED", provider: "p", model: "m", cost: { usd: 0, measured_sessions: 0, total_sessions: 0, partial_usd: 0 }, time: { wall_s: 1 }, checks: [], evidence: [], not_proven: [], verification: {}, ...over });
const withNumber = md(ro.gaugesBlock([measured()], [LINE], [], same));
// Plant: renderReceiptMd without its Numbers section.
expect("gauge: the receipt page has one line per number", withNumber.includes("### Numbers\n- asked under 500 ms | before 640 ms | after 410 ms, moves by 35 ms by itself | met"), withNumber.slice(-400));
expect("gauge: a receipt without a number has no section and no field", !md({}).includes("### Numbers") && JSON.stringify(ro.gaugesBlock([], [LINE], [], same)) === "{}", md({}).slice(-300));
const gone = ro.gaugesBlock([measured({ after: null, verdict: "not_measured", missing: "x" })], [LINE], [], same).gauges[0];
expect("gauge: a missing side is null, never 0", gone.after === null && gone.said.includes("after not measured"), gone);
// Plant: gaugesBlock without the filter on n; a remembered number then reads as a line of the task.
const zero = ro.gaugesBlock([measured({ n: 0 })], [LINE], ["answer time got worse"], same);
expect("gauge: a remembered number has no line of its own, only its sentence", zero.gauges === undefined && zero.gauges_worse.length === 1, zero);
const dirty = ro.gaugesBlock([measured({ name: "a\nSECRET" })], [LINE], [], (s: string) => s.replace("SECRET", "***")).gauges[0];
expect("gauge: a name goes out masked and on one line", dirty.name === "a ***", dirty);
// Plant: gaugeProof without its loop over the steps numbered 0.
const pr = await src("engine10/proof_rerun.ts"), head = { exit: 0, seconds: 1, proved: 0, failed: 0, tail: "", script_chars: 1, stopped: 0, left: 0, lines: {}, measures: [{ n: 0, name: "start time", unit: "ms", command: "time -- app --version", values: [40, 41, 42] }] };
const kept: Gauge[] = await pr.gaugeProof(join(TMP!, "gauge-none"), join(TMP!, "gauge-none"), undefined, head, ["the page has a title"]);
expect("gauge: a step numbered 0 is measured though no line asks for it", kept.length === 1 && kept[0]!.n === 0 && kept[0]!.after?.mid === 41 && kept[0]!.verdict === "not_measured", kept);
console.log("GAUGE-DONE");
