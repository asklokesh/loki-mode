// Driver for tests/min/control-ui.sh: the Hub's page of one goal (#goal/<id>), the goal rows in the work lists and the long goal checkbox in New work. Prints "PASS <leg>" or
// "FAIL <leg>: <why>". New file: control-ui.ts owns the shell and the run views, control-programs-routes.ts the routes; no fixture owns this page.
// G1 to G8 draw GoalsView (one goal) and GoalRows (its row in a list) from fixed data. G17 reads a real record through the real `loki status` and the real route, and holds the fixed data to what they send.
// G9 to G16 run the whole built UI in a real browser against a stand-in server on a free loopback port: no model, no Hub process. The browser is the installed
// Chrome, else Playwright's own. With neither, they print SKIP here and FAIL in CI.
// Planted defects (run 2026-12-19, each restored after; the legs that went red):
//   P1 Goals.tsx lists a held part under Done: G1. P2 the rows keep the order they were read in: G2. P3 a dropped line counts as proven: G3. P4 a proof the
//   Hub found changed still reads as proof: G3. P5 a part without a run gets a chip: G4. P6 an unpriced goal costs $0.00: G5. P7 the line that says long goals
//   are new ignores the registry: G6. P8 a failed read says there is no goal: G7. P9 the parts done as a percent: G1, G8. P10 a goal somebody stopped still
//   asks for an answer: G2, G8. P11 StartBox.tsx does not send the checkbox: G9. P12 the text box has no label: G10. P13 the focus does not follow an opened
//   goal on a phone: G11. P14 an answer does not name its run: G12.
// After the review (same way, run 2026-12-19; P1, P3, P4, P10, P11 and P14 were run again):
//   P15 Continue drops the new limit: G14, G15. P16 a goal held at its limit goes on without a word about it: G15. P17 a part shows the record's own note: G1.
//   P18 an answered question keeps its buttons: G13. P19 the question on screen is not held there: G13. P20 a stop is over at once: G1, G14. P21 the focus is
//   lost after a stop: G14. P22 a goal just started is not looked for: G16. P23 no Refresh on the empty page: G7. P24 the route sends no lines: G17. P25
//   `loki status` does not name a stopped goal: G17.
// Goals as rows (lane 8, 12.0.0; each turned its leg red and was restored): programs.ts goalBucket lists a stopped goal under Running (G2); a goal has no row in All (G2);
//   the goal page has no way back to the list it came from (G7); Escape on a goal page stays there (G11).
// Usage: bun control-goals.ts <repo root>   (LOKI_GOALS_SHOTS=<dir> also writes screenshots, desktop and 375 px, light and dark)
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.argv[2]!, CP = join(ROOT, "packages/control-plane"), UI = join(CP, "ui");
const leg = async (name: string, f: () => unknown): Promise<void> => { try { await f(); console.log(`PASS ${name}`); } catch (e) { console.log(`FAIL ${name}: ${String((e as Error).message ?? e).split("\n").slice(0, 4).join(" ").slice(0, 600)}`); } };
const ok = (c: unknown, why: string): void => { if (!c) throw new Error(why); };
const eq = (a: unknown, b: unknown, why: string): void => ok(JSON.stringify(a) === JSON.stringify(b), `${why}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
const has = (t: string, w: string): void => ok(t.includes(w), `missing "${w}" in: ${t.slice(0, 500)}`), hasNot = (t: string, w: string): void => ok(!t.includes(w), `"${w}" must not be in: ${t.slice(0, 500)}`);

const gp = await import(join(UI, "src/components/Goals.tsx"));
const { evidenceOf, REGISTRY } = await import(join(ROOT, "loki-ts/src/cli/registry.ts"));
const { renderToStaticMarkup } = await import(join(UI, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(UI, "node_modules/react/index.js"));

// ---- fixed data: the program object of `loki status --json` with what the Hub's route adds ----
type O = Record<string, unknown>;
const NOW = Date.parse("2026-12-19T12:00:00Z"), at = (min: number): string => new Date(NOW - min * 60_000).toISOString();
const run = (id: string, label: string | null): O => ({ source_id: "0123456789abcdef", run_id: id, label, cost_usd: 1.25 });
const part = (id: string, title: string, state: string, o: O = {}): O => ({ id, wave: 1, title, state, run_id: null, receipt: null, note: null, label: null, run: null, ...o });
/** The notes below are the driver's own words (loki-ts/src/plan/driver.ts history, plan/record.ts recoverProgram): written for a terminal, never shown as they are. */
const LANDED = "landed on loki/program-a1a1a1a1 at 3f2a1b9c0d1e (checks green on the merged tree)", NOT_LANDED = "VERIFIED on its own base but not landed: merge conflict in src/team.ts; a fix part rebuilds it next round", GONE = `its commit ${"3f2a1b9c".repeat(5)} is not in refs/heads/loki/program-a1a1a1a1`;
const done = (id: string, title: string, o: O = {}): O => part(id, title, "done", { note: LANDED, run_id: `e10-${id}`, receipt: `.loki/runs/e10-${id}/receipt.json`, label: "VERIFIED", run: run(`e10-${id}`, "VERIFIED"), ...o });
const line = (id: string, text: string, state: string, by: string | null = null, reason: string | null = null): O => ({ id, text, state, proven_by: by ? { part: by, receipt: `.loki/runs/e10-${by}/receipt.json` } : null, reason });
const promised = (lines: O[]): O => ({ proven: lines.filter((l) => l["state"] === "proven").length, total: lines.length, open: lines.filter((l) => l["state"] === "open").length, dropped: lines.filter((l) => l["state"] === "dropped").map(({ id, text, reason }) => ({ id, text, reason })), lines });
const PARTS = [done("p1", "Store each team's own settings"), done("p2", "Let an owner invite people by email"), part("p3", "Show who joined and when", "running", { run_id: "e10-p3", run: run("e10-p3", "RUNNING") }),
  part("p4", "Let an owner remove a person", "held", { run_id: "e10-p4", receipt: ".loki/runs/e10-p4/receipt.json", label: "NOT_PROVEN", run: run("e10-p4", "NOT_PROVEN") }), part("p5", "Write the help page", "held", { note: "waits on p3, p4, which did not land" }),
  part("p6", "Send a note when an invite is used", "not started"), part("p7", "Keep a record of every change", "lost", { run_id: "e10-p7", label: "VERIFIED", note: GONE }), part("p8", "Show a notice to new people", "held", { run_id: "e10-p8", receipt: ".loki/runs/e10-p8/receipt.json", label: "VERIFIED", run: run("e10-p8", "VERIFIED"), note: NOT_LANDED }), part("p3", "An earlier try", "superseded", { run_id: "e10-p3a", label: "FAILED" })];
const LINES = [line("a1", "Each team sees only its own settings", "proven", "p1"), line("a2", "An owner can invite a person by email", "proven", "p2"), line("a3", "The team page shows who joined and when", "open"), line("a4", "An owner can remove a person", "open"), line("a5", "An invite can be used once", "proven", "p2"), line("a6", "Invites work over text message", "dropped", null, "this project has no text message service")];
const goal = (id: string, o: O = {}): O => ({ program_id: id.padEnd(16, "0"), change_id: `program-${id.padEnd(16, "0")}`, goal: "Let teams share one account. Owners invite people, see who joined, and can remove them.", repo: "web", record: `.loki/milestones/${id.padEnd(16, "0")}.json`, wave: 2, state: "running", waiting_for: null,
  counts: {}, parts: PARTS, acceptance: promised(LINES), questions: [], answers: 1, wanted: o["state"] === "stopped" ? "stopped" : "running", stop_reason: null, usd_so_far: 4.2, cost_measured: 3, cost_runs: 5, elapsed_s: 8040, opened_by: { host: "studio", pid: 4242, this_host: true, alive: o["state"] !== "stopped" }, next: "Nothing to do. To steer it: loki answer --text \"<your direction>\" (the next round's planner reads it).", pull_request: null, ...o });
const ASK = { part: "p4", run_id: "e10-p4", question: "Should a removed person keep the files they made?", answer_with: 'loki answer e10-p4 --text "<your answer>"' };
const ASK2 = { part: "p5", run_id: "e10-p5", question: "Which languages should the help page have?", answer_with: 'loki answer e10-p5 --text "<your answer>"' };
const ALL_PROVEN = promised(LINES.slice(0, 5).map((l) => line(l["id"] as string, l["text"] as string, "proven", "p1"))), doneParts = [PARTS[0]!, PARTS[1]!];
const G = {
  working: goal("a1"), asking: goal("b2", { repo: "api", goal: "Move the billing code to the new provider", state: "running", questions: [ASK] }), askStopped: goal("b3", { state: "stopped", wanted: "running", questions: [ASK, ASK2], opened_by: { host: "studio", pid: 1, this_host: true, alive: false } }),
  limit: goal("c3", { state: "waiting", waiting_for: { reason: "usage_limit", resets_at: at(-90) } }), login: goal("c4", { state: "waiting", waiting_for: { reason: "login", resets_at: null } }),
  stopped: goal("d4", { repo: "shop", goal: "Make checkout work without an account", state: "stopped", stop_reason: "3 rounds in a row closed no goal line that was open before the round", opened_by: { host: "studio", pid: 1, this_host: true, alive: false }, next: "Run loki start here: it continues the program." }),
  capped: goal("d6", { repo: "pay", goal: "Let people pay by invoice", state: "stopped", wanted: "held", stop_reason: "the user's cap was reached", opened_by: { host: "studio", pid: 1, this_host: true, alive: false } }),
  stopping: goal("d7", { wanted: "stopped", stop_reason: "stopped by you in the Loki Hub" }), changed: goal("f8", { goal: "Put the old handbook online", state: "finished", parts: [done("p1", "Store each team's own settings", { run: run("e10-p1", "TAMPERED") }), PARTS[1]!], acceptance: ALL_PROVEN }),
  died: goal("d5", { state: "stopped", wanted: "running", opened_by: { host: "studio", pid: 1, this_host: true, alive: false } }), unknown: goal("e5", { state: "unknown", opened_by: { host: "other-mac", pid: 9, this_host: false, alive: null } }),
  finished: goal("f6", { repo: "docs", goal: "Put the handbook online", state: "finished", parts: doneParts, acceptance: ALL_PROVEN, pull_request: { url: "https://github.com/acme/docs/pull/31", draft: true } }),
  short: goal("f7", { state: "finished", acceptance: promised(LINES) }), planning: goal("a9", { wave: 0, parts: [], acceptance: promised([]), usd_so_far: null, cost_measured: 0, cost_runs: 0, elapsed_s: null, answers: 0 }),
};
const answer = (programs: O[], skipped: O[] = []): O => ({ read_at: at(0), programs, skipped });
const read = (data: unknown, o: O = {}): O => ({ data, error: null, status: data ? 200 : 0, loading: false, at: NOW, ...o });
const idOf0 = (g: O): string => g["program_id"] as string;
const draw = (p: O): string => renderToStaticMarkup(createElement(gp.GoalsView, { now: NOW, codeOnly: false, back: { href: "#needs", label: "Needs you" }, ...p }));
const wl = await import(join(UI, "src/components/WorkList.tsx"));
// The lists are the server's own answer (routes/work.ts listWork over a store with no runs), with each goal's list by the server's rule, so no leg here repeats either.
const { listWork } = await import(join(CP, "src/server/routes/work.ts")), { goalBucket } = await import(join(CP, "src/server/routes/programs.ts")), noRuns = (await import(join(CP, "src/db/migrate.ts"))).openDb(":memory:").db;
const placed = (g: O): O => ({ origin: null, ...g, bucket: goalBucket(g) });
const listed = (goals: O[], q: O = {}): O => listWork(noRuns, { ...q, goals: goals.map(placed) } as never) as O;
// The lists' own rules for goals (WorkList.tsx goalsOn, goalSummary), under the words of each tab's state.
const TABS: Record<string, string> = { needs: "waiting", running: "running", delivered: "merged", history: "closed", all: "all" };
const onTab = (goals: O[], list: string, q = "", repo?: string): O[] => wl.goalsOn(goals.map(placed), TABS[list], q, repo) as O[];
const rowOf = (g: O): { title: string; facts: string; state: string; href: string } => wl.goalSummary(placed(g));
const record = (g: O, codeOnly = false): string => renderToStaticMarkup(createElement(gp.GoalRecord, { g, codeOnly }));
const words = (html: string): string => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const idsOf = (goals: O[]): string[] => goals.map((g) => (g["program_id"] as string).replace(/0+$/, ""));
const one = (g: O, o: O = {}): string => draw({ list: read(answer([g])), id: g["program_id"], one: read(g), ...o });
/** A section of the page, by its name. */
const block = (html: string, title: string): string => { const i = html.indexOf(`<section class="lk-sect" aria-label="${title}"`); ok(i >= 0, `no section "${title}"`); return html.slice(i, html.indexOf("</section>", i)); };
const li = (html: string, text: string): string => { const m = [...html.matchAll(/<li[\s>][\s\S]*?<\/li>|<tr data-row[\s\S]*?<\/tr>/g)].find((x) => x[0].includes(text.replace(/'/g, "&#x27;"))); ok(m, `no row "${text}"`); return m![0]; };

await leg("workspace: a failed refresh hides the old commit and leaves the goal's own status alone", () => {
  const head = "a".repeat(40), g = { ...G.finished, workspace_checks: { checked: true, name: "shop", held: null, members: [{ id: "acme/docs", base: "b".repeat(40), head }], observations: [] } };
  const fresh = one(g), stale = one(g, { one: read(g, { error: "Not available", status: 503 }) });
  has(fresh, head); has(fresh, "No workspace test was recorded.");
  hasNot(stale, head); has(stale, "The workspace checks could not be refreshed."); hasNot(stale, "Review the pull request when you are ready.");
  hasNot(one(G.finished), "Workspace checks");
});

await leg("G1 one row per goal: its first sentence, its repository, a chip in words and one plain sentence for every state", () => {
  const say = (k: keyof typeof G): string => gp.sentenceOf(G[k]);
  eq(say("working"), "Working on part 3 of 8.", "running"); eq(say("asking"), "Waiting for you: 1 question.", "a question"); eq(say("askStopped"), "Waiting for you: 2 questions.", "its process ended with questions open"); eq(say("capped"), "Waiting for you: the spending limit you set is used up.", "held at its limit"); eq(gp.nextOf(G.capped), "Set a new limit below to go on. Finished parts are kept.", "and what to do about it");
  hasNot(one(G.capped), "Waiting on you"); // said once, not twice
  eq([say("stopping"), gp.sentenceOf({ ...G.stopping, parts: doneParts }), gp.sentenceOf({ ...G.stopping, state: "stopped", opened_by: { ...(G.stopping["opened_by"] as O), alive: false } })], ["Stopping. Part 3 of 8 is still running.", "Stopping. Loki is ending the step it is on.", "Stopped by you."], "a stop is not over while something works");
  eq(say("stopped"), "Stopped: 3 rounds in a row proved nothing new.", "stopped with a reason"); eq(say("died"), "Stopped: nothing is working on it now.", "stopped with none recorded");
  eq(say("finished"), "Finished: 5 of 5 lines proven.", "finished"); eq(say("short"), "Finished with 2 lines not proven and 1 dropped.", "finished short");
  ok(/^Waiting for your AI provider's usage limit to reset, /.test(say("limit")), say("limit")); eq(say("login"), "Waiting for you: sign in to your AI provider again.", "login"); ok(say("unknown").includes("another computer (other-mac)"), say("unknown"));
  // it waits for a person while its process lives: the row, the page's chip, its sentence and the next step say so, never "Running" or that it plans
  const asks = (o: O): O => placed(goal("w1", { parts: doneParts, ...o })), waits = [asks({ plan_waits: true }), asks({ ledger: { lines: [], asks: { open: [{ id: "Q1", kind: "question", text: "Which currency?" }] } } })];
  eq(waits.map((g) => [g["bucket"], gp.chipOf(g).word, gp.sentenceOf(g), rowOf(g).facts.split(" · ")[2]]), [["needs", "Needs you", "Waiting for you: its plan, before it builds.", "Waiting for you: its plan, before it builds."], ["needs", "Needs you", "Waiting for you: 1 question.", "Waiting for you: 1 question."]], "a goal that waits for a person");
  for (const g of waits) hasNot(words(one(g)), "Planning the next parts");
  eq(say("planning"), "Planning the first parts.", "no part yet"); eq(gp.sentenceOf(goal("x", { parts: doneParts })), "Planning the next parts. 2 of 2 are done.", "between rounds");
  eq(gp.sentenceOf(goal("x", { parts: [PARTS[0], { ...PARTS[2], id: "q" }, PARTS[2]] })), "Working on parts 2 and 3 of 3.", "two at once");
  eq(["stopped by you (loki control stop --all, 2026-12-19T10:00:00Z)", "stopped by you in the Loki Hub", "cancelled; run loki start to continue", "stopped by a signal"].map((stop_reason) => gp.sentenceOf(goal("x", { state: "stopped", stop_reason }))), ["Stopped by you.", "Stopped by you.", "Stopped: cancelled.", "Stopped: the program working on it was ended."], "a reason without its command");
  const r = rowOf(G.working); eq([r.title, r.facts], ["Let teams share one account.", "Long goal · web · Working on it in parts."], "the row"); eq([r.state, idsOf(onTab([G.working], "running"))], ["running", ["a1"]], "its mark and its tab");
  eq([G.asking, G.finished, G.stopped].map((g) => rowOf(g).state), ["waiting", "closed", "closed"], "a row's mark is its list's: a finished goal is closed, never merged");
  eq([G.asking, G.finished, G.short, G.stopped, G.stopping, G.changed].map((g) => [gp.chipOf(g).word, gp.chipOf(g).weight ?? ""]), [["Needs you", "look"], ["Finished", ""], ["Finished", "look"], ["Stopped", "quiet"], ["Stopping", "quiet"], ["Finished", "look"]], "the chips");
  const p = block(one(G.working), "Parts"), groups = [...p.matchAll(/<tr class="lk-grouphead">\s*<td[^>]*>\s*<span class="lk-line">([^<]+?)\s*<span/g)].map((m) => m[1]!.trim()); eq(groups, ["Running", "Done", "Not started", "Needs another try"], "the parts in their groups");
  ok(words(p).startsWith("Parts 2 of 8 done"), words(p).slice(0, 80)); const held = p.slice(p.indexOf("Needs another try")); has(held, "Let an owner remove a person"); has(words(held), "Its result was not proven, so Loki plans it again."); hasNot(p.slice(p.indexOf(">Done "), p.indexOf(">Not started ")), "Let an owner remove a person");
  has(words(p), "It needs Show who joined and when and Let an owner remove a person first, so Loki plans it again.");
  // each part's sentence comes from its state; the driver's own words stand under Details only
  has(words(li(p, "Show a notice to new people")), "Finished and proven, but it did not fit with the other parts, so Loki builds it again."); has(words(li(p, "Keep a record of every change")), "Its work is no longer on the goal's branch, so Loki plans it again."); eq(words(li(p, "Store each team")), "Store each team's own settings Verified", "a done part needs no note");
  for (const raw of ["landed on", "refs/heads", "merged tree", "which did not land"]) hasNot(words(p), raw); has(words(record(G.working)), `What Loki wrote about the parts Store each team's own settings: ${LANDED}`); has(words(li(block(one(G.asking), "Parts"), "Let an owner remove a person")), "It needs your answer."); has(words(block(one(goal("f9", { state: "finished" })), "Parts")), "Left out of the result"); has(words(block(one(G.stopped), "Parts")), "Stopped midway 1 Show who joined and when It stopped with the goal, and goes on when you continue it."); hasNot(p, "An earlier try"); has(words(p), "1 earlier part was planned again and is not listed.");
});

