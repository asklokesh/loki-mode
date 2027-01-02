import "./home-guard.ts";
// Montrics measures, hermetic. The hand case below follows the auditors' (19 pieces of work, 25 tries, 3 without a price, one issue tried three times, two
// spellings of one repository) and the answers are worked out by hand in the comments, before any code is asked.
//   bun tests/min/fixtures/measures.ts <repo root>        prints "PASS <name>" or "FAIL <name>" lines
//   bun tests/min/fixtures/measures.ts <repo root> doc    prints the text docs/montrics.md must equal (generated from MEASURES, so the page cannot drift)
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? process.cwd();
const m = (f: string) => import(join(root, "loki-ts/src/measures", f));
const { MEASURES, SIX, STANDS, OUTSIDE_DEFINITIONS } = await m("defs.ts");
const C = await m("compute.ts"), T = await m("types.ts");
const { localFacts } = await m("local.ts");

const cell = (s: string): string => s.replace(/\|/g, "/").replace(/\s+/g, " ");
const IDS = Object.keys(MEASURES) as string[];
function docText(): string {
  const rows = IDS.map((id) => { const d = MEASURES[id]; return `| ${id} | ${cell(d.name)} | ${cell(d.say)} | ${cell(d.event)} | ${cell(d.rule)} | ${cell(d.unmeasured)} |`; });
  return [
    "# Montrics: what each number means",
    "",
    "Generated from `MEASURES` in `loki-ts/src/measures/defs.ts` by `bun tests/min/fixtures/measures.ts <repo root> doc`. Do not edit by hand: a test fails when this page differs.",
    "",
    "All times are UTC. A piece of work is one issue, task or goal with every try at it, counted once. A session is one try. A number that was not measured says so and is never written as 0. Under 10 in the denominator a share is written as \"8 of 9\", never as a percent. A change against the period before is a count, and gets a percent only when both periods have 20 or more.",
    "",
    "The page in the Hub, `loki metrics`, the API and the CSV all count the rows of this table, so a number and the list behind it always agree.",
    "",
    "| Id | Name | What it counts | Counted from | Count rule | Not measured |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
    "Two cost figures sit beside them. \"Cost per delivered piece\" reads \"Not measured in full\" when a session in the period has no full price or an edited",
    "record. \"Cost per kept change\" includes the work that ended with nothing delivered, and is not given when that money is not fully known.",
    "",
    "The page also prints these, by Loki version (`OUTSIDE_DEFINITIONS` in the same file):",
    "",
    ...Object.values(OUTSIDE_DEFINITIONS as Record<string, { name: string; rule: string }>).map((d) => `- ${d.name}: ${d.rule}`),
    "",
  ].join("\n");
}
if (process.argv[3] === "doc") { process.stdout.write(docText()); process.exit(0); }

const leg = (name: string, ok: boolean, detail?: unknown): void => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` ${JSON.stringify(detail)?.slice(0, 400)}`}`); };

// ---- the hand case. now = 2026-12-22 12:00 UTC; period = 2026-09-24 to 2026-12-23 (exclusive).
const NOW = "2026-12-22T12:00:00.000Z", P = { from: "2026-09-24T00:00:00.000Z", to: "2026-12-23T00:00:00.000Z" };
const H = 3_600_000, at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();
// Prices of the 25 tries in order: 20 at 1.50, two at 2.45 (index 3 and 11), three with no price and 0.25 known (index 5, 14, 20).
// Known money = 20 * 1.50 + 2 * 2.45 + 3 * 0.25 = 30.00 + 4.90 + 0.75 = 35.65. Unpriced = 3.
const NO_PRICE = new Set([5, 14, 20]), DEAR = new Set([3, 11]);
let k = 0;
function tries(first: string, n: number, last: Partial<Record<string, unknown>> = {}, id = ""): any[] {
  return Array.from({ length: n }, (_, i) => {
    const idx = k++, final = i === n - 1, start = iso(at(first) + i * 2 * H);
    const unpriced = NO_PRICE.has(idx);
    return { source_id: "s1", run_id: `${id}-${i + 1}`, n: i + 1, started_at: start, ended_at: final ? null : iso(at(start) + H), last_heard_at: start, state: "ended", label: i === n - 1 ? "FAILED" : "NOT_PROVEN",
      model: idx % 2 ? "medium model" : "large model", person: idx % 3 ? "ana" : "ben", usd: unpriced ? null : DEAR.has(idx) ? 2.45 : 1.5, partial_usd: unpriced ? 0.25 : 0, agent_sessions: 3, trace_id: null, cause: null, whose: null, ...(final ? last : {}) };
  });
}
const pr = (state: string | null, merged: string | null, extra: Record<string, unknown> = {}) => ({ url: `https://x/pr/${merged ?? state}`, state, merged_at: merged, reverted: null, stayed: null, edited: null, checked_at: NOW, ...extra });
const piece = (id: string, repo: string | null, first: string, n: number, last: Record<string, unknown>, prr: unknown = null, waiting: unknown = null): any =>
  ({ id, title: `Piece ${id}`, org: "acme", teams: id === "p1" ? ["web"] : [], repo, asked_at: first, goal_id: null, tries: tries(first, n, last, id), pr: prr, waiting });
const merged = (id: string, repo: string, mergedAt: string, hoursToMerge: number, n: number, prExtra: Record<string, unknown>) =>
  piece(id, repo, iso(at(mergedAt) - hoursToMerge * H), n, { ended_at: mergedAt, label: "VERIFIED" }, pr("merged", mergedAt, prExtra));
