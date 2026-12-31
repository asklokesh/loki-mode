import "./home-guard.ts";
// The price first, on stored records only (no model, no Hub process, no network). Run as: HOME=<throwaway> bun tests/min/fixtures/price-first.ts <repo root> <scratch dir>
// What each leg holds to:
//   PF1 five or more past quotes here, four of the last five real costs inside their quote: the number is shown
//   PF2 three of the last five inside: no number, the one sentence "No number: the last 5 quotes here held for 3."
//   PF3 fewer than five past quotes here: the number is shown whatever they did
//   PF4 an empty table gives no number for a first run, and the shipped table holds only rows that name a file of this repository
//   PF5 a row of other projects is quoted for its size as "from N runs of this size in other projects"; a size with no row, or a row under five runs, gives the sentence
//   PF6 GET /v1/cost/run's end cost equals the cost ledger's figure for the same run
//   PF7 a run with no stored cost answers null for its cost, its pace and its price per line, never 0
//   PF8 while a run goes: what it has cost, and "at this pace about $X" only when the quote carries minutes
//   PF9 at the end: the cost per line that holds, per merged change with every try, and what went into retries; another organisation's run is not found
// Plants (each restored): TRACK_HELD 4 -> 3 turns PF2 red; otherBands without the OTHER_MIN test turns PF5 red; storedCost returning 0 for no cost turns PF7 red.
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!, scratch = process.argv[3]!;
if (!root || !scratch) { console.error("usage: price-first.ts <repo root> <scratch dir>"); process.exit(2); }
const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const cp = await import(`${root}/loki-ts/src/runner/router/cost_preview.ts`);
const led = await import(`${root}/packages/control-plane/src/server/routes/cost_ledger.ts`);
const { openDb } = await import(`${root}/packages/control-plane/src/db/migrate.ts`);
const schema = await import(`${root}/packages/control-plane/src/db/schema.ts`);
const { projectRun } = await import(`${root}/packages/control-plane/src/server/runs.ts`);

// ---- stored receipts: one folder per past run, each with the quote it was given and what it cost ----
mkdirSync(scratch, { recursive: true });
const folder = (name: string, quote: [number, number], actual: number): string => {
  const d = join(scratch, name); mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "receipt.json"), JSON.stringify({ cost_preview: { estimate: { usd_low: quote[0], usd_high: quote[1], usd_mid: (quote[0] + quote[1]) / 2 }, actual: { usd: actual } } }));
  return d;
};
const track = (tag: string, actuals: number[]): { n: number; within: number } => cp.quoteTrack(actuals.map((a, i) => folder(`${tag}-${i}`, [1, 3], a)));
const finished = Array.from({ length: 6 }, (_, i) => ({ run: `r${i}`, usd: 2, wallS: 600, size: "small" }));
const sentence = "estimate: No number: the last 5 quotes here held for 3.";

const four = cp.estimateOf(finished, track("four", [9, 2, 2, 2, 2, 5]), []); // the oldest of six does not count: only the last five quotes
say("PF1 four of the last five inside their quote shows the number", four.ok === true && cp.bandFor(four) !== null && !cp.startText(four).includes("No number"), [four.ok, cp.startText(four)]);
const three = cp.estimateOf(finished, track("three", [2, 2, 2, 5, 5]), []);
say("PF2 three of the last five inside shows the sentence and no number", three.ok === false && three.why === "quotes-missed" && cp.bandFor(three) === null && cp.startText(three) === sentence && cp.noNumber(three) === "No number: the last 5 quotes here held for 3.", [three, cp.startText(three)]);
const few = cp.estimateOf(finished, track("few", [9, 9, 9, 2]), []);
say("PF3 four past quotes, three of them missed: still a number (the bar needs five)", few.ok === true && cp.bandFor(few) !== null, [few.ok, cp.startText(few)]);