await leg("G2 each goal is a row on one list by the same names as a piece of work: Needs you while it waits on a person (a usage limit is the provider's wait), Delivered once finished, History once stopped, else Running; All holds every one", () => {
  const list = [G.finished, G.limit, G.working, G.stopped, G.askStopped, G.asking, G.login, G.stopping];
  const on = (l: string): string[] => idsOf(onTab(list, l));
  eq(on("needs"), ["b3", "b2", "c4"], "Needs you"); eq(on("running"), ["c3", "a1"], "Running"); eq(on("delivered"), [], "no goal is called merged: nothing has read its pull request"); eq(on("history"), ["f6", "d4", "d7"], "Closed holds the finished and the stopped"); eq(on("all").length, 8, "All");
  eq([G.limit, G.login, G.finished, G.asking].map((g) => gp.waitsFor(g) !== null), [false, true, false, true], "who waits on a person");
  eq(gp.waitsFor(goal("x", { state: "stopped", wanted: "held", stop_reason: "waiting for login: the provider login failed or expired" })).say, "sign in to your AI provider again", "a goal held for a sign-in"); has(gp.nextOf(G.login), "run claude auth login");
  eq(gp.nextOf(goal("x", { parts: [{ id: "p1", wave: 1, title: "t", state: "running", run_id: null, receipt: null, note: null, where: { say: "s", waits: true } }] })), "One part waits for you. See Waiting on you below.", "a part on a runner that waits for a person is the next step");
  eq([idsOf(onTab(list, "needs", "BILLING")), idsOf(onTab(list, "needs", "zebra")), idsOf(onTab(list, "all", "", "api"))], [["b2"], [], ["b2"]], "the search words and the repository pick leave goals out");
  eq(listed(list)["counts"], { needs: 4, running: 2, delivered: 1, history: 2, all: 8, held_deploys: 0, odd: 0 }, "counts: one for each goal on its list, and in All; Needs you counts what waits (13.6.0), and one of the three goals asks two questions");
  eq([G.askStopped, G.asking, G.login].map((g) => (listed([g])["counts"] as O)["needs"]), [2, 1, 1], "what each of the three waits for");
  eq(rowOf(G.asking).href, `#goal/${idOf0(G.asking)}`, "its row opens its page");
});

