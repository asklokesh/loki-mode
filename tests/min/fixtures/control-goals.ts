// Driver for tests/min/control-ui.sh: the Hub's Goals page (#goals, #goal/<id>) and the long goal checkbox in New work. Prints "PASS <leg>" or
// "FAIL <leg>: <why>". New file: control-ui.ts owns the shell and the run views, control-programs-routes.ts the routes; no fixture owns this page.
// G1 to G8 draw GoalsView from fixed data. G9 to G13 run the whole built UI in a real browser against a stand-in server on a free loopback port: no model,
// no Hub process, no `loki`. The browser is the installed Chrome, else Playwright's own. With neither, they print SKIP here and FAIL in CI.
// Planted defects (run 2026-12-19, each restored after; the legs that went red):
//   P1 Goals.tsx lists a held part under Done: G1. P2 the rows keep the order they were read in: G2. P3 a dropped line counts as proven: G3. P4 a proof the
//   Hub found changed still reads as proof: G3. P5 a part without a run gets a chip: G4. P6 an unpriced goal costs $0.00: G5. P7 the line that says long goals
//   are new ignores the registry: G6. P8 a failed read says there is no goal: G7. P9 the parts done as a percent: G1, G8. P10 a goal somebody stopped still
//   asks for an answer: G2, G8. P11 NewWork.tsx does not send the checkbox: G9. P12 the text box has no label: G10. P13 the focus does not follow an opened
//   goal on a phone: G11. P14 an answer does not name its run: G12. P15 a stopped goal leaves the page: G13.
//   P16 the "stopped" answer of the route leaves what was read before it on screen: G13.
// Usage: bun control-goals.ts <repo root>   (LOKI_GOALS_SHOTS=<dir> also writes screenshots, desktop and 375 px, light and dark)
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const done = (id: string, title: string, o: O = {}): O => part(id, title, "done", { run_id: `e10-${id}`, receipt: `.loki/runs/e10-${id}/receipt.json`, label: "VERIFIED", run: run(`e10-${id}`, "VERIFIED"), ...o });
const line = (id: string, text: string, state: string, by: string | null = null, reason: string | null = null): O => ({ id, text, state, proven_by: by ? { part: by, receipt: `.loki/runs/e10-${by}/receipt.json` } : null, reason });
const promised = (lines: O[]): O => ({ proven: lines.filter((l) => l["state"] === "proven").length, total: lines.length, open: lines.filter((l) => l["state"] === "open").length, dropped: lines.filter((l) => l["state"] === "dropped").map(({ id, text, reason }) => ({ id, text, reason })), lines });
const PARTS = [done("p1", "Store each team's own settings"), done("p2", "Let an owner invite people by email"), part("p3", "Show who joined and when", "running", { run_id: "e10-p3", run: run("e10-p3", "RUNNING") }),
  part("p4", "Let an owner remove a person", "held", { run_id: "e10-p4", receipt: ".loki/runs/e10-p4/receipt.json", label: "PARTIAL", run: run("e10-p4", "PARTIAL") }), part("p5", "Write the help page", "not started", { note: "waits on p3, p4" }),
  part("p6", "Send a note when an invite is used", "not started"), part("p7", "Keep a record of every change", "lost", { run_id: "e10-p7", label: "VERIFIED", note: null }), part("p3", "An earlier try", "superseded", { run_id: "e10-p3a", label: "FAILED" })];
const LINES = [line("a1", "Each team sees only its own settings", "proven", "p1"), line("a2", "An owner can invite a person by email", "proven", "p2"), line("a3", "The team page shows who joined and when", "open"), line("a4", "An owner can remove a person", "open"), line("a5", "An invite can be used once", "proven", "p2"), line("a6", "Invites work over text message", "dropped", null, "this project has no text message service")];
const goal = (id: string, o: O = {}): O => ({ program_id: id.padEnd(16, "0"), change_id: `program-${id.padEnd(16, "0")}`, goal: "Let teams share one account. Owners invite people, see who joined, and can remove them.", repo: "web", record: `.loki/milestones/${id.padEnd(16, "0")}.json`, wave: 2, state: "running", waiting_for: null,
  counts: {}, parts: PARTS, acceptance: promised(LINES), questions: [], answers: 1, usd_so_far: 4.2, cost_measured: 3, cost_runs: 5, elapsed_s: 8040, opened_by: { host: "studio", pid: 4242, this_host: true, alive: true }, next: "Nothing to do. To steer it: loki answer --text \"<your direction>\" (the next round's planner reads it).", pull_request: null, ...o });