// ---- the table of other projects ----
const shipped = JSON.parse(readFileSync(`${root}/loki-ts/data/run-costs.json`, "utf8")) as { v: number; rows: { size: string; source: string }[] };
const empty = cp.estimateOf([], { n: 0, within: 0 }, []);
say("PF4 an empty table gives no number for a first run, only the sentence", empty.ok === false && cp.bandFor({ ...empty, size: "small" }) === null && cp.startText({ ...empty, size: "small" }) === "estimate: No number yet for a first run of this size.", cp.startText({ ...empty, size: "small" }));
say("PF4b every shipped row names a file of this repository it was copied from, and has five or more runs", shipped.v === 1 && Array.isArray(shipped.rows) && shipped.rows.every((r) => typeof r.source === "string" && existsSync(join(root, r.source)) && (cp.otherBands(shipped.rows)[r.size]?.runs ?? 0) >= 5), shipped);
const rows = [{ size: "small", runs: 6, usd: [1, 3], wall_s: [120, 600], source: "tests/min/fixtures/price-first.ts" }, { size: "large", runs: 4, usd: [9, 20], wall_s: null, source: "tests/min/fixtures/price-first.ts" }];
const first = cp.estimateOf([], { n: 0, within: 0 }, rows);
const smallText = cp.startText({ ...first, size: "small" }), largeText = cp.startText({ ...first, size: "large" }), normalText = cp.startText({ ...first, size: "normal" });
say("PF5 a row of the size is quoted as from N runs in other projects; a row under five runs, or no row, gives the sentence", smallText.includes("from 6 runs of this size in other projects") && smallText.includes("$1.00 to $3.00") && !smallText.includes("typically") && largeText === "estimate: No number yet for a first run of this size." && normalText === largeText, [smallText, largeText]);

// ---- the run's own price ----
const { sqlite, db } = openDb(join(scratch, "hub.db"));
type Ev = { v: 1; seq: number; ts: string; run: string; type: string; stage: string | null; data: Record<string, unknown> };
function store(runId: string, list: Ev[], prUrl?: string, merged?: boolean): void {
  const evs = list.map((e, i) => ({ ...e, seq: i })); // a log counts from 0
  evs.forEach((e) => db.insert(schema.events).values({ sourceId: "s1", runId, seq: e.seq, ts: e.ts, type: e.type, stage: e.stage, data: e.data, lineSha256: `x${e.seq}`, receivedAt: e.ts }).run());
  db.insert(schema.runs).values(projectRun(evs as never, "s1", runId)).run();
  if (prUrl) db.insert(schema.prState).values({ prUrl, state: merged ? "merged" : "open", mergedAt: merged ? "2026-12-01T00:00:00Z" : null, checkedAt: "2026-12-01T00:00:00Z" }).run();
}
const at = (m: number): string => new Date(Date.parse("2026-12-01T00:00:00Z") + m * 60000).toISOString();
const ev = (runId: string, seq: number, m: number, type: string, data: Record<string, unknown> = {}, stage: string | null = null): Ev => ({ v: 1, seq, ts: at(m), run: runId, type, stage, data });
const quote = { ok: true, est: { from: "here", runs: 6, usd: [1, 3], usd_mid: 2, wall_s: [900, 2700], wall_mid_s: 1800 } };
const started = (id: string, extra: Record<string, unknown> = {}): Ev => ev(id, 1, 0, "run.started", { origin_repo: "acme/api", change_id: "chg-1", quote, ...extra });

// a finished run: two tries of one change, the first failed and cost 1.00, the second cost 1.25 of which 0.25 was a fix round; its pull request merged
const fail = [started("rA"), ev("rA", 2, 5, "cost", { usd: 1 }, "implement"), ev("rA", 3, 6, "run.completed", { verdict: "FAILED", cost_usd: 1 })];
const good = [started("rB"), ev("rB", 2, 5, "cost", { usd: 1 }, "implement"), ev("rB", 3, 8, "fix.round", {}, "fix"), ev("rB", 4, 9, "cost", { usd: 0.25 }, "fix"), ev("rB", 5, 10, "run.completed", { verdict: "NOT_PROVEN", cost_usd: 1.25, pr_url: "https://example.test/acme/api/pull/7" })];
store("rA", fail); store("rB", good, "https://example.test/acme/api/pull/7", true);
const end = led.runCostOf(db, "s1", "rB");
const rd = join(scratch, "runs", "rB"); mkdirSync(rd, { recursive: true });
writeFileSync(join(rd, "receipt.json"), JSON.stringify({ run_id: "rB", cost: { usd: 1.25 }, verdict: "NOT_PROVEN" }));
const ledger = led.costTimeline(join(scratch, "loki"), { runs: [rd] }).runs[0];
say("PF6 the end cost equals the cost ledger's figure for the same run", end !== null && ledger?.cost_usd === 1.25 && end.spent_usd === ledger.cost_usd, [end?.spent_usd, ledger?.cost_usd]);
say("PF9 at the end: cost per merged change counts the failed try; own retries are the fix round's money; the quote is named", end?.running === false && end.bought?.merged === true && end.bought.tries === 2 && end.bought.per_merged_usd === 2.25 && end.bought.own_retries_usd === 0.25 && end.quoted?.from === "here" && end.quoted.usd_high === 3, end);