await leg("G3 a promised line is proven by a named part with a link to its run, or not proven yet, or dropped with the written reason; the count is of proven lines only", () => {
  const b = block(one(G.working), "What the goal promised"); ok(words(b).startsWith("What the goal promised 3 of 6 proven"), words(b).slice(0, 90));
  const a = li(b, "Each team sees only its own settings"); has(words(a), "Proven by Store each team's own settings Proven"); has(a, 'href="#run/0123456789abcdef/e10-p1"');
  const open = li(b, "The team page shows who joined"); has(words(open), "Not proven yet"); hasNot(open, "Proven by"); const gone = li(b, "Invites work over text message"); has(words(gone), "Why: this project has no text message service Dropped"); hasNot(words(gone), "Proven");
  has(words(li(block(one(G.short), "What the goal promised"), "An owner can remove a person")), "Not proven"); hasNot(words(block(one(G.short), "What the goal promised")), "yet");
  has(words(one(G.changed)), "Finished, but 5 proofs were changed afterwards and need a check."); has(words(block(one(G.changed), "What the goal promised")), "0 of 5 proven, 5 to check"); eq(gp.chipOf(G.changed).weight, "look", "the open goal's mark says the same");
  // an older Loki only counts the lines: the counts and the dropped ones, and where the words are
  const { lines: _l, ...counted } = promised(LINES) as O & { lines: unknown }, c = words(block(one(goal("a1", { acceptance: counted })), "What the goal promised")); has(c, "3 of 6 proven"); has(c, "2 lines are not proven yet."); has(c, "Why: this project has no text message service Dropped");
  // the Hub checks the receipt itself: a proof that was changed after sealing is not shown as proof
  const broken = goal("a1", { parts: [done("p1", "Store each team's own settings", { run: run("e10-p1", "TAMPERED") }), ...PARTS.slice(1)] }), t = li(block(one(broken), "What the goal promised"), "Each team sees only its own settings"); has(words(t), "do not rely on it"); hasNot(t, ">Proven<"); has(words(block(one(broken), "What the goal promised")), "2 of 6 proven, 1 to check"); has(li(block(one(broken), "Parts"), "Store each team"), 'data-proof="Failed"');
});

await leg("G4 a part without a run has no link and no chip; one with a run links to that run's page and carries its label", () => {
  const p = block(one(G.working), "Parts"); for (const t of ["Write the help page", "Send a note when an invite is used"]) { const r = li(p, t); hasNot(r, "<a "); hasNot(r, 'data-proof'); }
  const held = li(p.slice(p.indexOf("Needs another try")), "Let an owner remove a person"), d = li(p, "Let an owner invite people"); has(d, 'href="#run/0123456789abcdef/e10-p2"'); has(d, 'data-proof="Verified"'); has(held, 'data-proof="Not proven"'); has(li(block(one(goal("a1", { parts: PARTS.map((x) => ({ ...x, run: null })) })), "Parts"), "Let an owner invite people"), 'data-proof="Verified"'); // no Hub row: the receipt's own label
  const lost = li(p, "Keep a record of every change"); hasNot(lost, "<a "); hasNot(lost, "data-proof"); hasNot(li(p, "Show who joined and when"), "data-proof"); // the Hub has no row for that run; a running part has no result yet
});

await leg("G5 the cost says not measured, or how many parts are priced, and never a zero", () => {
  const cost = (o: O): string => { const h = record(goal("a1", o)); ok(!h.includes("$0.00") && !one(goal("a1", o)).includes("$0.00"), "a zero price"); return words(/<dt>Cost so far<\/dt><dd>([\s\S]*?)<\/dd>/.exec(h)![1]!); };
  eq(cost({}), "$4.20 (3 of 5 parts priced)", "some priced"); eq(cost({ cost_measured: 5 }), "$4.20", "all priced"); eq(cost({ usd_so_far: null, cost_measured: 0 }), "not measured", "none priced"); eq(cost({ usd_so_far: null, cost_measured: 0, cost_runs: 0 }), "no part has run yet", "none run");
  const h = one(G.working), outside = words(h.replace(/<aside[\s\S]*?<\/aside>/g, "")), inside = words(record(G.working)); for (const w of ["$", "4242", ".loki", "loki answer", "e10-"]) hasNot(outside, w); has(inside, "2h 14m since the first part started"); has(inside, "this computer (studio), process 4242, working now"); ok(/<button[^>]*aria-expanded="false"[^>]*>(?:(?!<\/button>)[\s\S])*Details/.test(block(h, "Details")) && !/<details[^>]* open/.test(h), "Details are closed");
});