const pieces = [
  merged("p1", "Acme/API", "2026-10-05T10:00:00Z", 4, 2, { stayed: true }),   // two spellings of one repository: Acme/API and acme/api
  merged("p2", "acme/api", "2026-10-20T10:00:00Z", 10, 1, { stayed: true }),
  merged("p3", "acme/web", "2026-11-02T10:00:00Z", 30, 1, { stayed: true }),
  merged("p4", "acme/web", "2026-11-10T10:00:00Z", 5, 1, { stayed: false, reverted: true }),
  merged("p5", "acme/web", "2026-12-15T10:00:00Z", 2, 1, {}),                  // 7 days old: too early to say
  merged("p6", "acme/web", "2026-12-18T10:00:00Z", 50, 1, {}),                 // 4 days old: too early to say
  piece("p7", "acme/api", "2026-11-01T08:00:00Z", 2, { ended_at: "2026-11-01T14:00:00Z", label: "FAILED" }, pr("closed", null)),
  piece("p8", "acme/web", "2026-11-05T08:00:00Z", 1, { ended_at: "2026-11-05T09:00:00Z", label: "FAILED" }, pr("closed", null)),
  piece("p9", "acme/web", "2026-12-01T08:00:00Z", 1, { ended_at: "2026-12-01T09:00:00Z", label: "VERIFIED" }, pr("open", null)),
  piece("p10", "acme/shop", "2026-12-02T08:00:00Z", 1, { ended_at: "2026-12-02T09:00:00Z", label: "VERIFIED" }),
  piece("p11", "acme/shop", "2026-12-03T08:00:00Z", 1, { ended_at: "2026-12-03T09:00:00Z", label: "VERIFIED" }),
  piece("p12", "acme/shop", "2026-12-19T08:00:00Z", 2, { state: "waiting", ended_at: null }, null, { on: "answer", since: "2026-12-20T12:00:00Z", why: "a question" }),
  piece("p13", "acme/shop", "2026-12-20T08:00:00Z", 1, { state: "waiting", ended_at: null }, null, { on: "review", since: "2026-12-21T12:00:00Z", why: "a review" }),
  piece("p14", "acme/api", "2026-12-22T11:00:00Z", 1, { state: "running", ended_at: null, last_heard_at: "2026-12-22T11:50:00Z" }),
  piece("p15", "acme/api", "2026-12-18T11:00:00Z", 1, { state: "running", ended_at: null, last_heard_at: "2026-12-20T11:50:00Z" }),
  piece("p16", "acme/api", "2026-11-10T08:00:00Z", 3, { ended_at: "2026-11-10T12:00:00Z", label: "FAILED" }),   // one issue tried three times
  piece("p17", "acme/web", "2026-11-12T08:00:00Z", 2, { ended_at: "2026-11-12T12:00:00Z", label: "NOT_PROVEN" }),
  piece("p18", "acme/web", "2026-11-14T08:00:00Z", 1, { ended_at: "2026-11-14T12:00:00Z", label: "SPEC_CONFLICT" }),
  piece("p19", null, "2026-11-15T08:00:00Z", 1, { ended_at: "2026-11-15T12:00:00Z", label: "CANCELLED" }),
];
for (const p of pieces) for (const t of p.tries) { const c = C.causeOf(null, t.label); if (t.ended_at !== null && !/^VERIFIED/.test(t.label)) Object.assign(t, c); }
const facts = { now: NOW, pieces, deploys: [{ id: "d1", piece_id: "p1", org: "acme", repo: "acme/api", env: "production", at: "2026-10-05T12:00:00Z", status: "live" }, { id: "d2", piece_id: "p2", org: "acme", repo: "acme/api", env: "production", at: "2026-10-20T12:00:00Z", status: "taken_back" }, { id: "d3", piece_id: "p3", org: "acme", repo: "acme/web", env: "staging", at: "2026-11-02T12:00:00Z", status: "held" }],
  read_at: { runs: NOW, prs: NOW }, late: [], removed_runs: 0 };
const addr = (id: string) => `/v1/montrics/rows?measure=${id}`;
const fig = (id: string, s = {}, p = P, f: any = facts) => C.figure(id, f, s, p, addr);
const rows = (id: string, s = {}, p = P, f: any = facts) => C.rowsOf(id, f, s, p);

leg("M43 A page uses its existing figures in the summary for every filter", [{}, { repo: "acme/api" }, { team: "missing" }, { model: "medium model" }].every((scope) => {
  const six = SIX.map((id: string) => fig(id, scope));
  return C.sentence(facts, scope, P, six) === C.sentence(facts, scope, P);
}), SIX);
leg("M1 19 pieces and 25 tries went in", facts.pieces.length === 19 && facts.pieces.reduce((n: number, p: any) => n + p.tries.length, 0) === 25, [facts.pieces.length]);
leg("M2 delivered is 6 pieces, merged in the period", fig("delivered").n === 6 && fig("delivered").text === "6", fig("delivered"));
leg("M3 sessions are 25, one per try", fig("sessions").n === 25, fig("sessions").n);
leg("M4 spent is 35.65 and 3 are unpriced", fig("spent").value === 35.65 && fig("spent").text === "$35.65" && fig("unpriced").n === 3 && /3 without a full price/.test(fig("spent").note), [fig("spent"), fig("unpriced").n]);
leg("M5 every figure's n equals its rows, for all 19 measures", IDS.every((id) => fig(id).n === rows(id).length), IDS.filter((id) => fig(id).n !== rows(id).length));
leg("M6 still standing is 3 of 4, 1 taken back, 2 too early", fig("standing_known").text === "3 of 4" && fig("taken_back").n === 1 && fig("too_early").n === 2, [fig("standing_known").text, fig("taken_back").n, fig("too_early").n]);
leg("M6b still standing is a list of rows and no longer one of the six lead numbers", !SIX.includes("standing_known") && SIX[1] === "kept" && rows("standing_known").length === 4, SIX);
leg("M7 time to delivered: median 8 hours, slowest tenth over 2.1 days", fig("time_to_delivered").text === "8 hours" && /slowest tenth over 2.1 days/.test(fig("time_to_delivered").note), fig("time_to_delivered"));
{
  // the record of a goal may not say since when it waits: the figure says that, and the first sentence leaves the clause out
  const p12 = pieces.find((x) => x.id === "p12")!, one = (since: string | null) => ({ ...facts, deploys: [], pieces: [{ ...p12, waiting: { ...p12.waiting, since } }] });
  const got = [null, "2026-12-20T12:00:00Z"].map((x) => [fig("waiting", {}, P, one(x)).note, C.sentence(one(x), {}, P).includes("the oldest has waited"), C.sentence(one(x), {}, P).includes("not measured")]);
  leg("M8b a wait with no recorded start says so, and the first sentence never says that the oldest has waited not measured", JSON.stringify(got) === JSON.stringify([["since when is not recorded", false, false], ["oldest 2 days", true, false]]), got);
}
leg("M8 waiting is 2 and the oldest has waited 2 days", fig("waiting").n === 2 && fig("waiting").note === "oldest 2 days", fig("waiting"));
leg("M8c external termination is not attributed to a person", C.causeOf({ cause: null, stop_detail: { trigger: "signal", signal: "SIGTERM" } }, "CANCELLED").whose === "not known", {});
leg("M9 not delivered is 6, none without a cause, a stop is a person's", fig("not_delivered").n === 6 && rows("not_delivered").every((r: any) => r.result.length > 0) && rows("not_delivered").some((r: any) => r.result === "A person stopped it"), rows("not_delivered").map((r: any) => r.result));
const five = { ...facts, pieces: [["done", "VERIFIED", null, null], ["failed", "FAILED", null, null], ["not_now", "FAILED", null, { since: "2026-12-20T09:00:00Z", why: "Not now." }], ["held", "FAILED", { on: "held", since: "2026-12-20T09:00:00Z", why: "Held." }, null], ["unknown", "VERIFIED", { on: "unknown", since: "2026-12-20T10:00:00Z", why: "Cannot tell." }, null]]
  .map(([id, label, waiting, later]: any) => ({ ...pieces[9], id, waiting, later, tries: [{ ...pieces[9].tries[0], run_id: id, label, ended_at: "2026-12-20T09:00:00Z" }] })) };