const ASK = { part: "p4", run_id: "e10-p4", question: "Should a removed person keep the files they made?", answer_with: 'loki answer e10-p4 --text "<your answer>"' };
const ASK2 = { part: "p5", run_id: "e10-p5", question: "Which languages should the help page have?", answer_with: 'loki answer e10-p5 --text "<your answer>"' };
const ALL_PROVEN = promised(LINES.slice(0, 5).map((l) => line(l["id"] as string, l["text"] as string, "proven", "p1"))), doneParts = [PARTS[0]!, PARTS[1]!];
const G = {
  working: goal("a1"), asking: goal("b2", { repo: "api", goal: "Move the billing code to the new provider", state: "running", questions: [ASK] }), askStopped: goal("b3", { state: "stopped", questions: [ASK, ASK2], opened_by: { host: "studio", pid: 1, this_host: true, alive: false } }),
  limit: goal("c3", { state: "waiting", waiting_for: { reason: "usage_limit", resets_at: at(-90) } }), login: goal("c4", { state: "waiting", waiting_for: { reason: "login", resets_at: null } }),
  stopped: goal("d4", { repo: "shop", goal: "Make checkout work without an account", state: "stopped", stop_reason: "3 rounds in a row closed no goal line that was open before the round", opened_by: { host: "studio", pid: 1, this_host: true, alive: false }, next: "Run loki start here: it continues the program." }),
  died: goal("d5", { state: "stopped", opened_by: { host: "studio", pid: 1, this_host: true, alive: false } }), unknown: goal("e5", { state: "unknown", opened_by: { host: "other-mac", pid: 9, this_host: false, alive: null } }),
  finished: goal("f6", { repo: "docs", goal: "Put the handbook online", state: "finished", parts: doneParts, acceptance: ALL_PROVEN, pull_request: { url: "https://github.com/acme/docs/pull/31", draft: true } }),
  short: goal("f7", { state: "finished", acceptance: promised(LINES) }), planning: goal("a9", { wave: 0, parts: [], acceptance: promised([]), usd_so_far: null, cost_measured: 0, cost_runs: 0, elapsed_s: null, answers: 0 }),
};
const answer = (programs: O[], skipped: O[] = []): O => ({ read_at: at(0), programs, skipped });
const read = (data: unknown, o: O = {}): O => ({ data, error: null, status: data ? 200 : 0, loading: false, at: NOW, ...o });
const draw = (p: O): string => renderToStaticMarkup(createElement(gp.GoalsView, { now: NOW, codeOnly: false, ...p }));
const words = (html: string): string => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const rowsOf = (html: string): { id: string; chip: string; text: string }[] => [...html.matchAll(/<a class="row"[\s\S]*?<\/a>/g)].map((m) => ({ id: /data-goal="([^" ]+)/.exec(m[0])![1]!.replace(/0+$/, ""), chip: /<span class="(chip[^"]*)"/.exec(m[0])![1]!, text: words(m[0]) }));
const one = (g: O, o: O = {}): string => { const h = draw({ list: read(answer([g])), id: g["program_id"], one: read(g), ...o }); return h.slice(h.indexOf('<section class="detail"')); };
/** A card or section of the detail, from its heading to the next card. */
const block = (html: string, title: string): string => { const i = html.indexOf(`<h3>${title}</h3>`); ok(i >= 0, `no section "${title}"`); const rest = html.slice(i), end = rest.search(/<(div|details) class="card/); return end > 0 ? rest.slice(0, end) : rest; };
const li = (html: string, text: string): string => { const m = [...html.matchAll(/<li class="ln">[\s\S]*?<\/li>/g)].find((x) => x[0].includes(text)); ok(m, `no row "${text}"`); return m![0]; };

await leg("G1 one row per goal: its first sentence, its repository, a chip in words and one plain sentence for every state", () => {
  const say = (k: keyof typeof G): string => gp.sentenceOf(G[k]);
  eq(say("working"), "Working on part 3 of 7.", "running"); eq(say("asking"), "Waiting for you: 1 question.", "a question"); eq(say("askStopped"), "Waiting for you: 2 questions.", "its process ended with questions open");
  eq(say("stopped"), "Stopped: 3 rounds in a row proved nothing new.", "stopped with a reason"); eq(say("died"), "Stopped: nothing is working on it now.", "stopped with none recorded");
  eq(say("finished"), "Finished: 5 of 5 lines proven.", "finished"); eq(say("short"), "Finished with 2 lines not proven and 1 dropped.", "finished short");
  ok(/^Waiting for your AI provider's usage limit to reset, /.test(say("limit")), say("limit")); eq(say("login"), "Waiting for you: sign in to your AI provider again.", "login"); ok(say("unknown").includes("another computer (other-mac)"), say("unknown"));
  eq(say("planning"), "Planning the first parts.", "no part yet"); eq(gp.sentenceOf(goal("x", { parts: doneParts })), "Planning the next parts. 2 of 2 are done.", "between rounds");
  eq(gp.sentenceOf(goal("x", { parts: [PARTS[0], { ...PARTS[2], id: "q" }, PARTS[2]] })), "Working on parts 2 and 3 of 3.", "two at once");
  eq(["stopped by you (loki control stop --all, 2026-12-19T10:00:00Z)", "stopped by you in the Loki Hub", "cancelled; run loki start to continue"].map((stop_reason) => gp.sentenceOf(goal("x", { state: "stopped", stop_reason }))), ["Stopped by you.", "Stopped by you.", "Stopped: cancelled."], "a reason without its command");
  const r = rowsOf(draw({ list: read(answer([G.working])) }))[0]!; eq(r.text, "Let teams share one account. Running web Working on part 3 of 7.", "the row"); eq(r.chip, "chip run", "its chip");
  eq([G.asking, G.finished, G.short, G.stopped].map((g) => [gp.chipOf(g).word, gp.chipOf(g).cls]), [["Needs you", "chip warn"], ["Finished", "chip ok"], ["Finished", "chip warn"], ["Stopped", "chip idle"]], "the chips");
  const p = block(one(G.working), "Parts"), groups = [...p.matchAll(/<h4[^>]*>([^<]+)<\/h4>/g)].map((m) => m[1]); eq(groups, ["Running", "Done", "Not started", "Held or lost"], "the parts in their groups");
  ok(words(p).startsWith("Parts 2 of 7 done"), words(p).slice(0, 80)); const held = p.slice(p.indexOf("Held or lost")); has(held, "Let an owner remove a person"); has(words(held), "Its result was not proven, so Loki plans it again."); hasNot(p.slice(p.indexOf(">Done<"), p.indexOf("Not started")), "Let an owner remove a person");
  has(words(p), "Waits for Show who joined and when, Let an owner remove a person."); hasNot(p, "An earlier try"); has(words(p), "1 earlier part was planned again and is not listed.");
});

await leg("G2 the goals that wait for a person come first, whatever order they were read in; a usage limit is not a person's wait", () => {
  const order = rowsOf(draw({ list: read(answer([G.finished, G.limit, G.working, G.stopped, G.askStopped, G.asking])) })).map((r) => r.id);
  eq(order, ["b3", "b2", "d4", "c3", "a1", "f6"], "the order"); eq([G.limit, G.login, G.finished, G.asking].map((g) => gp.waitsFor(g) !== null), [false, true, false, true], "who waits on a person");
  eq(gp.waitsFor(goal("x", { state: "stopped", stop_reason: "waiting for login: the provider login failed or expired" })), "sign in to your AI provider again", "a goal held for a sign-in"); eq(gp.waitsFor(goal("x", { state: "stopped", wanted: "stopped", questions: [ASK] })), null, "a goal somebody stopped takes an answer only once it is continued");
  const d = draw({ list: read(answer([G.working, G.asking])) }); has(d, "Move the billing code to the new provider</h2>"); ok(!/class="split open"/.test(d), "a phone shows the list first"); ok(!/aria-current="true"|<h2/.test(draw({ list: read(answer([G.working])), narrow: true })), "no row is marked while the goal is out of sight");
});

await leg("G3 a promised line is proven by a named part with a link to its run, or not proven yet, or dropped with the written reason; the count is of proven lines only", () => {
  const b = block(one(G.working), "What the goal promised"); ok(words(b).startsWith("What the goal promised 3 of 6 proven"), words(b).slice(0, 90));
  const a = li(b, "Each team sees only its own settings"); has(words(a), "Proven Proven by Store each team's own settings"); has(a, 'href="#run/0123456789abcdef/e10-p1"'); has(a, "st ok");
  const open = li(b, "The team page shows who joined"); has(words(open), "Not proven yet"); hasNot(open, "st ok"); const gone = li(b, "Invites work over text message"); has(words(gone), "Dropped Why: this project has no text message service"); hasNot(words(gone), "Proven");
  has(words(li(block(one(G.short), "What the goal promised"), "An owner can remove a person")), "Not proven"); hasNot(words(block(one(G.short), "What the goal promised")), "yet");
  // a status that only counts the lines: the counts and the dropped ones, and where the words are
  const { lines: _l, ...counted } = promised(LINES) as O & { lines: unknown }, c = words(block(one(goal("a1", { acceptance: counted })), "What the goal promised")); has(c, "3 of 6 proven"); has(c, "2 lines are not proven yet."); has(c, "Dropped Why: this project has no text message service");
  // the Hub checks the receipt itself: a proof that was changed after sealing is not shown as proof
  const broken = goal("a1", { parts: [done("p1", "Store each team's own settings", { run: run("e10-p1", "TAMPERED") }), ...PARTS.slice(1)] }), t = li(block(one(broken), "What the goal promised"), "Each team sees only its own settings"); has(words(t), "do not rely on it"); hasNot(t, "st ok"); has(li(block(one(broken), "Parts"), "Store each team"), 'class="chip bad"');
});

await leg("G4 a part without a run has no link and no chip; one with a run links to that run's page and carries its label", () => {
  const p = block(one(G.working), "Parts"); for (const t of ["Write the help page", "Send a note when an invite is used"]) { const r = li(p, t); hasNot(r, "<a "); hasNot(r, "chip"); }
  const held = li(p.slice(p.indexOf("Held or lost")), "Let an owner remove a person"), d = li(p, "Let an owner invite people"); has(d, 'href="#run/0123456789abcdef/e10-p2"'); has(d, '<span class="chip ok">VERIFIED</span>'); has(held, '<span class="chip warn">PARTIAL</span>'); has(li(block(one(goal("a1", { parts: PARTS.map((x) => ({ ...x, run: null })) })), "Parts"), "Let an owner invite people"), '<span class="chip ok">VERIFIED</span>'); // no Hub row: the receipt's own label
  const lost = li(p, "Keep a record of every change"); hasNot(lost, "<a "); hasNot(lost, "chip"); hasNot(li(p, "Show who joined and when"), "chip"); // the Hub has no row for that run; a running part has no result yet
});

await leg("G5 the cost says not measured, or how many parts are priced, and never a zero", () => {
  const cost = (o: O): string => { const h = one(goal("a1", o)); ok(!h.includes("$0.00"), "a zero price"); return words(/<dt>Cost so far<\/dt><dd>([\s\S]*?)<\/dd>/.exec(h)![1]!); };
  eq(cost({}), "$4.20 (3 of 5 parts priced)", "some priced"); eq(cost({ cost_measured: 5 }), "$4.20", "all priced"); eq(cost({ usd_so_far: null, cost_measured: 0 }), "not measured", "none priced"); eq(cost({ usd_so_far: null, cost_measured: 0, cost_runs: 0 }), "no part has run yet", "none run");
  const h = one(G.working), outside = words(h.replace(/<details[\s\S]*?<\/details>/g, "")); for (const w of ["$", "4242", ".loki", "loki answer", "e10-"]) hasNot(outside, w); has(words(h), "2h 14m since the first part started"); has(words(h), "this computer (studio), process 4242, working now"); ok(!/<details[^>]* open/.test(h), "Details are closed");
});

await leg("G6 the page says long goals are new exactly while the registry's evidence for them is code only", () => {
  const f = REGISTRY.find((c: { name: string }) => c.name === "start").flags.find((x: { name: string }) => x.name === "--program"); eq(gp.unprovenYet(), evidenceOf(f).cls === "code-only", "the registry's word");
  const was = f.evidence; try { f.evidence = { cls: "code-only", basis: "x" }; eq(gp.unprovenYet(), true, "code only"); f.evidence = { cls: "real-run", basis: "x" }; eq(gp.unprovenYet(), false, "a real run"); } finally { f.evidence = was; }
  const NEW = "Long goals are new: no run on a real project has been recorded yet. Every part still carries its own proof."; for (const l of [answer([G.working]), answer([])]) { has(words(draw({ list: read(l), codeOnly: true })), NEW); hasNot(words(draw({ list: read(l), codeOnly: false })), "Long goals are new"); }
  has(words(one(G.working, { codeOnly: true, narrow: true })), NEW); // a phone shows the goal alone
});

await leg("G7 loading, nothing yet, an error and the wrong machine each have their own sentence and a next step; a folder that could not be read is named", () => {
  const t = (o: O): string => words(draw(o)); has(t({ list: read(null, { loading: true }) }), "Reading the goals in this machine's folders");
  has(t({ list: read(answer([])) }), 'No long goal on this machine. Start one from New work: tick "Work on this as a long goal, in parts".');
  const bad = t({ list: read(null, { error: "The Hub did not answer.", status: 0 }) }); has(bad, "The Hub did not answer. Try again"); hasNot(bad, "No long goal");
  const not = "Goals are read from the folders on the machine that serves the Hub, so open the Hub there."; has(t({ list: read(null, { error: "loopback only", status: 403 }) }), not); hasNot(t({ list: read(null, { error: "loopback only", status: 403 }) }), "loopback"); has(t({ list: read(null, { error: "loopback only", status: 403 }), id: "a1", one: read(null, { error: "loopback only", status: 403 }) }), not);
  const skip = [{ repo: "old", why: "`loki status` did not answer within 25 seconds." }]; for (const l of [answer([G.working], skip), answer([], skip)]) has(t({ list: read(l) }), "Could not read old.");
  const kept = t({ list: read(answer([G.working]), { error: "The Hub did not answer.", status: 0 }) }); has(kept, "Working on part 3 of 7."); has(kept, "The Hub did not answer.");
  has(t({ list: read(answer([G.working])), id: "zz", one: read(null, { status: 404, error: "x" }) }), "This goal is not shown on this machine now."); has(t({ list: read(null, { loading: true }), id: "zz", one: null }), "Reading the goal");
  has(t({ list: read(answer([G.working])) }), "Each repository shows the goal it is working on, or the last one it finished.");
});

await leg("G8 no percent, no sample text, no score and no estimate; a question is above everything else, and a finished goal has nothing to press", () => {
  for (const g of Object.values(G)) { const t = words(draw({ list: read(answer(Object.values(G))), id: g["program_id"], one: read(g), codeOnly: true })); const m = /.{0,20}(%|\bsample|\bdemo\b|lorem|\bscore|\blevel|estimate|remaining|time left).{0,20}/i.exec(t); ok(!m, `a word that does not belong: ${m?.[0]}`); ok(!/<progress|role="progressbar"/.test(draw({ list: read(answer([g])) })), "a progress bar"); }
  const a = one(G.asking), order = ["Waiting on you", "What the goal promised", "Parts", "Details", "Step in"].map((x) => a.indexOf(`>${x}<`)); ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1]!)), `the order ${order.join()}`); has(words(a), "About the part: Let an owner remove a person"); has(a, ASK.question);
  const two = words(one(G.askStopped)); has(two, "Also waiting Which languages should the help page have? Answer this one"); has(two, "Answer below, then continue the goal."); has(two, "Continue this goal");
  const lone = one(goal("b4", { questions: [ASK2] })); has(words(lone), ASK2.question); has(lone, "Your answer<textarea"); const off = one(goal("b4", { state: "stopped", wanted: "stopped", questions: [ASK] })); hasNot(off, "Waiting on you"); has(words(off), "It left 1 question open: continue it first, then answer here.");
  hasNot(one(G.working), "Waiting on you"); const f = one(G.finished); hasNot(f, "<textarea"); hasNot(f, "Step in"); has(f, "https://github.com/acme/docs/pull/31"); hasNot(one(G.working), "On GitHub"); hasNot(one(G.unknown), "<textarea");
  const long = goal("a1", { goal: `Share an account. ${"More words about it. ".repeat(60)}` }); has(words(one(long)), "The whole goal Share an account. More words"); has(one(G.working), "Let teams share one account.</h2>"); has(words(one(G.working)), "Let teams share one account. Owners invite people, see who joined, and can remove them."); eq(words(one(G.working)).split("Let teams share one account.").length, 2, "its first sentence is not said twice");
  const both = draw({ list: read(answer([G.working, { ...G.working, repo: "copy" }])), id: G.working["program_id"], repo: "copy" }); eq([...both.matchAll(/<a class="row" href="([^"]+)"( aria-current="true")?/g)].map((m) => [m[1]!.split("?")[1], !!m[2]]), [["repo=web", false], ["repo=copy", true]], "one goal in two folders: each row has its own address");
  const evil = one(goal("a1", { goal: "<img src=x onerror=alert(1)>", pull_request: { url: "javascript:alert(1)", draft: null } })); ok(!/<img|href="javascript/.test(evil), "markup from a record was drawn");
  const src = readFileSync(join(UI, "src/components/Goals.tsx"), "utf8") + readFileSync(import.meta.path, "utf8"); ok(!/[\u2013\u2014]|\p{Extended_Pictographic}/u.test(src), "a dash or picture character in the source");
});

// ---- the whole UI in a real browser ----
const { chromium } = await import(join(CP, "node_modules/playwright-core/index.mjs"));
const launch = async () => { for (const o of [{ channel: "chrome" }, {}]) { try { return await chromium.launch({ ...o, timeout: 20_000 }); } catch { /* try the next one */ } } return null; };
const dir = mkdtempSync(join(tmpdir(), "loki-control-goals-")), shots = process.env["LOKI_GOALS_SHOTS"];
let browser: Awaited<ReturnType<typeof launch>> = null, server: ReturnType<typeof Bun.serve> | null = null;
try {
  browser = await launch();
  if (!browser) console.log(process.env["CI"] ? "FAIL G9 to G13: no Chrome on this machine, and this is CI" : "SKIP G9 to G13: no Chrome on this machine");
  else {
    const built = await Bun.build({ entrypoints: [join(UI, "src/main.tsx")], outdir: dir, target: "browser", define: { "process.env.NODE_ENV": '"production"' } });
    ok(built.success, `the UI did not build: ${built.logs.join(" ").slice(0, 300)}`);
    writeFileSync(join(dir, "index.html"), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Loki Hub</title><link rel="icon" href="data:,"><link rel="stylesheet" href="main.css"></head><body><div id="root"></div><script type="module" src="main.js"></script></body></html>');
    let programs: O[] = [], denied = false, halted = "";
    const posts: { path: string; body: O }[] = [], says: Record<string, () => Response> = {};
    const CARD = { summary: ASK.question, choices: ["Yes, keep them", "No, delete them"], details: `${ASK.question} The goal does not say.`, source: "model", decidable: true };
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: async (req) => {
      const u = new URL(req.url), p = u.pathname, json = (b: unknown, status = 200): Response => Response.json(b, { status });
      if (req.method === "POST") {
        posts.push({ path: p, body: (await req.json().catch(() => ({}))) as O }); if (says[p]) return says[p]!();
        if (p.endsWith("/answer")) programs = programs.map((g) => (p.includes(g["program_id"] as string) ? { ...g, questions: [] } : g));
        if (p.endsWith("/answer") || p.endsWith("/steer")) return json({ ok: true, applies: "Read before the next round of parts." });
        if (p.endsWith("/stop")) { halted = p.split("/")[3]!; programs = programs.filter((g) => !p.includes(g["program_id"] as string)); return json({ ok: true, effect: "x" }); }
        if (p === "/v1/start") { programs = [goal("a1"), ...programs.filter((g) => g["program_id"] !== G.working["program_id"])]; return json({ ok: true, state: "running", run_id: "e10-p3", source_id: "0123456789abcdef", pid: 1, command: "start" }); }
        return json({ ok: true, path: "x", resume: "" });
      }
      if (denied && p.startsWith("/v1/programs")) return json({ error: "loopback only" }, 403);
      if (p === "/v1/programs") return json({ ...answer(programs.map((g) => ({ ...g, parts: (g["parts"] as O[]).map(({ run: _r, ...x }) => x) }))), read_at: new Date().toISOString() });
      if (p.startsWith("/v1/programs/")) { const g = programs.find((x) => x["program_id"] === p.split("/")[3]); return g ? json(g) : p.endsWith(halted || "-") ? json({ error: "This goal is stopped (stopped by you in the Loki Hub). Start it again from New work with the same words, as a long goal, and it goes on from where it was.", code: "goal_stopped" }, 409) : json({ error: "no goal with this id on this machine", code: "program_not_found" }, 404); }
      if (p === "/v1/runs/0123456789abcdef/e10-p4") return json({ question: CARD });
      if (p === "/v1/repos") return json({ repos: ["web", "api"], default_repo: "web" });
      if (p === "/v1/work") return json({ work: [], caps: { act: true, queue: false, repo_local: null } });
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

    await leg("G9 the New work checkbox sends program: true, and the dialog then leads to the Goals page; without it nothing about a goal is sent", async () => {
      const { page, close } = await open("desktop", "light", "goals", ".nothing");
      try {
        await page.click('button[aria-label="New work"]'); await page.fill("#nw-target", "Let teams share one account"); await page.waitForSelector('dialog select:has-text("web")');
        await page.getByLabel("Work on this as a long goal, in parts").check(); if (shots) await page.screenshot({ path: join(shots, "desktop-light-new-work.png") });
        await page.evaluate(axeSrc); eq(await page.evaluate("axe.run(document.querySelector('dialog')).then((r) => r.violations.map((v) => v.id + ': ' + v.nodes[0].html.slice(0, 120)))"), [], "axe on the dialog");
        await page.click('button:text-is("Start the goal")'); await page.waitForSelector('dialog a:text-is("Follow it on the Goals page")');
        eq(posts.at(-1), { path: "/v1/start", body: { target: "Let teams share one account", repo: "web", program: true } }, "what was sent");
        await page.getByLabel("Work on this as a long goal, in parts").check(); await page.fill("#nw-target", "https://github.com/acme/web/issues/12"); await page.waitForSelector('dialog [role="alert"]:has-text("not as an issue link")'); ok(await page.isDisabled('button:text-is("Start the goal")'), "an issue is not a long goal"); await page.getByLabel("Work on this as a long goal, in parts").uncheck();
        await page.fill("#nw-target", "Fix the footer"); await page.click('button:text-is("Start now")'); await page.waitForFunction("!document.querySelector('#nw-target').value"); eq(posts.at(-1)!.body, { target: "Fix the footer", repo: "web" }, "an ordinary start");
        await page.setViewportSize(SIZES.phone); if (shots) await page.screenshot({ path: join(shots, "phone-light-new-work.png") });
      } finally { await close(); programs = []; }
    });
    await leg("G10 axe-core finds nothing on the list and on a goal, at desktop width and at 375 px, light and dark, Details closed and open; nothing scrolls sideways", async () => {
      const bad: string[] = [];
      for (const size of ["desktop", "phone"] as const) for (const scheme of ["light", "dark"] as const) for (const [name, hash, ps] of [["list", "goals", ALL], ["working", `goal/${idOf(G.working)}`, ALL], ["asking", `goal/${idOf(G.asking)}`, ALL], ["finished", `goal/${idOf(G.finished)}`, ALL], ["stopped", `goal/${idOf(G.stopped)}`, ALL], ["none", "goals", []]] as const) {
        programs = [...ps];
        const { page, errors, close } = await open(size, scheme, hash, name === "none" ? ".nothing" : name === "list" ? ".list a.row" : name === "asking" ? ".detail .qchoices" : ".detail h2"), where = `${size} ${scheme} ${name}`;
        try {
          if (shots) { await page.screenshot({ path: join(shots, `${size}-${scheme}-${name}.png`) }); if (name !== "none" && !(name === "list" && size === "phone")) { const h = (await page.evaluate("document.querySelector('.detail').scrollHeight")) as number; await page.setViewportSize({ width: SIZES[size].width, height: Math.min(4000, h + 130) }); await page.screenshot({ path: join(shots, `${size}-${scheme}-${name}-whole.png`) }); await page.setViewportSize(SIZES[size]); } }
          await page.evaluate("document.querySelectorAll('details').forEach((d) => { d.open = true; })"); await page.evaluate(axeSrc);
          const found = (await page.evaluate("axe.run(document.querySelector('.main')).then((r) => r.violations.map((v) => v.id + ': ' + v.nodes.slice(0, 3).map((n) => n.html.slice(0, 90) + ' ' + (n.any[0] ? n.any[0].message : '')).join(' | ')))")) as string[];
          bad.push(...found.map((f) => `${where}: ${f}`));
          const wide = await page.evaluate("[document.documentElement, ...document.querySelectorAll('.list, .detail, .page')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className + ' ' + e.scrollWidth + '>' + e.clientWidth).join()");
          if (wide) bad.push(`${where}: sideways scroll ${wide}`); bad.push(...errors.map((e) => `${where}: page error ${e}`));
        } finally { await close(); }
      }
      if (shots) for (const b of bad) console.error(b);
      ok(bad.length === 0, `${bad.length} findings, the first: ${bad[0]}`);
    });
    await leg("G11 from the keyboard: j and the arrows step the goals, Escape goes back; on a phone the goal covers the list, and the focus goes in and returns to the same row", async () => {
      programs = [...ALL]; const hash = (p: { evaluate: (f: string) => Promise<unknown> }): Promise<unknown> => p.evaluate("location.hash");
      const { page, close } = await open("desktop", "light", "goals", '.list a.row[aria-current="true"]');
      try {
        await page.keyboard.press("j"); eq(await hash(page), `#goal/${idOf(G.stopped)}`, "j opens the second row, the first is already shown"); await page.waitForSelector(`.list a.row[aria-current="true"][data-goal^="${idOf(G.stopped)}"]`); await page.keyboard.press("ArrowUp"); eq(await hash(page), `#goal/${idOf(G.asking)}`, "the arrow goes back up");
        await page.waitForSelector('.detail h2:has-text("Move the billing")'); await page.keyboard.press("Escape"); eq(await hash(page), "#goals", "Escape");
      } finally { await close(); }
      const ph = await open("phone", "light", "goals", ".list a.row");
      try {
        eq(await ph.page.evaluate("document.querySelectorAll('.list a.row[aria-current]').length"), 0, "nothing is open, so no row is marked");
        await ph.page.focus(`.list a.row[data-goal="${idOf(G.working)} web"]`); await ph.page.keyboard.press("Enter"); await ph.page.waitForSelector(".detail h2"); await ph.page.waitForFunction("document.activeElement.tagName === 'H2'");
        eq(await ph.page.evaluate("getComputedStyle(document.querySelector('.list')).display"), "none", "the goal covers the list"); await ph.page.keyboard.press("Escape"); await ph.page.waitForFunction(`document.activeElement.dataset.goal === "${idOf(G.working)} web"`);
      } finally { await ph.close(); }
    });
    await leg("G12 a question is answered on the page with the run's own offered answers, and a direction is sent; a refusal shows its sentence and keeps the text", async () => {
      programs = [...ALL]; posts.length = 0; const id = idOf(G.asking), { page, close } = await open("desktop", "light", `goal/${id}`, ".detail .qchoices");
      try {
        await page.click('button:text-is("Write your own answer")'); await page.getByLabel("Your answer").fill("x"); await page.click('.qchoices button:text-is("Yes, keep them")'); await page.waitForSelector('.detail [role="status"]:has-text("Answer sent. Read before the next round of parts.")');
        eq(posts, [{ path: `/v1/programs/${id}/answer`, body: { run_id: "e10-p4", text: "Yes, keep them", repo: "api" } }], "the goal's own answer route"); await page.waitForSelector('.detail .qsum:has-text("Working on part 3 of 7.")'); ok(await page.isVisible('.detail [role="status"]:has-text("Answer sent.")'), "what became of the answer stays after the question is gone");
        const box = page.getByLabel("Tell it something"), steer = `/v1/programs/${id}/steer`, refusal = "Another run is working in this folder, and it would read this too. Send it when that run ends."; says[steer] = () => Response.json({ error: refusal }, { status: 409 });
        ok(await page.isDisabled('.detail button:text-is("Send")'), "nothing to send yet"); await box.fill("Keep the old invoices readable"); await page.click('.detail button:text-is("Send")'); await page.waitForSelector(`.detail [role="alert"]:has-text("${refusal}")`); eq(await box.inputValue(), "Keep the old invoices readable", "the text is kept");
        delete says[steer]; await page.click('.detail button:text-is("Send")'); await page.waitForSelector('.detail [role="status"]:text-is("Sent. Read before the next round of parts.")'); eq(posts.at(-1), { path: steer, body: { text: "Keep the old invoices readable", repo: "api" } }, "the direction"); eq(await box.inputValue(), "", "the box is empty again");
      } finally { await close(); }
    });
    await leg("G13 Stop asks once and can be taken back; a stopped goal stays on the page though the machine no longer lists it, and Continue starts the same goal again", async () => {
      programs = [G.working]; posts.length = 0; const id = idOf(G.working), { page, errors, close } = await open("desktop", "light", `goal/${id}`, ".detail h2");
      try {
        await page.click('.detail button:text-is("Stop")'); await page.waitForSelector("text=A part that is running finishes its own work first."); eq(await page.evaluate("document.activeElement.textContent"), "Stop the goal", "the focus is on the question"); if (shots) await page.screenshot({ path: join(shots, "desktop-light-stop.png") });
        await page.keyboard.press("Escape"); await page.waitForFunction("document.activeElement.textContent === 'Stop'"); eq([posts.length, await page.evaluate("location.hash")], [0, `#goal/${id}`], "taken back: nothing sent, still here");
        await page.keyboard.press("Enter"); await page.click('button:text-is("Stop the goal")'); await page.waitForSelector('.detail .qsum:has-text("Stopped by you.")'); eq(posts, [{ path: `/v1/programs/${id}/stop`, body: { repo: "web" } }], "one stop");
        await page.click('button:text-is("Refresh")'); await page.waitForSelector('button:text-is("Refresh"):enabled'); eq(await page.evaluate("[...document.querySelectorAll('.list a.row')].map((a) => a.dataset.goal)"), [`${id} web`], "still in the list"); ok(await page.isVisible('.detail .qsum:has-text("Stopped by you.")'), "still stopped after the machine was asked again");
        says["/v1/start"] = () => Response.json({ error: "Loki refused: a run is live in this folder.", code: "cli_refused" }, { status: 409 }); await page.click('button:text-is("Continue")'); await page.waitForSelector('.detail .msg.bad:has-text("a run is live in this folder")'); await page.waitForSelector('.detail .qsum:has-text("Stopped")');
        delete says["/v1/start"]; await page.click('button:text-is("Continue")'); await page.waitForSelector('.detail .qsum:has-text("Working on part 3 of 7.")'); eq(posts.at(-1), { path: "/v1/start", body: { target: G.working["goal"], repo: "web", program: true } }, "the same goal, as a program"); eq(errors, [], "page errors");
        programs = []; await page.reload(); await page.waitForSelector('.detail .nothing:has-text("Start it again from New work with the same words")'); // a later visit: the machine's own sentence
        denied = true; await page.reload(); await page.waitForSelector('.nothing:has-text("open the Hub there")');
      } finally { denied = false; await close(); }
    });
  }
} catch (e) { console.log(`FAIL G9 to G13 setup: ${String((e as Error).message).slice(0, 400)}`); }
finally { await browser?.close().catch(() => undefined); await server?.stop(true); rmSync(dir, { recursive: true, force: true }); }
process.exit(0);