await leg("G6 the page says long goals are new exactly while the registry's evidence for them is code only", () => {
  const f = REGISTRY.find((c: { name: string }) => c.name === "start").flags.find((x: { name: string }) => x.name === "--program"); eq(gp.unprovenYet(), evidenceOf(f).cls === "code-only", "the registry's word");
  const was = f.evidence; try { f.evidence = { cls: "code-only", basis: "x" }; eq(gp.unprovenYet(), true, "code only"); f.evidence = { cls: "real-run", basis: "x" }; eq(gp.unprovenYet(), false, "a real run"); } finally { f.evidence = was; }
  const NEW = "Long goals are new: no run on a real project has been recorded yet. Each finished part carries its own proof."; has(words(record(G.working, true)), NEW); hasNot(words(record(G.working)), "Long goals are new"); has(one(G.working, { codeOnly: true }), ">Preview</span>"); hasNot(one(G.working, { codeOnly: false }), ">Preview</span>");
});

await leg("G7 loading, an error, a goal that is gone and the wrong machine each have their own sentence and a way back to the list the goal was opened from", () => {
  const t = (o: O): string => words(draw({ id: "zz", ...o })); has(t({ list: read(null, { loading: true }), one: null }), "Reading the goal");
  const bad = t({ list: read(null), one: read(null, { error: "The Hub did not answer.", status: 0 }) }); has(bad, "The Hub did not answer."); has(bad, "Needs you"); hasNot(bad, "not shown on this machine");
  const not = "Goals are read from the folders on the machine that serves the Hub, so open the Hub there."; has(t({ list: read(null, { error: "loopback only", status: 403 }), one: null }), not); hasNot(t({ list: read(null, { error: "loopback only", status: 403 }), one: null }), "loopback");
  has(t({ list: read(answer([G.working])), one: read(null, { status: 404, error: "x" }) }), "This goal is not shown on this machine now."); has(draw({ list: read(null), id: "zz", one: read(null, { status: 404, error: "x" }), back: { href: "#running", label: "Running" } }), 'href="#running"');
  const kept = draw({ list: read(answer([G.working]), { error: "The Hub did not answer.", status: 0 }), id: idOf0(G.working), one: read(G.working, { error: "The Hub did not answer.", status: 0 }) }); has(words(kept), "Working on part 3 of 8."); has(words(kept), "Could not read this goal again. The Hub did not answer.");
  has(draw({ list: read(answer([G.working])), id: idOf0(G.working), one: read(G.working) }), 'class="lk-btn lk-plain lk-tap" href="#needs"');
});

await leg("G8 no percent, no sample text, no score and no estimate; a question is above everything else, and a finished goal has nothing to press", () => {
  for (const g of Object.values(G)) { const t = words(draw({ list: read(answer(Object.values(G))), id: g["program_id"], one: read(g), codeOnly: true })); const m = /.{0,20}(%|\bsample|\bdemo\b|lorem|\bscore|\blevel|estimate|remaining|time left).{0,20}/i.exec(t); ok(!m, `a word that does not belong: ${m?.[0]}`); ok(!/<progress|role="progressbar"/.test(draw({ list: read(answer([g])) })), "a progress bar"); }
  const a = one(G.asking), order = ["Waiting on you", "What the goal promised", "Parts", "Step in", "Details"].map((x) => a.indexOf(`aria-label="${x}"`)); ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1]!)), `the order ${order.join()}`); has(words(a), "About the part: Let an owner remove a person"); has(a, ASK.question);
  const two = words(one(G.askStopped)); has(two, "Also waiting Which languages should the help page have? Answer this one"); has(two, "Answer below, then continue the goal."); has(two, "Continue this goal");
  const lone = one(goal("b4", { questions: [ASK2] })); has(words(lone), ASK2.question); has(lone, "Your answer</label><textarea"); const off = one(goal("b4", { state: "stopped", questions: [ASK] })); hasNot(one(G.stopping), "Continue this goal"); hasNot(one(G.stopping), "<textarea"); has(words(one(G.stopped)), "A limit you set before is not carried over, so set it again here if you want one."); hasNot(off, "Waiting on you"); has(words(off), "It left 1 question open: continue it first, then answer here.");
  hasNot(one(G.working), "Waiting on you"); const f = one(G.finished); hasNot(f, "<textarea"); hasNot(f, "Step in"); has(f, "https://github.com/acme/docs/pull/31"); hasNot(one(G.working), "On GitHub"); hasNot(one(G.unknown), "<textarea");
  const long = goal("a1", { goal: `Share an account. ${"More words about it. ".repeat(60)}` }); has(words(one(long)), "The whole goal Share an account. More words"); has(one(G.working), "Let teams share one account.</h1>"); has(words(block(one(G.working), "The goal")), "Owners invite people, see who joined, and can remove them."); eq(words(one(G.working)).split("Let teams share one account.").length, 2, "its first sentence is not said twice");
  const evil = one(goal("a1", { goal: "<img src=x onerror=alert(1)>", pull_request: { url: "javascript:alert(1)", draft: null } })); ok(!/<img|href="javascript/.test(evil), "markup from a record was drawn");
  const src = readFileSync(join(UI, "src/components/Goals.tsx"), "utf8") + readFileSync(import.meta.path, "utf8"); ok(!/[\u2013\u2014]|\p{Extended_Pictographic}/u.test(src), "a dash or picture character in the source");
});