const in5 = (id: string): string => rows(id, {}, P, five).map((r: any) => r.id).join(",");
leg("M9b the five endings: each is counted where it belongs, a held one never as not delivered", in5("finished_no_pr") === "done" && in5("not_delivered") === "failed" && in5("not_now") === "not_now" && in5("waiting") === "held,unknown", ["finished_no_pr", "not_delivered", "not_now", "waiting"].map(in5));
leg("M10 finished with no pull request 2, running 1, lost 1", fig("finished_no_pr").n === 2 && fig("running").n === 1 && fig("lost").n === 1, [fig("finished_no_pr").n, fig("running").n, fig("lost").n]);
leg("M11 deploys 3, taken back 1, held 1", fig("deploys").n === 3 && fig("rollbacks").n === 1 && fig("deploys_held").n === 1, [fig("deploys").n, fig("rollbacks").n, fig("deploys_held").n]);
{
  const { deployEnds } = await import(join(root, "loki-ts/src/ship/ledger.ts"));
  const build = "a".repeat(40), other = "b".repeat(40);
  const row = (id: string, kind: "deploy" | "accept" | "rollback", provider: string, data: Record<string, unknown>) =>
    ({ v: 1, id, kind, at: "2026-12-20T09:00:00.000Z", target: "web", environment: "production", commit: build, by: "operator",
      trusted: true, data: { provider, ...data } });
  const live = { commit: build, state: "live", healthy: true };
  const after = { commit: other, state: "live", healthy: true };
  const ordinary = row("ordinary", "deploy", "command", { end: "accepted", now: live });
  const gitops = row("gitops", "deploy", "gitops", { end: "held", checks: {}, now: { ...live, state: "held" } });
  const accept = row("said", "accept", "gitops", { end: "accepted", accepts: "gitops", now: live });
  const back = row("back", "rollback", "gitops", { end: "rolled back", rolled_back_deploy: "gitops", now: after });
  const foreign = row("foreign", "rollback", "gitops", { end: "rolled back", rolled_back_deploy: "ordinary", now: after });
  const mismatched = row("other-provider", "rollback", "command", { end: "rolled back", rolled_back_deploy: "gitops", now: after });
  const owned = row("owned", "rollback", "command", { end: "rolled back", rolled_back_deploy: "ordinary", now: after });
  const history = deployEnds([ordinary, gitops, accept, back, foreign, mismatched]);
  const view = { ...facts, deploys: history.map((d: { id: string; at: string; status: string }) =>
    ({ ...d, piece_id: null, org: null, repo: null, env: "production" })) };
  leg("M11a detached GitOps keeps its recorded attempt without a live or rollback outcome",
    JSON.stringify(history.map((x: { status: string }) => x.status)) === JSON.stringify(["live", "unconfirmed"]) &&
    rows("deploys", {}, P, view).some((r: { id: string; result: string }) => r.id === "gitops" && r.result === "GitOps serving outcome unconfirmed") &&
    rows("deploys", {}, P, view).length === 2 && rows("rollbacks", {}, P, view).length === 0 &&
    rows("deploys_held", {}, P, view).length === 0 &&
    deployEnds([ordinary, gitops, owned]).find((x: { id: string }) => x.id === "ordinary")?.status === "taken_back",
    history);
}
const byRepo = C.split(facts, {}, P, "repo", addr);
leg("M12 two spellings of one repository are one row", byRepo.filter((r: any) => r.key.toLowerCase() === "acme/api").length === 1 && byRepo.every((r: any) => r.key === r.key.toLowerCase()) && byRepo.find((r: any) => r.key === "acme/api").delivered.n === 2, byRepo.map((r: any) => r.key));
leg("M13 the split rows add up to the whole", byRepo.reduce((n: number, r: any) => n + r.delivered.n, 0) === 6 && Math.round(byRepo.reduce((n: number, r: any) => n + (r.spent.value ?? 0), 0) * 100) / 100 === 35.65, byRepo.map((r: any) => [r.key, r.delivered.n, r.spent.value]));
leg("M14 a piece tried three times is one piece and three sessions", rows("sessions").filter((r: any) => r.piece_id === "p16").length === 3 && rows("not_delivered").filter((r: any) => r.piece_id === "p16").length === 1, null);
leg("M15 the end of the period is exclusive", C.rowsOf("delivered", facts, {}, { from: P.from, to: "2026-10-05T10:00:00.000Z" }).length === 0 && C.rowsOf("delivered", facts, {}, { from: "2026-10-05T10:00:00.000Z", to: P.to }).length === 6, null);
const allPriced = { ...facts, pieces: facts.pieces.map((x: any) => ({ ...x, tries: x.tries.map((t: any) => ({ ...t, usd: t.usd ?? 0.25 })) })) };
leg("M16 cost per delivered piece is 5.94 when every session has a price, not said while one has none, and says so when nothing was delivered", C.costPerDelivered(allPriced, {}, P) === "$5.94" && C.costPerDelivered(facts, {}, P) === "Not measured in full" && C.costPerDelivered(facts, {}, { from: "2026-09-24T00:00:00Z", to: "2026-10-01T00:00:00Z" }) === "Nothing delivered", [C.costPerDelivered(facts, {}, P)]);
leg("M17 a change is a count, a percent only from 20 and 20", C.changeText(4, 2, 30) === "2 more than the 30 days before" && C.changeText(25, 20, 30) === "5 more than the 30 days before (25%)" && C.changeText(30, 19, 7) === "11 more than the 7 days before" && C.changeText(4, 0, 30) === "none in the 30 days before" && C.changeText(0, 0, 1) === "none in the 1 day before either", null);
leg("M17b the last 30 days are whole UTC days with today in them", JSON.stringify(T.lastDays(30, Date.parse("2026-12-22T12:00:00Z"))) === JSON.stringify({ from: "2026-11-23T00:00:00.000Z", to: "2026-12-23T00:00:00.000Z" }), T.lastDays(30, Date.parse("2026-12-22T12:00:00Z")));
leg("M18 the one sentence is built from the six figures", /^Loki delivered 6 pieces of work in the last 90 days, /.test(C.sentence(facts, {}, P)) && /2 wait on people; the oldest has waited 2 days/.test(C.sentence(facts, {}, P)), C.sentence(facts, {}, P));
const empty = { now: NOW, pieces: [], deploys: [], read_at: { runs: NOW, prs: null }, late: [], removed_runs: 0 };
const emptyFigs = SIX.concat(IDS).map((id: string) => fig(id, {}, P, empty));
leg("M19 an empty store gives sentences, not zeros", emptyFigs.every((g: any) => g.text !== "0" && g.text.length > 4 && g.value === null) && /nothing/i.test(C.sentence(empty, {}, P)), emptyFigs.map((g: any) => g.text));
const wk = C.weeks(facts, {}, 13);
leg("M20 thirteen Monday weeks, the newest marked so far", wk.length === 13 && wk.every((w: any) => new Date(w.from).getUTCDay() === 1) && wk[12].so_far === true && wk[11].so_far === false && wk[12].from === "2026-12-21T00:00:00.000Z", [wk[12]]);
for (const scope of [{}, { repo: "ACME/API" }, { model: "medium model" }, { person: "ana" }]) {
  const match = C.weeks(facts, scope, 13).every((w: any) => {
    const cost = C.figure("spent", facts, scope, w, addr);
    return ["delivered", "not_delivered", "settled", "kept"].every((id) => w[id] === C.rowsOf(id, facts, scope, w).length)
      && w.spent_usd === (cost.n ? cost.value : 0);
  });
  leg(`M20a-${Object.keys(scope)[0] ?? "all"} weekly totals equal their own drill-downs for ${JSON.stringify(scope)}`, match);
}
{
  const attempt = (started_at: string, usd: number | null, partial_usd: number) => ({ ...pieces[0].tries[0], started_at, usd, partial_usd });
  const tries = [attempt("2026-12-14T00:30:00+01:00", null, 0.25), attempt("2026-12-13T16:00:00-08:00", 0.125, 0),
    attempt("2026-12-21T00:00:00Z", null, 0), attempt("2026-12-28T00:00:00Z", 5, 0)];
  const buckets = C.weeks({ ...facts, pieces: [{ ...pieces[0], tries }] }, {}, 4).map((w: any) => w.spent_usd);
  leg("M20b exact UTC Mondays separate empty, partial, priced and unpriced weeks", JSON.stringify(buckets) === "[0,0.25,0.125,null]", buckets);
}
leg("M21 the CSV has the contract's header and one line per figure", C.csvOf(SIX.map((id: string) => fig(id)), P).split("\n")[0] === "measure,name,value,text,from,to,definition" && C.csvOf(SIX.map((id: string) => fig(id)), P).trim().split("\n").length === 7, null);
leg("M22 a scope narrows the figures and the rows alike", fig("sessions", { repo: "ACME/API" }).n === rows("sessions", { repo: "acme/api" }).length && fig("sessions", { repo: "acme/api" }).n < 25 && fig("delivered", { model: "large model" }).n === rows("delivered", { model: "large model" }).length, null);
leg("M23 the other scopes keep n equal to the rows", ["org", "team", "model", "person"].every((k) => IDS.every((id) => fig(id, { [k]: k === "team" ? "web" : k === "org" ? "acme" : k === "model" ? "large model" : "ana" }).n === rows(id, { [k]: k === "team" ? "web" : k === "org" ? "acme" : k === "model" ? "large model" : "ana" }).length)), null);
const two = { ...facts, pieces: [{ ...pieces[9], id: "again", waiting: null, tries: [{ ...pieces[9].tries[0], run_id: "a1", model: "small", label: "FAILED", ended_at: "2026-12-20T09:00:00Z" }, { ...pieces[9].tries[0], run_id: "a2", n: 2, model: "medium", label: "UNKNOWN", state: "running", ended_at: null, last_heard_at: NOW }] }] };
const byModel = C.split(two, {}, P, "model", addr), inModel = (id: string, model: string): number => fig(id, { model }, P, two).n;
leg("M23b work that failed on one model and runs on another is not delivered by neither", byModel.length === 2 && byModel.every((r: any) => r.not_delivered.n === 0) && inModel("running", "medium") === 1 && inModel("running", "small") === 0 && inModel("sessions", "small") === 1 && /newest try/.test(C.splitNote("model")) && fig("not_delivered", {}, P, two).n === 0, byModel.map((r: any) => [r.key, r.not_delivered.n]));
leg("M24 the stay period is imported, not copied", !/STAY_DAYS\s*=\s*14/.test(readFileSync(join(root, "loki-ts/src/measures/defs.ts"), "utf8")) && /from "\.\/kept\.ts"/.test(readFileSync(join(root, "loki-ts/src/measures/defs.ts"), "utf8")), null);
leg("M25 a try whose record was edited leaves its money out and is named", (() => { const f2 = structuredClone(facts); f2.pieces[0].tries[0].label = "TAMPERED"; const g = fig("spent", {}, P, f2); return g.value === 34.15 && /edited/.test(g.note); })(), null);
const { tokensSay } = await m("stages.ts"), part = { key: "proof", name: "Writing the proof", usd: 1, minutes: 2, sessions: 1, share_pct: 5 };
leg("M25b a part with no token counts, or from a Hub that does not send them, says nothing about tokens", tokensSay(part) === null && tokensSay({ ...part, tokens: null, called_back: 0, written_again: null }) === null && /^Writing the proof: the model wrote 4 tokens and read 2 from its cache/.test(tokensSay({ ...part, tokens: { fresh: 1, read: 2, written: 3, out: 4 }, called_back: 0, written_again: null }) ?? ""), null);
const S = await m("stages.ts"), one = [{ id: "x", asked_at: null, started_at: null, ended_at: null, merged_at: null, live_at: null, runs: ["s/r"] }];
const cost = (stage: string, session: string, usd: number | null) => ({ run: "s/r", stage, session, usd, seconds: null, own_agents: false, tokens: null });
const building = S.stageRows(one, [], [], [cost("implement", "r-impl", 1.004), cost("implement", "reader:7", 0.314), cost("implement", "judge:k", 0.004), cost("other", "s2", 0.004)]).rows.find((r: { key: string }) => r.key === "build");
leg("M28 the second reader is its own part and the parts sum to the building row", building.parts.some((p: { name: string }) => p.name === "The second reader's reads") && building.parts.reduce((n: number, p: { usd: number }) => n + Math.round(p.usd * 100), 0) === Math.round(building.usd * 100), building);
const unread = S.stageRows(one, [], [], [cost("implement", "reader:7", null)]).rows.find((r: { key: string }) => r.key === "build");
leg("M29 a read with no price is not measured, never zero", unread.usd === null && unread.parts[0].usd === null, unread);
const partly = S.stageRows(one, [], [], [cost("implement", "r-impl", 1), cost("implement", "reader:7", null)], [{ run: "s/o", usd: 2 }]).money_say;
leg("M29b the money sentence says what it left out and never calls an unread pull request not merged", /1 session of delivered work had no measured cost/.test(partly) && /not known to be merged/.test(partly), partly);
const ev = (seq: number, type: string, data: Record<string, unknown>) => ({ type, stage: type === "review.cost" ? null : "implement", seq, data });
const read = [ev(1, "review.cost", { cost_iteration: "a", early: true, usd: 0.2 }), ev(2, "review.early", { level: "flags", usd: 0.2 }), ev(3, "review.cost", { cost_iteration: "b", early: true, usd: 0.1 }), ev(4, "review.discarded", { cost_iteration: "b" }), ev(5, "review.cost", { cost_iteration: "c", early: false, usd: 0.12 })];
const split = S.stageRows(one, [], [], [cost("implement", "r-impl", 1), ...S.readerReads("s/r", read)]).rows;
const [made3, seen] = ["build", "review"].map((key) => split.find((r: { key: string }) => r.key === key));
const reader = made3.parts.find((p: { key: string }) => p.key === "reader");
leg("M31 an early, a thrown away and a final read are each priced once and the parts sum to the building row", S.readerReads("s/r", read).length === 3 && seen.usd === 0.12 && reader.usd === 0.3 && made3.usd === 1.3 && made3.parts.reduce((n: number, p: { usd: number }) => n + Math.round(p.usd * 100), 0) === 130 && reader.note === "The second reader's reads: 2, $0.30. 1 of them was thrown away because the change moved on.", [made3, seen]);
leg("M32 an old run is read from review.early, and a read with no price is not measured", S.readerReads("s/r", [ev(1, "review.early", { level: "flags", usd: 0.2 }), ev(2, "review.early", { level: "not_run" })]).map((c: { usd: number | null }) => c.usd).join() === "0.2" && S.readerReads("s/r", [ev(1, "review.cost", { cost_iteration: "a", early: false })])[0].usd === null, null);
leg("M30 a look of 5 cents shows, and looks with no price read not measured", S.looksSay({ n: 1, usd: 0.05, unpriced: 0 }) === "Looks before a yes: 1, $0.05. They belong to no run." && S.looksSay({ n: 4, usd: null, unpriced: 4 }) === "Looks before a yes: 4, cost not measured. They belong to no run.", null);
const throwaway = join(process.env["TMPDIR"] ?? "/tmp", `loki-measures-${process.pid}`);
const local = (await import("node:fs")).mkdirSync(throwaway, { recursive: true }) && localFacts(throwaway, at(NOW));
leg("M26 a machine with no runs and no Hub gives sentences", local.pieces.length === 0 && C.figure("delivered", local, {}, P, addr).text === "Nothing recorded yet", local);
(await import("node:fs")).rmSync(throwaway, { recursive: true, force: true });
// ---- the one number (13.22.0): of the settled changes, how many were reviewed or checked and stood
const K = await m("kept.ts");
const outcome = (edit: Record<string, unknown> = {}, o: Record<string, unknown> = {}): any => ({ state: "merged", merged_at: "2026-11-01T00:00:00Z", read_at: NOW, reverted: false, edit: { kind: "as-delivered", commits: 0, base_merges: 0, ...edit }, verdict: "VERIFIED", review: { others: 1 }, later_fix: false, ...o });
const ruled = (o: any): boolean => K.kept(K.settledOf(o, K.stayedOf(o, at(NOW))));
leg("K1 kept counts only merged, not edited and stayed", JSON.stringify([ruled(outcome()), ruled(outcome({ kind: "edited", commits: 1 })), ruled(outcome({}, { reverted: { sha: "a" } })), ruled(outcome({}, { merged_at: "2026-12-20T00:00:00Z" })), ruled(outcome({}, { state: "open" }))]) === JSON.stringify([true, false, false, false, false]), null);
leg("K2 a merge of the base after delivery is not an edit", ruled(outcome({ kind: "edited", commits: 1, base_merges: 1 })) && !ruled(outcome({ kind: "edited", commits: 2, base_merges: 1 })), null);
const shut = K.settledOf(outcome({ kind: "unknown", commits: null }, { state: "closed", merged_at: null }), false);
leg("K3 closed without a merge is settled and not kept", K.isSettled(shut) && !K.kept(shut), shut);
const green = { passed: 1, failed: 0, pending: 0 };
const alone = (more: Record<string, unknown> = {}): boolean => ruled(outcome({}, { review: { others: 0 }, checks: green, ...more }));
leg("K10 a team of one is kept only with green checks and VERIFIED", alone() && !alone({ checks: { ...green, failed: 1 } }) && !alone({ checks: { ...green, pending: 1 } }) && !alone({ checks: { ...green, passed: 0 } }) && !alone({ verdict: "NOT_PROVEN" }), null);
const result = (more: Record<string, unknown> = {}, edit: Record<string, unknown> = {}): string => { const o = outcome(edit, more); return K.resultOf(K.settledOf(o, K.stayedOf(o, at(NOW)))); };
leg("K11 a later fix reads repaired and an unread one is not kept", result({ later_fix: { sha: "a" } }) === "repaired" && !ruled(outcome({}, { later_fix: null })), null);
leg("K12 a line with no review facts reads merged, not read", result({ review: undefined }) === "merged_not_read", null);
const results = [result({ state: "open" }), result({ state: "closed", merged_at: null }), result({ reverted: { sha: "a" } }), result({ later_fix: { sha: "a" } }), result({ review: { others: 0 } }), result({ review: null }), result({ merged_at: "2026-12-20T00:00:00Z" }), result({}, { kind: "edited", commits: 1 }), result()];
leg("K13 each of the nine results has its words", results.join() === "open,closed,taken_back,repaired,merged_unreviewed,merged_not_read,too_early,merged_edited,kept" && Object.keys(K.RESULT_SAY).length === 9, results);
const made = (n: number, extra: Record<string, unknown> = {}): any => ({ ...facts, deploys: [], pieces: Array.from({ length: n }, (_, i) => merged(`k${i}`, "acme/k", "2026-11-02T10:00:00Z", 4, 1, { stayed: true, edited: false, grade: "reviewed", fixed: false, ...extra })) });
leg("K4 under 10 settled the text says so", fig("kept", {}, P, made(3)).text === "Not enough yet: 3 of 3 settled (10 are needed)" && fig("kept", {}, P, made(0, {})).text === "Nothing recorded yet" && K.keptText(0, 0) === "Not enough yet: no change has settled" && C.costPerKeptText(made(3), {}, P) === "Not enough yet" && fig("kept", {}, P, made(10)).text === "10 of 10 (100%)", [fig("kept", {}, P, made(3)).text]);
leg("K5 the figure's n equals its rows and of equals the settled rows", fig("kept").n === rows("kept").length && fig("kept").of === rows("settled").length && rows("settled").length > 0, [fig("kept"), rows("settled").length]);
const long = C.weeks(made(3), {}, 13), sum = (key: string): number => long.reduce((n: number, w: any) => n + w[key], 0);
leg("K6 the weeks carry settled and kept and they add up to the figure", long.every((w: any) => typeof w.settled === "number" && typeof w.kept === "number") && sum("kept") === 3 && sum("settled") === 3, long);
const failedToo = made(10);
failedToo.pieces.push(piece("kf", "acme/k", "2026-11-03T08:00:00Z", 1, { ended_at: "2026-11-03T09:00:00Z", label: "FAILED", usd: 6, partial_usd: 0 }));
const unpricedFailure = { ...failedToo, pieces: failedToo.pieces.map((x: any) => (x.id === "kf" ? { ...x, tries: x.tries.map((t: any) => ({ ...t, usd: null })) } : x)) };
const perKept = (f: any): number => Number(C.costPerKeptText(f, {}, P).slice(1));
leg("K14 work that failed with no pull request is in the cost per kept change, and an unpriced one leaves it unmeasured", Math.abs(perKept(failedToo) - perKept(made(10)) - 0.6) < 0.001 && C.costPerKeptText(unpricedFailure, {}, P) === "Not measured", [C.costPerKeptText(made(10), {}, P), C.costPerKeptText(failedToo, {}, P), C.costPerKeptText(unpricedFailure, {}, P)]);
const unsure = made(1, { edited: null });
leg("K9 a piece whose edit is not known is settled, not kept, and named in the note", fig("settled", {}, P, unsure).n === 1 && fig("kept", {}, P, unsure).n === 0 && /1 merged, reviews not read/.test(fig("kept", {}, P, unsure).note), fig("kept", {}, P, unsure));
{
  // K7: a checkout with one read pull request and one the record never read
  const fsx = await import("node:fs"), rr = await import(join(root, "loki-ts/src/util/repo_record.ts"));
  const dir = join(process.env["TMPDIR"] ?? "/tmp", `loki-kept-${process.pid}`), home = `${dir}-home`, was = process.env["HOME"];
  fsx.mkdirSync(home, { recursive: true });
  process.env["HOME"] = home;
  for (const [n, run] of [[1, "read"], [2, "unread"]] as const) {
    fsx.mkdirSync(join(dir, ".loki/runs", run), { recursive: true });
    const ev = (seq: number, type: string, data: unknown) => JSON.stringify({ v: 1, seq, ts: "2026-11-01T10:00:00Z", run, type, stage: null, data });
    fsx.writeFileSync(join(dir, ".loki/runs", run, "events.jsonl"), [ev(0, "run.started", { issue_ref: `a/b#${n}`, task_source: "issue" }), ev(1, "pr.opened", { url: `https://github.com/a/b/pull/${n}` }), ev(2, "run.completed", { verdict: "VERIFIED", pr_url: `https://github.com/a/b/pull/${n}` })].join("\n") + "\n");
  }
  const rec = rr.recordDir(rr.repoId(dir));
  fsx.mkdirSync(rec, { recursive: true });
  fsx.writeFileSync(join(rec, "outcomes.jsonl"), `${JSON.stringify({ v: 1, run_id: "read", pr_url: "https://github.com/a/b/pull/1", read_at: NOW, verdict: "VERIFIED", state: "merged", merged_at: "2026-11-02T00:00:00Z", delivered_head: null, final_head: null, edit: { kind: "as-delivered", commits: 0, base_merges: 0, files: 0, added: 0, deleted: 0, names: [] }, reverted: false, checks: null, review: { others: 1, approvals: 1, asked: 0, rounds: 0, own: 0, open_minutes: 60 }, later_fix: false })}\n`);
  const lf = localFacts(dir, at(NOW));
  leg("K7 local facts read the record's outcomes and an unread pull request is never kept", C.rowsOf("kept", lf, {}, P).length === 1 && C.rowsOf("pr_not_read", lf, {}, P).length === 1, lf.pieces);
  process.env["HOME"] = was;
  fsx.rmSync(dir, { recursive: true, force: true });
  fsx.rmSync(home, { recursive: true, force: true });
}
const trips = [{ ...one[0], id: "p1", runs: ["s/a", "s/b"] }, { ...one[0], id: "p2", runs: ["s/c"] }];
const gone = S.stageRows(trips, [], [], [cost("implement", "r-impl", 1)], [], [{ run: "s/b", step: "continue_pr" }], [{ run: "s/a", back: 1 }, { run: "s/b", back: 2 }]);
const unasked = S.stageRows(trips, [], [], []);
leg("M41 rounds inside runs and later runs are one count, a run with no record is not zero rounds, and the money sentence says nothing of later runs",
  gone.rounds.went_back === 1 && gone.rounds.most === 4 && gone.rounds.no_record === 1 && /1 has no record of rounds/.test(gone.rounds_say) && /went on from the run before/.test(gone.rounds_say) && !/later run/.test(gone.money_say) && unasked.rounds === null && unasked.rounds_say === "", gone);
{
  // M42: the stage rows of a receipted run add up to the run, a changed receipt is not read, and a Loki version with no labelled run has no rate
  const L = await m("local.ts"), { receiptSha256 } = await import(join(root, "loki-ts/src/engine10/stages/seal.ts")), { byLokiVersion } = await import(join(root, "packages/control-plane/src/server/routes/stats.ts"));
  const body = { time: { wall_s: 60, total_s: 100, stages: { setup: 10, "plan+wall": 20, implement: 40, orchestration: 5, seal: 25 } } }, sha = receiptSha256(body);
  const events = [{ type: "stage.completed", stage: "implement", seq: 1, data: { duration_s: 30 } }, { type: "receipt.sealed", stage: "seal", seq: 2, data: {} }, { type: "stage.completed", stage: "seal", seq: 3, data: { duration_s: 1 } }, { type: "stage.completed", stage: "pr", seq: 4, data: { duration_s: 4 } }];
  const total = (split: unknown, receipt: boolean): any => S.stageRows(one, L.runSpans("s/r", events, split), [], [], [], undefined, undefined, new Map([["s/r", { seconds: 110, receipt }]]));
  const sum = (a: any): number => a.rows.reduce((n: number, r: any) => n + (r.median_ms ?? 0), 0), with_ = total(L.receiptSplit(sha, body), true), without = total(null, false), rest = (a: any): any => a.rows.find((r: any) => r.key === "unassigned");
  const row = (version: string, verdict: string | null, wallS: number | null, sigChecked = 1) => ({ lokiVersion: version, endedAt: NOW, verdict, tampered: 0, attested: 1, sigChecked, reread: null, labelVersion: 1, wallS });
  const { byLabelVersion } = await import(join(root, "loki-ts/src/engine10/types.ts"));
  let reads = 0;
  const groups = byLabelVersion(["1a", "2a", "1b", "2b"], (r: string) => { reads++; return Number(r[0]); });
  leg("M42a one version lookup per run, newest labels first and input order inside each group", reads === 4 &&
    JSON.stringify(groups) === JSON.stringify([{ version: 2, rows: ["2a", "2b"] }, { version: 1, rows: ["1a", "1b"] }]), [reads, groups]);
  const v = byLokiVersion([row("13.9.0", "VERIFIED", 10), row("13.9.0", "NOT_PROVEN", 30), row("13.10.0", null, null), row("13.8.0", "VERIFIED", null, 0)]);
  leg("M42 the stage rows add up to the run from the receipt or the events, saying which, and no version has a rate over nothing",
    L.receiptSplit(sha, { time: { ...body.time, total_s: 101 } }) === null && sum(with_) === 110000 && rest(with_).median_ms === 21000 && /receipt's time split for 1 of 1 run$/.test(rest(with_).note) && sum(without) === 110000 && rest(without).median_ms === 75000 && /own durations/.test(rest(without).note)
    && JSON.stringify(v) === JSON.stringify([{ version: "13.10.0", label_n: 0, verified: 0, unchecked: 0, label_rate: null, seconds_n: 0, median_s: null }, { version: "13.9.0", label_n: 2, verified: 1, unchecked: 0, label_rate: 0.5, seconds_n: 2, median_s: 20 }, { version: "13.8.0", label_n: 1, verified: 0, unchecked: 1, label_rate: 0, seconds_n: 0, median_s: null }]), [with_.rows, without.rows, v]);
}
{
  // Asked and Came back. All 19 pieces were asked for in the period; p15 is lost (no end, not running), so how it stands is not known.
  const asked = rows("asked"), stands = STANDS.map((stand: string) => [stand, asked.filter((r: any) => r.result === stand).length]);
  leg("M44 the stands add up to asked and each stand's rows total its count", fig("asked").n === 19 && asked.length === 19
    && JSON.stringify(stands.map((x: any) => x[1])) === JSON.stringify([1, 5, 2, 1, 0, 1, 2, 0, 0, 6, 1]) && stands.every(([stand, n]: any) => fig("asked", { stand }).n === n && rows("asked", { stand }).length === n), stands);
  const only = (...ps: any[]) => ({ ...facts, deploys: [], pieces: ps });
  const early = only({ ...pieces[0], asked_at: "2026-09-01T00:00:00Z" });
  leg("M45 asked before the period and merged inside it is delivered, not asked", fig("delivered", {}, P, early).n === 1 && fig("asked", {}, P, early).n === 0, [fig("delivered", {}, P, early).n, fig("asked", {}, P, early).n]);
  const never = only({ ...pieces[9], asked_at: null, tries: [] });
  leg("M46 a piece with no asked_at and no try is not counted as asked, and that is said", fig("asked", {}, P, never).n === 0 && fig("asked", {}, P, never).unmeasured !== null, fig("asked", {}, P, never));
  const withPr = (p: any, extra: Record<string, unknown>) => ({ ...p, pr: { ...p.pr, ...extra } });
  const back = only(withPr(pieces[0], { fixed: null }), withPr(pieces[1], { fixed: true }), pieces[3]);
  const part = fig("came_back", {}, P, only(withPr(pieces[0], { fixed: null }), withPr(pieces[2], { fixed: false })));
  leg("M47 a revert and a later repair came back, a later repair that was not read does not, and with none counted that is not 0", part.n === 0 && part.value === null && part.text === "Not measured" && rows("came_back", {}, P, back).map((r: any) => r.id).join() === "p4,p2" && fig("came_back", {}, P, back).text === "2" && fig("came_back", {}, P, back).unmeasured !== null, rows("came_back", {}, P, back));
  // ben has the work that was not delivered: by the old order he would come first
  const by = (p: any, person: string) => ({ ...p, tries: p.tries.map((t: any) => ({ ...t, person })) });
  const two = C.split(only(by(pieces[15], "ben"), by(pieces[0], "ana")), {}, P, "person", addr).map((r: any) => r.name);
  leg("M48 the split by person is in name order", two.join() === "ana,ben", two);
  const out = C.csvOf([fig("asked"), fig("delivered")], P, [["scope_stand", "delivered"]]).trim().split("\n");
  leg("M49 the CSV names a stand on the Asked line only, the one number it narrows", out[1]!.endsWith(",delivered") && out[2]!.endsWith(","), out);
  const useful = fig("first_useful", {}, P, only(pieces[0], pieces[1]));
  const late = { ...pieces[1], id: "p-unread", asked_at: "2026-10-01T00:00:00Z", pr: { ...pieces[1].pr, state: null, merged_at: null } };
  const unsure = fig("first_useful", {}, P, only(pieces[0], late));
  const cut = fig("first_useful", {}, P, { ...only(pieces[0]), history_cut: true }), choice = fig("first_useful", { person: "ana" }, P, only(pieces[0], pieces[1]));
  leg("M50 the first useful result is one repository's first merge, from the first work asked there, and an earlier unread pull request makes it not known", useful.n === 1 && useful.value === 4 * H && unsure.n === 0 && unsure.value === null && unsure.text === "Not known" && unsure.unmeasured !== null && cut.value === null && cut.text === "Not known" && choice.value === null, [useful, unsure, cut, choice]);
  const open = withPr(pieces[0], { state: "open", merged_at: null }), held = { ...open, id: "p-held", tries: open.tries.map((t: any) => ({ ...t, label: "NOT_PROVEN" })) };
  const still = fig("approved_waiting", {}, P, only(open, held)), unread = fig("approved_waiting", {}, P, only(withPr(pieces[0], { state: null, merged_at: null })));
  leg("M51 only an approved open pull request waits as approved, and an unread one is not 0", still.n === 1 && still.value === 1 && unread.value === null && unread.text === "Not known" && fig("approved_waiting", {}, P, only({ ...open, distrusted: true }, { ...open, id: "p-else", elsewhere: true }, { ...open, id: "p-older", pr_unapproved: true })).n === 0, [still, unread]);
  const went = (n: number) => ({ ...facts, delivered: Array.from({ length: n }, (_, i) => ({ id: `acme/api#${i}`, piece_id: null, org: "acme", repo: "acme/api", change: `${i}`, title: "t", run_id: null, opened_at: "2026-10-01T00:00:00Z", live_at: "2026-10-02T00:00:00Z", acts: i === 0 ? 1 : 0, taken_back: false })) });
  const ten = fig("unattended", {}, P, went(10)), nine = fig("unattended", {}, P, went(9)), none = fig("unattended", {}, P, { ...facts, delivered: undefined });
  leg("M52 finished without a person is n of the changes that went live, not known under 10 or with no delivery record", ten.n === 9 && ten.of === 10 && ten.text === "9 of 10 (90%)" && nine.value === null && nine.text === "Not enough yet: 8 of 9 (10 are needed)" && none.value === null && none.text === "Not known", [ten, nine, none]);
  const rec = fig("recovery_in_policy");
  leg("M53 recovery within policy reads not known over the deploys it would be judged on, never 0 or met", rec.n === 1 && rec.of === 1 && rec.value === null && rec.text === "Not known" && rec.unmeasured !== null, rec);
}
const same = readFileSync(join(root, "docs/montrics.md"), "utf8") === docText();
leg("M27 docs/montrics.md is exactly what MEASURES prints", same, "regenerate: bun tests/min/fixtures/measures.ts <root> doc > docs/montrics.md");