// a run with no stored cost, finished and running
store("rC", [ev("rC", 1, 0, "run.started", { origin_repo: "acme/api", change_id: "chg-2" }), ev("rC", 2, 3, "run.completed", { verdict: "FAILED" })]);
const none = led.runCostOf(db, "s1", "rC");
say("PF7 a run with no stored cost answers null for cost, pace and price per line, never 0", none !== null && none.spent_usd === null && none.pace?.usd === null && none.bought?.per_line_usd === null && none.bought.per_merged_usd === null && led.storedCost({ costUsd: null, partialUsd: 0, tampered: 0 }) === null, none);

// a run still going, ten minutes in, with 0.5 spent and a quote of 30 minutes
store("rD", [started("rD", { change_id: "chg-3" }), ev("rD", 2, 9, "cost", { usd: 0.5 }, "implement")]);
const going = led.runCostOf(db, "s1", "rD", undefined, Date.parse(at(10)));
say("PF8 a run that goes: it has cost 0.50 in 10 minutes, at this pace about 1.50 for the 30 minutes quoted", going?.running === true && going.spent_usd === 0.5 && going.minutes === 10 && going.pace?.usd === 1.5 && going.pace.say.includes("at this pace about $1.50") && going.bought === null, going);
store("rE", [ev("rE", 1, 0, "run.started", { origin_repo: "acme/api", change_id: "chg-4" }), ev("rE", 2, 4, "cost", { usd: 0.5 }, "implement")]);
const noQuote = led.runCostOf(db, "s1", "rE", undefined, Date.parse(at(10)));
say("PF8b with no minutes in the quote it says only what the run has cost", noQuote?.pace?.usd === null && noQuote.pace.say === "Has cost $0.50 in 10 minutes" && !noQuote.pace.say.includes("pace"), noQuote);

say("PF9b a person held to another organisation does not find the run", led.runCostOf(db, "s1", "rB", { orgs: ["other"], repos: null }) === null && led.runCostOf(db, "s1", "rB", { orgs: [], repos: null }) === null);
say("PF9c lines that hold are read from the engine's own sentence, never invented", led.linesThatHold("all 3 things asked for are proven") === 3 && led.linesThatHold("2 of 4 things asked for are proven; the reviewer disputes 1") === 2 && led.linesThatHold("the one thing asked for is proven") === 1 && led.linesThatHold("all 3 things asked for passed their checks, but Loki cannot call it proven yet: 5 things to check") === 3 && led.linesThatHold("1 of 2 things asked for passed its checks") === 1 && led.linesThatHold("none of the 3 things asked for passed its checks, so Loki cannot call it proven yet") === 0 && led.linesThatHold(null) === null && led.linesThatHold("the request was not checked line by line") === null);
// A shared change identifier alone cannot make another repository's bill part of this merge.
store("other", [started("other", { origin_repo: "acme/other" }), ev("other", 2, 5, "run.completed", { cost_usd: 90 })]);
const isolated = led.runCostOf(db, "s1", "rB")?.bought;
say("PF9d the same change ID in another repository does not inflate cost", isolated?.tries === 2 && isolated.per_merged_usd === 2.25, isolated);
sqlite.query("update runs set conflict=1 where run_id='rA'").run();
const uncertain = led.runCostOf(db, "s1", "rB")?.bought;
say("PF9e a disputed earlier attempt makes the merged total unknown", uncertain?.per_merged_usd === null && uncertain.tries === 2, uncertain);
sqlite.query("update runs set conflict=1 where run_id='rB'").run();
const disputed = led.runCostOf(db, "s1", "rB");
say("PF9f disputed charges give no spend, pace or retry figure", disputed?.spent_usd === null &&
  disputed.pace.usd === null && disputed.bought?.own_retries_usd === null, disputed);
for (const id of ["missing-round", "partial-bill"]) {
  store(id, [started(id, { change_id: id }), ev(id, 2, 1, "fix.round"),
    ev(id, 3, 2, "cost", { usd: 0.25 }, "fix"),
    id === "missing-round" ? ev(id, 4, 3, "fix.round") : ev(id, 4, 3, "cost", { cost_status: "unmeasured" }, "implement"),
    ev(id, 5, 4, "run.completed", {})]);
  const result = led.runCostOf(db, "s1", id);
  say("PF9g an incomplete retry total stays unknown for " + id, result?.bought?.own_retries_usd === null, result);
  if (id === "partial-bill") {
    say("PF9h partial cost preserves known charges and withholds price per finished line",
      result?.spend_coverage === "partial" && result.spent_usd === 0.25 && result.bought?.per_line_usd === null &&
      result.spend_reason?.includes("only known charges") === true, result);
  }
}
sqlite.close();