// ---- what the real routes send: a goal's record on disk, read by the real `loki status`, sent by the real route, drawn by the page ----
const ROUTES = join(CP, "src/server/routes/programs.ts");
await leg("G18 a part says where it runs, a part that waits is listed, and each repository says whose turn it is to merge", () => {
  const say = "No live runner has worked on acme/api yet. If none holds it, start one there with loki queue work.";
  const out = goal("g1", { parts: [done("p1", "Store each team's own settings"), part("p3", "Show who joined and when", "running", { where: { say, waits: true, no_runner: true } })] });
  const page = one(out); has(words(block(page, "Parts")), say); has(words(block(page, "Waiting on you")), `Part Show who joined and when: ${say}`); // the phone summary draws only in a browser
  const url = (n: number): string => `https://github.com/acme/r/pull/${n}`, repos = [{ name: ".", parts_done: 1, parts: 1, pull_request: url(1), draft: false }, { name: "acme/api", parts_done: 1, parts: 1, pull_request: url(2), draft: false }];
  const two = goal("g2", { state: "finished", repos, merge_order: [".", "acme/api"] });
  // Finishing a goal proves no merge. The host can already have merged one or all of its pull requests.
  const merged = { prs: { checking: false, states: { [url(1)]: { state: "merged" }, [url(2)]: { state: "merged" } } } };
  const single = one(G.finished, { prs: { checking: false, states: { "https://github.com/acme/docs/pull/31": { state: "merged", checked_at: at(0), merged_at: at(1) } } } });
  has(single, ">View pull request</a>"); hasNot(single, ">Draft</a>"); has(words(single), "Merged");
  const wasDraft = { ...two, repos: [{ ...repos[0]!, draft: true }, repos[1]!] };
  const rows = block(one(wasDraft, merged), "Repositories of this goal");
  has(words(rows), "Merged."); has(rows, ">View pull request</a>"); hasNot(rows, ">Draft</a>"); hasNot(rows, ">Open</a>");
  has(words(block(one(wasDraft, { prs: { checking: false, states: { [url(1)]: { state: "closed" } } } }), "Repositories of this goal")), "Closed without merging.");
  has(words(one(G.finished)), "This goal is finished. Check the pull request on the code host to see whether it merged.");
  has(words(one(two, merged)), "This goal is finished. Check each pull request on the code host to see whether it merged.");
  has(gp.nextOf({ ...two, workspace_checks: { held: "missing proof" } }), "Check the workspace record");
  has(gp.nextOf({ ...G.changed, repos }), "Look at the lines marked Check this");
  has(gp.nextOf({ ...G.finished, pull_request: null }), "Each finished part below carries its own proof.");
  has(words(rows), "Planned merge order"); hasNot(words(rows), "merge and deploy each pull request");
  has(words(one(wasDraft, { prs: { checking: false, states: { [url(1)]: { state: "open" } } } })), "Check whether the pull request is still a draft.");
  const turns = (first: string): string => words(block(one(two, { prs: { checking: false, states: { [url(1)]: { state: first }, [url(2)]: { state: "open" } } } }), "Repositories of this goal"));
  has(turns("open"), "Merge this one now."); has(turns("open"), "Merge after web (this folder)."); has(turns("merged"), "Merged."); has(turns("merged"), "Merge this one now."); hasNot(turns("merged"), "Merge after");
  hasNot(words(one(two)), "Merge this one now.");
  // red when: a finished goal waits for a repository that opened no pull request
  const bare = goal("g3", { state: "finished", repos: [{ ...repos[0]!, pull_request: null }, repos[1]!], merge_order: [".", "acme/api"] });
  const last = words(block(one(bare, { prs: { checking: false, states: { [url(2)]: { state: "open" } } } }), "Repositories of this goal"));
  has(last, "Merge this one now."); hasNot(last, "Merge after");
});
await leg("G19 where a part runs is read from the queue's own row and the runners the Hub knows, held to the caller's organisation", async () => {
  // Red when partWheres skips the runner list (a), reads a held item as waiting for a runner (c), or drops its organisation filter (d).
  const { partWheres } = await import(ROUTES), { actorStore } = await import(join(CP, "src/server/actor.ts"));
  const { db, sqlite } = (await import(join(CP, "src/db/migrate.ts"))).openDb(":memory:"), at = new Date().toISOString();
  const put = (id: string, repo: string, held: string | null): void => void sqlite.query("insert into queue_items (id, kind, repo, ref, request, state, created_at, updated_at, org_id, held_reason) values (?, 'start', ?, ?, '{}', 'queued', ?, ?, 'acme', ?)").run(id, repo, `${repo}#1`, at, at, held);
  put("q1", "acme/api", null); put("q2", "acme/web", null); put("q3", "acme/api", "Over the budget.");
  // red when: partWheres counts a computer that only ran acme/web by hand (kind cli) as a runner that takes queued work
  sqlite.query("insert into runners (org_id, id, name, kind, first_seen, last_heard_at) values ('acme', 'c1', 'laptop', 'cli', ?, ?)").run(at, at);
  db.insert((await import(join(CP, "src/db/schema.ts"))).runs).values({ sourceId: "0000000000000002", runId: "r02", orgId: "acme", originRepo: "acme/web", startedAt: at, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0 }).run();
  sqlite.query("insert into runner_runs (org_id, source_id, run_id, runner_id, linked_at) values ('acme', '0000000000000002', 'r02', 'c1', ?)").run(at);
  sqlite.query("insert into runners (org_id, id, name, kind, first_seen, last_heard_at) values ('acme', 'r1.queue', 'build-2', 'queue', ?, ?)").run(at, at);
  db.insert((await import(join(CP, "src/db/schema.ts"))).runs).values({ sourceId: "0000000000000001", runId: "r01", orgId: "acme", originRepo: "acme/api", startedAt: at, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0 }).run();
  sqlite.query("insert into runner_runs (org_id, source_id, run_id, runner_id, linked_at) values ('acme', '0000000000000001', 'r01', 'r1.queue', ?)").run(at);
  const g = { remote_hub: "http://127.0.0.1:1" }, look = (item: string): { say: string; waits: boolean; no_runner?: true } => partWheres(db, sqlite, g, [{ state: "running", remote: { item, attempt: 1 } }])[0];
  const same = (got: unknown, want: unknown, what: string): void => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: ${JSON.stringify(got)}`); };
  same(look("q1"), { say: "Waits in the queue for a runner that holds acme/api.", waits: false }, "a live runner holds it");
  same(look("q2"), { say: "No live runner has worked on acme/web yet. If none holds it, start one there with loki queue work.", waits: true, no_runner: true }, "no runner holds it");
  same(look("q3"), { say: "Waits for you on the Hub: Over the budget.", waits: true }, "held for a person");
  same(actorStore.run({ kind: "token", orgId: "other" } as never, () => look("q3")), { say: "Its item is in the queue of another Hub (127.0.0.1:1).", waits: false }, "another organisation reads nothing of the row");
});
if (!existsSync(ROUTES)) console.log("SKIP G17: this tree has no goal routes yet (server/routes/programs.ts)");
else await leg("G17 the real route's answer has every field the fixed data here has, with the words of each promised line, and a stopped goal stays in it", async () => {
  const t = realpathSync(mkdtempSync(join(tmpdir(), "loki-control-goals-real-"))), was = process.env["HOME"];
  try {
    process.env["HOME"] = join(t, "home"); const web = join(t, "web"), bin = join(t, "loki"), LK = join(ROOT, "loki-ts/src"); for (const d of [join(t, "home/.loki/dashboard"), web, join(t, "hub")]) mkdirSync(d, { recursive: true });
    for (const d of [web, join(t, "hub")]) execFileSync("git", ["init", "-q", d]); writeFileSync(join(t, "home/.loki/dashboard/projects.json"), JSON.stringify({ projects: { web: { path: web } } })); writeFileSync(bin, `#!/bin/sh\nexec bun --no-env-file --config=/dev/null "${join(LK, "cli.ts")}" "$@"\n`, { mode: 0o755 });
    const rg = await import(join(LK, "plan/record.ts")), { createApp } = await import(join(CP, "src/server/app.ts")), p = rg.openProgram(web, "Let teams share one account. Owners invite people.");
    rg.addAcceptance(p, 1, [{ text: "Each team sees only its own settings" }, { text: "An owner can invite a person by email" }]); rg.addProgramWave(p, [{ id: "p1", title: "Store each team's own settings", slice: "x" }, { id: "p2", title: "Invite people by email", slice: "x" }]); rg.startPart(p, "p1", { run_id: "e10-p1", worktree: null });
    Object.assign(rg.findPart(p.rec, "p1"), { state: "done", result: { verdict: "VERIFIED", rc: 0, head_sha: null, receipt: ".loki/runs/e10-p1/receipt.json" } }); rg.proveLine(p, p.rec.acceptance[0].id, { part: "p1", receipt: ".loki/runs/e10-p1/receipt.json" }); p.rec.wanted = "running"; rg.writeProgram(p.path, p.rec);
    const app = createApp({ dbPath: join(t, "control.db"), repoDir: join(t, "hub"), answerDir: join(t, "answers"), loopbackOnly: true, startBin: bin }), id = p.rec.spec_sha256.slice(0, 16);
    const call = async (path: string, method = "GET"): Promise<O> => { const a = await app.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) }), { requestIP: () => ({ address: "127.0.0.1" }) }); ok(a.status === 200, `${method} ${path}: ${a.status}`); return (await a.json()) as O; };
    const got = await call(`/v1/programs/${id}`), missing = (want: O, have: O, at: string): string[] => Object.keys(want).filter((k) => !(k in have)).map((k) => `${at}${k}`);
    eq([...missing(G.working, got, ""), ...missing(G.working["acceptance"] as O, got["acceptance"] as O, "acceptance."), ...missing(PARTS[0]!, (got["parts"] as O[])[0]!, "parts[].")], [], "fields the page is drawn from here that the route does not send");
    const b = block(one(got), "The goal, line by line"); has(words(li(b, "Each team sees only its own settings")), "Shown by Store each team's own settings"); has(words(li(b, "An owner can invite a person by email")), "Not shown yet"); // this Loki sends its ledger; the page of a Loki that does not is drawn by the legs above
    await call(`/v1/programs/${id}/stop`, "POST"); for (const g of [((await call("/v1/programs"))["programs"] as O[])[0], await call(`/v1/programs/${id}`)]) eq([g?.["program_id"], g?.["wanted"], g?.["stop_reason"]], [id, "stopped", "stopped by you in the Loki Hub"], "a stopped goal is still there"); app.close();
  } finally { process.env["HOME"] = was; rmSync(t, { recursive: true, force: true }); }
});

if (existsSync(ROUTES)) await leg("G18 a goal's stopped part is one card with its goal: Needs you, Work and the list by state count it once", async () => {
  const t = realpathSync(mkdtempSync(join(tmpdir(), "loki-control-goals-one-"))), was = process.env["HOME"];
  try {
    process.env["HOME"] = join(t, "home"); const web = join(t, "web"), bin = join(t, "loki"), LK = join(ROOT, "loki-ts/src"); for (const d of [join(t, "home/.loki/dashboard"), web, join(t, "hub")]) mkdirSync(d, { recursive: true });
    for (const d of [web, join(t, "hub")]) execFileSync("git", ["init", "-q", d]); writeFileSync(join(t, "home/.loki/dashboard/projects.json"), JSON.stringify({ projects: { web: { path: web } } })); writeFileSync(bin, `#!/bin/sh\nexec bun --no-env-file --config=/dev/null "${join(LK, "cli.ts")}" "$@"\n`, { mode: 0o755 });
    const rg = await import(join(LK, "plan/record.ts")), { createApp } = await import(join(CP, "src/server/app.ts")), p = rg.openProgram(web, "Let teams share one account.");
    rg.addAcceptance(p, 1, [{ text: "An owner can remove a person" }]); rg.addProgramWave(p, [{ id: "p1", title: "Let an owner remove a person", slice: "x" }]); rg.startPart(p, "p1", { run_id: "e10-p1", worktree: null });
    Object.assign(rg.findPart(p.rec, "p1"), { state: "held", result: { verdict: "NOT_PROVEN", rc: 1, head_sha: null, receipt: ".loki/runs/e10-p1/receipt.json" } }); p.rec.wanted = "held"; rg.writeProgram(p.path, p.rec);
    const app = createApp({ dbPath: join(t, "control.db"), repoDir: join(t, "hub"), answerDir: join(t, "answers"), loopbackOnly: true, startBin: bin }), id = p.rec.spec_sha256.slice(0, 16);
    const call = async (path: string, body?: O): Promise<O> => { const a = await app.app.fetch(new Request(`http://127.0.0.1${path}`, { method: body ? "POST" : "GET", headers: { host: "127.0.0.1", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), { requestIP: () => ({ address: "127.0.0.1" }) }); ok(a.status === 200, `${path}: ${a.status}`); return (await a.json()) as O; };
    const ev = (seq: number, type: string, data: O): O => ({ v: 1, seq, ts: new Date().toISOString(), run: "e10-p1", type, stage: null, data });
    await call("/v1/ingest", { source: "s1", run_id: "e10-p1", events: [ev(0, "run.started", { provider: "claude", model: "haiku", task_source: "text", change_id: `program-${id}` }), ev(1, "run.completed", { verdict: "NOT_PROVEN" })] });
    eq((((await call("/v1/programs"))["programs"] as O[])[0]!)["bucket"], "needs", "the goal waits on a person");
    const needs = await call("/v1/needs"), list = await call("/v1/work"), byState = await call("/v1/work?state=all");
    eq((needs["items"] as O[]).map((n) => n["id"]), [`goal:${id}`], "one card, the goal's");
    eq([needs["total"], (list["counts"] as O)["needs"]], [1, 1], "Needs you and Work");
    eq([(byState["work"] as O[]).length, (byState["states"] as O)["all"], (byState["states"] as O)["waiting"]], [0, 0, 0], "the list by state leaves the part to the goal's row");
    app.close();
  } finally { process.env["HOME"] = was; rmSync(t, { recursive: true, force: true }); }
});

// ---- the whole UI in a real browser ----
const { chromium } = await import(join(CP, "node_modules/playwright-core/index.mjs"));
const launch = async () => { for (const o of [{ channel: "chrome" }, {}]) { try { return await chromium.launch({ ...o, timeout: 20_000 }); } catch { /* try the next one */ } } return null; };
const dir = mkdtempSync(join(tmpdir(), "loki-control-goals-")), shots = process.env["LOKI_GOALS_SHOTS"];
let browser: Awaited<ReturnType<typeof launch>> = null, server: ReturnType<typeof Bun.serve> | null = null;
try {
  browser = await launch();
  if (!browser) console.log(process.env["CI"] ? "FAIL G9 to G16: no Chrome on this machine, and this is CI" : "SKIP G9 to G16: no Chrome on this machine");
  else {
    cpSync(join(UI, "public/fonts"), join(dir, "fonts"), { recursive: true });
    const built = await Bun.build({ entrypoints: [join(UI, "src/main.tsx")], outdir: dir, target: "browser", external: ["/fonts/*"], define: { "process.env.NODE_ENV": '"production"' } });
    ok(built.success, `the UI did not build: ${built.logs.join(" ").slice(0, 300)}`);
    writeFileSync(join(dir, "index.html"), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Loki Hub</title><link rel="icon" href="data:,"><link rel="stylesheet" href="main.css"></head><body><div id="root"></div><script type="module" src="main.js"></script></body></html>');
    // The stand-in answers as the real routes do (server/routes/programs.ts): a stop is written in the record and the goal stays listed; its driver ends when it ends
    // (ended()); an answer is stored at once, but a status that began before it still lists the question (lag); a start opens the goal a moment later (opening).
    let programs: O[] = [], denied = false, lag = false, opening = 0;
    const alter = (id: string, f: (g: O) => O): void => { programs = programs.map((g) => (g["program_id"] === id ? { ...g, ...f(g) } : g)); };
    const ended = (id: string, o: O = {}): void => alter(id, (g) => ({ state: "stopped", opened_by: { ...(g["opened_by"] as O), alive: false }, parts: (g["parts"] as O[]).map((p) => (p["state"] === "running" ? { ...p, note: "its process is gone; loki start here resumes it" } : p)), ...o }));
    const posts: { path: string; body: O }[] = [], says: Record<string, () => Response> = {};
    const EFFECT = "No new part starts. A part that is running now finishes its own work first.";
    const CARD = { summary: ASK.question, choices: ["Yes, keep them", "No, delete them"], details: `${ASK.question} The goal does not say.`, source: "model", decidable: true };
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: async (req) => {
      const u = new URL(req.url), p = u.pathname, json = (b: unknown, status = 200): Response => Response.json(b, { status });
      if (req.method === "POST") {
        posts.push({ path: p, body: (await req.json().catch(() => ({}))) as O }); if (says[p]) return says[p]!();
        const gid = p.split("/")[3]!, sent = posts.at(-1)!.body;
        if (p.endsWith("/answer") && !lag) alter(gid, (g) => ({ questions: (g["questions"] as O[]).filter((q) => q["run_id"] !== sent["run_id"]) }));
        if (p.endsWith("/answer") || p.endsWith("/steer")) return json({ ok: true, applies: "Read before the next round of parts." });
        if (p.endsWith("/stop")) { alter(gid, () => ({ wanted: "stopped", stop_reason: "stopped by you in the Loki Hub" })); return json({ ok: true, effect: EFFECT }); }
        if (p === "/v1/start") { const go = (): void => { const had = programs.find((g) => g["goal"] === sent["target"]); programs = [{ ...G.working, ...had, goal: sent["target"], state: "running", wanted: "running", stop_reason: null, opened_by: G.working["opened_by"] }, ...programs.filter((g) => g !== had)]; }; if (sent["program"]) { if (opening) setTimeout(go, opening); else go(); } return json({ ok: true, state: "running", run_id: "e10-p3", source_id: "0123456789abcdef", pid: 1, command: "start" }); }
        return json({ ok: true, path: "x", resume: "" });
      }
      if (denied && p.startsWith("/v1/programs")) return json({ error: "loopback only" }, 403);
      if (p === "/v1/programs") return json({ ...answer(programs.map(placed).map((g) => ({ ...g, parts: (g["parts"] as O[]).map(({ run: _r, ...x }) => x) }))), read_at: new Date().toISOString() });
      if (p.startsWith("/v1/programs/")) { const g = programs.find((x) => x["program_id"] === p.split("/")[3]); return g ? json(placed(g)) : json({ error: "no goal with this id on this machine", code: "program_not_found" }, 404); }
      if (p === "/v1/runs/0123456789abcdef/e10-p4") return json({ question: CARD });
      if (p === "/v1/providers") return json({ providers: [{ id: "claude", installed: true }, { id: "opencode", installed: true }] });
      if (p === "/v1/repos") return json({ repos: ["web", "api"], default_repo: "web" });
      if (p === "/v1/work") { const q = Object.fromEntries(u.searchParams); return json({ ...listed(programs, { bucket: q["bucket"], q: q["q"], label: q["label"], repo: q["repo"] }), states: { queued: 0, running: 0, waiting: 0, ready: 0, merged: 0, closed: 0, all: 0 }, caps: { act: true, queue: false, repo_local: null } }); }
      if (p === "/v1/pr-state") return json({ states: {}, checking: false });
      if (p === "/v1/stream") return new Response(new ReadableStream({ start() { /* held open: no run changes */ } }), { headers: { "content-type": "text/event-stream" } });
      if (p === "/v1/runs") return json({ runs: [], next_cursor: null });
      if (p === "/health") return json({ version: "0.0.0", installed_version: "0.0.0" });
      if (p.startsWith("/v1/")) return json({ error: "not served by the stand-in" }, 404);
      return new Response(Bun.file(join(dir, p === "/" ? "index.html" : p.slice(1))));
    } });
    const url = `http://127.0.0.1:${server.port}/`, axeSrc = readFileSync(join(CP, "node_modules/axe-core/axe.min.js"), "utf8"), ALL = [G.working, G.finished, G.asking, G.stopped];
    const SIZES = { desktop: { width: 1440, height: 900 }, phone: { width: 375, height: 812 } } as const;
    const open = async (size: keyof typeof SIZES, scheme: "light" | "dark", hash: string, until: string) => {
      const ctx = await browser!.newContext({ viewport: SIZES[size], colorScheme: scheme, reducedMotion: "reduce" }), page = await ctx.newPage(), errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message)); page.setDefaultTimeout(10_000);
      await page.goto(`${url}#${hash}`); await page.waitForSelector(until, { state: "attached" });
      return { page, errors, close: () => ctx.close() };
    };
    const idOf = (g: O): string => g["program_id"] as string;

    await leg("G9 the New work checkbox sends program: true, and the dialog then leads to All work, where the goal is in every state, and not to the run of one part; without it nothing about a goal is sent", async () => {
      const { page, close } = await open("desktop", "light", "running", 'button[aria-label="New work"]');
      const inParts = page.locator("dialog").getByLabel("Work on it in parts (a long goal)");
      try {
        await page.click('button[aria-label="New work"]'); eq(await page.evaluate("[...document.querySelectorAll('[id]')].map((e) => e.id).filter((id, i, all) => all.indexOf(id) !== i)"), [], "an empty Hub shows the box twice, and every id is still used once, so the dialog's label belongs to the dialog's box");
        await page.fill('dialog textarea', "Let teams share one account"); await page.click('dialog [data-testid=select][aria-label="Where"]'); await page.click('.lk-menu [role^=menuitem]:has-text("web")');
        await inParts.check(); if (shots) await page.screenshot({ path: join(shots, "desktop-light-new-work.png") });
        await page.evaluate(axeSrc); eq(await page.evaluate("axe.run(document.querySelector('dialog')).then((r) => r.violations.map((v) => v.id + ': ' + v.nodes[0].html.slice(0, 120)))"), [], "axe on the dialog");
        await page.click('button:text-is("Start the goal")'); eq(await page.getAttribute('dialog a:text-is("Follow it")', "href"), "#work", "where the goal is followed: the one list that holds it while it builds and while its plan waits for a go");
        eq(posts.at(-1), { path: "/v1/start", body: { target: "Let teams share one account", repo: "web", program: true } }, "what was sent");
        await inParts.check(); await page.fill('dialog textarea', "https://github.com/acme/web/issues/12"); await page.waitForSelector('dialog [role="alert"]:has-text("not as an issue link")'); ok(await page.isDisabled('button:text-is("Start the goal")'), "an issue is not a long goal"); await inParts.uncheck();
        await page.fill('dialog textarea', "Fix the footer"); await page.click('dialog .lk-acts button:text-is("Start")'); await page.waitForFunction("!document.querySelector('dialog textarea').value"); eq(posts.at(-1)!.body, { target: "Fix the footer", repo: "web" }, "an ordinary start");
        await page.setViewportSize(SIZES.phone); if (shots) await page.screenshot({ path: join(shots, "phone-light-new-work.png") });
      } finally { await close(); programs = []; }
    });
    await leg("G10 axe-core finds nothing on the list with goals in it and on a goal, at desktop width and at 375 px, light and dark, Details closed and open; nothing scrolls sideways", async () => {
      const bad: string[] = [];
      for (const size of ["desktop", "phone"] as const) for (const scheme of ["light", "dark"] as const) for (const [name, hash, ps] of [["list", "all", ALL], ["working", `goal/${idOf(G.working)}`, ALL], ["asking", `goal/${idOf(G.asking)}`, ALL], ["finished", `goal/${idOf(G.finished)}`, ALL], ["stopped", `goal/${idOf(G.stopped)}`, ALL], ["limit", `goal/${idOf(G.capped)}`, [...ALL, G.capped]], ["stopping", `goal/${idOf(G.stopping)}`, [...ALL, G.stopping]], ["none", "home", []]] as const) {
        programs = [...ps];
        const { page, errors, close } = await open(size, scheme, hash, name === 'none' ? '[data-testid=startbox] textarea' : name === 'list' ? '[data-row^="goal:"], [data-testid=list-row]' : name === 'asking' ? '[aria-label="Answers to choose from"]' : '[data-testid=goal-page] h1'), where = `${size} ${scheme} ${name}`;
        try {
          if (shots) {
            await page.screenshot({ path: join(shots, `${size}-${scheme}-${name}.png`) });
            if (name !== "none" && !(name === "list" && size === "phone")) {
              // The desktop list no longer opens a goal alongside its rows.
              const h = await page.locator(name === "list" ? "main" : "[data-testid=goal-page]").evaluate((el) => el.scrollHeight);
              await page.setViewportSize({ width: SIZES[size].width, height: Math.min(4000, h + 130) });
              // Wait for a resized viewport to paint before the browser captures its lower edge.
              await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))");
              await page.screenshot({ path: join(shots, `${size}-${scheme}-${name}-whole.png`) });
              await page.setViewportSize(SIZES[size]);
            }
          }
          await page.evaluate("document.querySelectorAll('details').forEach((d) => { d.open = true; })"); await page.evaluate(axeSrc);
          const found = (await page.evaluate("axe.run(document.querySelector('main')).then((r) => r.violations.map((v) => v.id + ': ' + v.nodes.slice(0, 3).map((n) => n.html.slice(0, 90) + ' ' + (n.any[0] ? n.any[0].message : '')).join(' | ')))")) as string[];
          bad.push(...found.map((f) => `${where}: ${f}`));
          const wide = await page.evaluate("[document.documentElement, ...document.querySelectorAll('.lk-scroll, .lk-split, .lk-pbody')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className + ' ' + e.scrollWidth + '>' + e.clientWidth).join()");
          if (wide) bad.push(`${where}: sideways scroll ${wide}`); bad.push(...errors.map((e) => `${where}: page error ${e}`));
        } finally { await close(); }
      }
      if (shots) for (const b of bad) console.error(b);
      ok(bad.length === 0, `${bad.length} findings, the first: ${bad[0]}`);
    });
    await leg("G11 from the keyboard: j steps onto a goal row without opening it, Enter opens it, Escape goes back to the list it came from; on a phone the goal replaces the list and the arrows scroll", async () => {
      programs = [...ALL]; const hash = (p: { evaluate: (f: string) => Promise<unknown> }): Promise<unknown> => p.evaluate("location.hash");
      const { page, close } = await open("desktop", "light", "all", 'main a[href^="#goal/"]');
      try {
        await page.keyboard.press("j"); await page.waitForFunction("(document.activeElement.getAttribute('href') || '').startsWith('#goal/')").catch(async () => { throw new Error(`j did not focus a goal row: active ${await page.evaluate("document.activeElement.outerHTML.slice(0, 120)")}, rows ${await page.evaluate("document.querySelectorAll('tr[data-row]').length")}`); }); eq(await hash(page), "#all", "j only moves the focus onto a goal row");
        await page.keyboard.press("Enter"); await page.waitForSelector('[data-testid=goal-page] h1'); ok(String(await hash(page)).startsWith("#goal/"), "Enter opens it");
        await page.keyboard.press("Escape"); await page.waitForFunction("location.hash === '#work'"); await page.waitForSelector('main a[href^="#goal/"]');
        await page.goto(`${url}#goal/${idOf(G.asking)}`); await page.waitForSelector('[data-testid=goal-page] h1'); await page.keyboard.press("ArrowDown"); eq(await hash(page), `#goal/${idOf(G.asking)}`, "an arrow does not change the goal");
      } finally { await close(); }
    });
    await leg("G12 a question is answered on the page with the run's own offered answers, and a direction is sent; a refusal shows its sentence and keeps the text", async () => {
      programs = [...ALL]; posts.length = 0; const id = idOf(G.asking), { page, close } = await open("desktop", "light", `goal/${id}`, '[aria-label="Answers to choose from"]');
      try {
        await page.click('button:text-is("Write your own answer")'); await page.getByLabel("Your answer").fill("x"); await page.click('[aria-label="Answers to choose from"] button:text-is("Yes, keep them")'); await page.waitForSelector('[data-testid=goal-page] [role="status"]:has-text("Your answer was sent. Read before the next round of parts.")');
        eq(posts, [{ path: `/v1/programs/${id}/answer`, body: { run_id: "e10-p4", text: "Yes, keep them", repo: "api" } }], "the goal's own answer route"); await page.waitForSelector('[data-testid=goal-result]:has-text("Working on part 3 of 8.")'); ok(await page.isVisible('[data-testid=goal-page] [role="status"]:has-text("Your answer was sent.")'), "what became of the answer stays after the question is gone");
        const box = page.getByLabel("Tell it something"), steer = `/v1/programs/${id}/steer`, refusal = "Another run is working in this folder, and it would read this too. Send it when that run ends."; says[steer] = () => Response.json({ error: refusal }, { status: 409 });
        ok(await page.isDisabled('[data-testid=goal-page] button:text-is("Send")'), "nothing to send yet"); await box.fill("Keep the old invoices readable"); await page.click('[data-testid=goal-page] button:text-is("Send")'); await page.waitForSelector(`[data-testid=goal-page] [role="alert"]:has-text("${refusal}")`); eq(await box.inputValue(), "Keep the old invoices readable", "the text is kept");
        delete says[steer]; await page.click('[data-testid=goal-page] button:text-is("Send")'); await page.waitForSelector('[data-testid=goal-step-in] [role="status"]:has-text("Sent. Read before the next round of parts.")'); eq(posts.at(-1), { path: steer, body: { text: "Keep the old invoices readable", repo: "api" } }, "the direction"); eq(await box.inputValue(), "", "the box is empty again");
      } finally { await close(); }
    });
    const again = async (page: { click: (q: string) => Promise<unknown>; waitForSelector: (q: string) => Promise<unknown> }): Promise<void> => { await page.click('button:text-is("Refresh"):not([aria-disabled]):not([aria-busy])'); await page.waitForSelector('button:text-is("Refresh"):not([aria-disabled]):not([aria-busy])'); };
    await leg("G13 one answer for a question: its buttons are gone until the machine has read it; the question on screen and a half written answer stay when another question arrives", async () => {
      const q = goal("b2", { goal: "Move the billing code to the new provider", repo: "api", questions: [ASK2] }), id = idOf(q); programs = [q]; posts.length = 0; lag = true;
      const { page, errors, close } = await open("desktop", "light", `goal/${id}`, '[data-testid=goal-page] textarea'), shown = '[data-testid=goal-waiting] p > b';
      try {
        await page.getByLabel("Your answer").fill("English and Sp"); alter(id, () => ({ questions: [ASK, ASK2] })); await again(page); await page.waitForSelector('[data-testid=goal-page] :text("Also waiting")');
        eq([await page.textContent(shown), await page.getByLabel("Your answer").inputValue()], [ASK2.question, "English and Sp"], "nothing moved under the writer's hand");
        await page.click('[data-testid=goal-page] button:text-is("Answer this one")'); await page.waitForSelector('[aria-label="Answers to choose from"]'); eq(await page.textContent(shown), ASK.question, "the other one, when it is asked for"); await page.click(`[data-testid=goal-page] button[aria-label="Answer this one: ${ASK2.question}"]`); eq(await page.getByLabel("Your answer").inputValue(), "English and Sp", "the half written answer is kept");
        await page.click(`[data-testid=goal-page] button[aria-label="Answer this one: ${ASK.question}"]`); await page.click('[aria-label="Answers to choose from"] button:text-is("Yes, keep them")'); await page.waitForSelector('[data-testid=goal-page] :text("You answered: Yes, keep them")'); await again(page);
        eq([await page.textContent(shown), await page.locator('[aria-label="Answers to choose from"], [data-testid=goal-waiting] textarea').count(), posts.length], [ASK.question, 0, 1], "the machine still lists it: nothing to press again"); ok(await page.isVisible('[data-testid=goal-result]:has-text("Waiting for you: 1 question.")'), "only the open one is counted"); if (shots) await page.screenshot({ path: join(shots, "desktop-light-answered.png") });
        alter(id, () => ({ questions: [ASK2] })); await again(page); await page.waitForSelector(`${shown}:has-text("Which languages")`); eq(await page.getByLabel("Your answer").inputValue(), "English and Sp", "the next question, with what was written"); await page.click('button:text-is("Send the answer")'); await page.waitForSelector('[data-testid=goal-result]:has-text("Working on part 3 of 8.")');
        eq(posts.map((x) => [x.body["run_id"], x.body["text"]]), [["e10-p4", "Yes, keep them"], ["e10-p5", "English and Sp"]], "one answer each"); eq(errors, [], "page errors");
      } finally { lag = false; await close(); }
    });
    await leg("G14 Stop asks once and can be taken back; it says what still runs until that ends, then Continue is there; a stopped goal, also one Loki gave up on, is found again after a reload", async () => {
      programs = [G.working]; posts.length = 0; const id = idOf(G.working), { page, errors, close } = await open("desktop", "light", `goal/${id}`, '[data-testid=goal-page] h1'), focus = (): Promise<unknown> => page.evaluate("document.activeElement.textContent");
      try {
        await page.click('[data-testid=goal-page] button:text-is("Stop")'); await page.waitForSelector("text=A part that is running finishes its own work first."); eq(await page.evaluate("!!document.activeElement.closest('dialog[open]')"), true, "the focus is in the question"); if (shots) await page.screenshot({ path: join(shots, "desktop-light-stop.png") });
        await page.keyboard.press("Escape"); await page.waitForFunction("document.activeElement.textContent === 'Stop'"); eq([posts.length, await page.evaluate("location.hash")], [0, `#goal/${id}`], "taken back: nothing sent, still here");
        await page.keyboard.press("Enter"); await page.click('button:text-is("Stop the goal")'); await page.waitForSelector('[data-testid=goal-result]:has-text("Stopping. Part 3 of 8 is still running.")'); eq(posts, [{ path: `/v1/programs/${id}/stop`, body: { repo: "web" } }], "one stop");
        eq(await focus(), EFFECT, "the focus is on what the stop does, in the route's words"); eq(await page.locator('button:text-is("Continue")').count(), 0, "not before that part ends"); await again(page); ok(await page.isVisible('[data-testid=goal-result]:has-text("Stopping.")'), "still so after the machine was asked");
        ended(id); await again(page); await page.waitForSelector('[data-testid=goal-result]:has-text("Stopped by you.")'); hasNot((await page.textContent('[data-testid=goal-page]'))!, EFFECT); await page.reload(); await page.waitForSelector('[data-testid=goal-result]:has-text("Stopped by you.")'); eq(await page.evaluate("location.hash"), `#goal/${id}`, "still here after a reload");
        says["/v1/start"] = () => Response.json({ error: "Loki refused: a run is live in this folder.", code: "cli_refused" }, { status: 409 }); await page.click('button:text-is("Continue")'); await page.waitForSelector('[data-testid=goal-page] [role=alert]:has-text("a run is live in this folder")'); await page.waitForSelector('button:text-is("Continue"):not([aria-disabled]):not([aria-busy])');
        delete says["/v1/start"]; opening = 400; await page.locator('[data-testid=goal-page]').getByLabel("Stop at this cost (USD)").fill("12"); await page.click('summary:text-is("Provider and models")'); await page.locator('[data-testid=goal-page]').getByLabel("Provider").selectOption("claude"); await page.locator('[data-testid=goal-page]').getByLabel("Build model").selectOption("sonnet"); await page.click('button:text-is("Continue")'); await page.waitForSelector('[data-testid=goal-result]:has-text("Working on part 3 of 8.")');
        eq(posts.at(-1), { path: "/v1/start", body: { target: G.working["goal"], repo: "web", provider: "claude", roles: { dev: "sonnet" }, budget: "12", program: true } }, "the same goal, with what was set"); ok(await page.evaluate("document.activeElement !== document.body"), "the focus is not lost"); eq(errors, [], "page errors");
        programs = [G.stopped]; await page.goto(`${url}#goal/${idOf(G.stopped)}`); await page.reload(); await page.waitForSelector('[data-testid=goal-result]:has-text("Stopped: 3 rounds in a row proved nothing new.")'); ok(await page.isVisible('button:text-is("Continue"):not([aria-disabled]):not([aria-busy])'), "one Loki gave up on can be continued");
        denied = true; await page.reload(); await page.waitForSelector('[data-testid=empty]:has-text("open the Hub there")');
      } finally { denied = false; opening = 0; await close(); }
    });
    await leg("G15 a goal held at its spending limit goes on only with a new limit or an explicit no limit, and the request carries it", async () => {
      programs = [G.capped]; posts.length = 0; const { page, close } = await open("phone", "light", `goal/${idOf(G.capped)}`, '[data-testid=goal-page] h1'), box = page.getByLabel("New limit, in USD"), go = page.locator('button:text-is("Continue")');
      try {
        has((await page.textContent('[data-testid=goal-page]'))!, "What was spent under the old limit counts toward the new one"); ok(await go.isDisabled(), "not without a word about the limit"); await box.fill("a lot"); await page.waitForSelector('text=Write the limit as an amount in dollars'); ok(await go.isDisabled(), "not an amount"); await box.fill("7.50"); await go.click(); await page.waitForSelector('[data-testid=goal-result]:has-text("Working on part 3 of 8.")');
        eq(posts.at(-1)!.body, { target: G.capped["goal"], repo: "pay", budget: "7.50", program: true }, "the new limit"); programs = [G.capped]; await page.reload(); await page.getByLabel("Go on with no limit").check(); await go.click(); await page.waitForSelector('[data-testid=goal-result]:has-text("Working on")'); eq(posts.at(-1)!.body, { target: G.capped["goal"], repo: "pay", program: true }, "no limit, because a person said so");
      } finally { await close(); }
    });
    await leg("G16 a goal started from the New work dialog shows as a row under Running once Loki has opened it, without a reload", async () => {
      programs = []; opening = 1500; const { page, close } = await open("desktop", "light", "running", 'button[aria-label="New work"]');
      try {
        await page.click('button[aria-label="New work"]'); await page.fill('dialog textarea', "Sell gift cards"); await page.locator("dialog").getByLabel("Work on it in parts (a long goal)").check(); await page.click('button:text-is("Start the goal")'); await page.click('dialog a:text-is("Follow it")');
        await page.waitForSelector('main a[href^="#goal/"]:has-text("Sell gift cards")'); if (shots) await page.screenshot({ path: join(shots, "desktop-light-starting.png") });
      } finally { opening = 0; await close(); }
    });
  }
} catch (e) { console.log(`FAIL G9 to G16 setup: ${String((e as Error).message).slice(0, 400)}`); }
finally { await browser?.close().catch(() => undefined); await server?.stop(true); rmSync(dir, { recursive: true, force: true }); }
process.exit(0);
