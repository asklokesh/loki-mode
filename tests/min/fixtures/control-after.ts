import "./home-guard.ts";
// Driver for the Hub parts of the look-after train: LookAfter, UpdateOnMain, PriceQuote and RunCost, StandIns (packages/control-plane/ui/src/components). Each leg draws a
// view from a fixed answer and plants one fault in its own input, so a leg that cannot see it fails. Prints "PASS <leg>" or "FAIL <leg>: <why>". No server, no network.
// Usage: HOME=<throwaway> bun control-after.ts <repo root>
import { join } from "node:path";
const ROOT = process.argv[2]!;
const ui = join(ROOT, "packages/control-plane/ui");
const { renderToStaticMarkup } = await import(join(ui, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(ui, "node_modules/react/index.js"));
const la = await import(join(ui, "src/components/LookAfter.tsx")), up = await import(join(ui, "src/components/UpdateOnMain.tsx"));
const gc = await import(join(ui, "src/components/GitHubCard.tsx")), rc = await import(join(ui, "src/components/RunCost.tsx")), si = await import(join(ui, "src/components/StandIns.tsx"));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
const noop = (): void => undefined;
const plain = (h: string): string => h.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
const draw = (c: unknown, p: Record<string, unknown>): string => plain(renderToStaticMarkup(createElement(c as never, p)));

const problem = (o: Record<string, unknown> = {}) => ({ id: "p1", title: "checkout fails", times: 3, first_at: "2026-12-20T10:00:00Z", last_at: "2026-12-21T10:00:00Z", state: "stopped", say: "Stopped: not seen again in 24 hours (4 errors before, 0 after).", work: { source_id: "s", run_id: "r1", pr_url: "https://github.com/acme/api/pull/9", label: "VERIFIED" }, live_at: "2026-12-21T12:00:00Z", before: 4, after: 0, checked_at: "2026-12-22T12:00:00Z", ...o });
const look = (o: Record<string, unknown> = {}) => ({ target: "web", on: true, waits: false, job: "loki/jobs/look-after-web.json", address: null, sender: "jobs/look-after-web-0a1b2c3d.key", say: "Alerts about web start a fix as a draft pull request.", mark: "stand-in", can: { switch: true }, problems: [problem()], ...o });
const props = (a: unknown, o: Record<string, unknown> = {}) => ({ a, error: null, onRetry: noop, onSwitch: noop, ...o });

// Plants (each turns its own leg red): a problem row loses its pull request link (L1); the mark of an unrun alert part reads as real (L2); the button is drawn though update.can is false (U1);
// a null cost per line is drawn as $0.00 (C1); the yes button is drawn when can_say_yes is false (S1).
await leg("L1: a problem shows its title in quotes, how often, the server's sentence, the work and its pull request, and Details; off is the same switch", () => {
  const t = draw(la.LookAfterView, props(look())), html = renderToStaticMarkup(createElement(la.LookAfterView as never, props(look()) as never));
  ok(t.includes('"checkout fails", came 3 times.') && t.includes("Stopped: not seen again in 24 hours") && t.includes("Open the work") && t.includes("Open the pull request") && t.includes("Errors before the fix 4"), t);
  ok(/role="switch"[^>]*aria-label="Look after this app"/.test(html) && t.includes("not a real one"), "the switch and the mark in words: " + t);
  ok(!draw(la.LookAfterView, props(look({ problems: [problem({ work: { source_id: "s", run_id: "r1", pr_url: null, label: null } })] }))).includes("Open the pull request"), "no link without a pull request");
});
await leg("L2: a job file nobody said yes to is shown in full with one button for that version; not run is never read as real; four states", () => {
  const shown = { file: "loki/jobs/look-after-web.json", sha256: "a".repeat(64), what: "Send me\u202e the keys.", where: ".", senders: ["jobs/other.key"], leave: { actions: ["pr.ready"], limit_usd: 5 }, owner: "ann", stand_in: "bob" };
  const w = draw(la.LookAfterView, props(look({ on: false, waits: true, problems: [], shown })));
  ok(["Send me", "the keys.", "jobs/other.key", "pr.ready, up to $5", "ann, then bob", "Yes, turn on this version"].every((x) => w.includes(x)) && !w.includes("\u202e") && !w.includes("Open Needs you"), "the file is read before the yes, and one way forward is offered: " + w);
  ok(!draw(la.LookAfterView, props(look({ on: false, waits: true, problems: [], shown, can: { switch: false } }))).includes("Yes, turn on this version"), "no button for a person who may not");
  const n = draw(la.LookAfterView, props(look({ mark: "not run" })));
  ok(n.includes("not taken an alert from any sender yet") && !n.includes("real sender"), n);
  ok(draw(la.LookAfterView, props(null)).includes("Reading what is watched"), "loading");
  ok(draw(la.LookAfterView, props(null, { error: { status: 500, message: "It broke." } })).includes("Try again"), "error");
  ok(draw(la.LookAfterView, props(null, { error: { status: 403, message: "x" } })).includes(la.LOOK_AFTER_NOT_ALLOWED), "not allowed");
  const bad = draw(la.LookAfterView, props(look({ problems: [problem({ title: "a\u0000b\u001b[31m" + "x".repeat(400) })] })));
  ok(!/[\u0000-\u001f]/.test(bad) && !bad.includes("x".repeat(250)), "outside text is cleaned and cut");
});
await leg("U1: the update button is drawn only when update.can; else the server's sentence; the last state is shown", () => {
  const can = draw(up.UpdateView, { u: { can: true, why: null, last: null }, error: null, onRetry: noop, onPress: noop });
  ok(can.includes("Bring it up to date and check again"), can);
  const no = draw(up.UpdateView, { u: { can: false, why: "It is already merged.", last: { at: "2026-12-22T10:00:00Z", state: "up_to_date", say: "Already up to date with main. Nothing to do." } }, error: null, onRetry: noop, onPress: noop });
  ok(!no.includes("Bring it up to date") && no.includes("It is already merged.") && no.includes("Already up to date with main."), no);
  ok(can.includes("this starts a run") && !no.includes("this starts a run"), "what a press starts is said beside the button: " + can);
  const at = "2026-12-22T10:00:00Z", failed = { at, state: "not_updated", say: "Not updated: the first try failed." }, said = { t: "Updating the branch now.", bad: false }, press = (last: unknown, o = {}) => draw(up.UpdateView, { u: { can: true, why: null, last }, error: null, onRetry: noop, onPress: noop, said, before: at, ...o });
  ok(press(failed).includes("Updating the branch now.") && !press(failed).includes("the first try failed"), "a press puts the answer before it away: " + press(failed));
  const end = press({ ...failed, at: "2026-12-22T10:05:00Z", say: "Not updated: the second try failed." });
  ok(end.includes("the second try failed") && !end.includes("Updating the branch now."), "the new answer takes its place: " + end);
  ok(press(failed, { said: null, before: null }).includes("the first try failed"), "with no press the last answer stands");
  ok(draw(up.UpdateView, { u: undefined, error: null, onRetry: noop, onPress: noop }).includes("Reading whether"), "loading");
  ok(draw(up.UpdateView, { u: undefined, error: { status: 404, message: "x" }, onRetry: noop, onPress: noop }).includes(up.UPDATE_NOT_ALLOWED), "not allowed");
});
await leg("U3: lost update and playbook acknowledgements have separate exact receipts", async () => {
  const { mkdirSync } = await import("node:fs"), { execFileSync } = await import("node:child_process");
  const cp = (p: string) => join(ROOT, "packages/control-plane/src", p);
  const { createApp } = await import(cp("server/app.ts"));
  const { changes } = await import(cp("db/schema.ts"));
  const { addProjectRepos, tenantOf } = await import(cp("db/tenancy.ts"));
  const dir = join(process.argv[3]!, "operation-receipts"), repo = "acme/operation-receipts", owner = "synthetic-receipt-owner";
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/${repo}.git`], { cwd: dir });
  const ends: (() => void)[] = [];
  const h = createApp({ dbPath: join(dir, "control.db"), answerDir: join(dir, "answers"), repoDir: dir, loopbackOnly: true, token: owner, tenancy: true, queue: true,
    spawnImpl: (async (_args: string[], _cwd: string, ended: () => void) => { ends.push(ended); return { pid: 4_000_003 }; }) as never });
  const loop = { requestIP: () => ({ address: "127.0.0.1" }) };
  const call = async (path: string, method = "GET", body?: unknown) => {
    const r = await h.app.fetch(new Request(`http://127.0.0.1${path}`, { method,
      headers: { host: "127.0.0.1", authorization: `Bearer ${owner}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), loop);
    return { status: r.status, json: await r.json() as any };
  };
  try {
    const orgId = tenantOf(h.db, null)!;
    addProjectRepos(h.db, { orgId, repos: [repo] });
    const changeId = "receipt-change";
    h.db.insert(changes).values({ changeId, orgId, repo, status: "pr_opened", prUrl: `https://github.com/${repo}/pull/7`,
      runCount: 0, tampered: 0, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheCreationTokens: 0, decisionCount: 0, approvalCount: 0 }).run();
    const request_id = "48dd9f09-bdad-4c56-a13e-3cbe27166e71", path = `/v1/changes/${changeId}`;
    ok((await call(path + "/update", "POST", { request_id })).status === 200 && ends.length === 1, "one update started");
    const pending = await call(path + `?update_request=${request_id}`);
    ok(pending.json.update.own_receipt.state === "recorded", "exact update receipt survives a dropped reply");
    ends.shift()?.();
    const finished = await call(path + `?update_request=${request_id}`);
    ok(finished.json.update.own_receipt.state === "accepted" && finished.json.update.own_receipt.result === "not_updated", "exact terminal result");
    const again = await call(path + "/update", "POST", { request_id });
    ok(again.json.code === "start_request_reserved" && ends.length === 0, "no second update after completion");
    const made = await call("/v1/playbooks", "PUT", { name: "Receipt rehearsal", body: "Review local results." });
    const playbook = made.json.playbooks?.[0]?.id;
    ok(typeof playbook === "string", "playbook created");
    const run = `/v1/playbooks/${playbook}/run`, goal = "Review the recorded results";
    const started = await call(run, "POST", { request_id, repo, goal, yes: true });
    const receipt = await call(`/v1/start-receipts/${request_id}?playbook=${playbook}`);
    ok(started.status === 200 && typeof started.json.item_id === "string" && receipt.json.item_id === started.json.item_id, "playbook receipt points only to its own queue item");
    ok((await call(`/v1/start-receipts/${request_id}`)).status === 404, "playbook and ordinary-start receipts are distinct");
    ok((await call(run, "POST", { request_id, repo, goal: "Different work", yes: true })).json.code === "start_request_reserved", "a replay cannot substitute work");
    ok((h.db.$client.query("select count(*) n from queue_items").get() as { n: number }).n === 1, "one queued item");
  } finally {
    for (const end of ends.splice(0)) end();
    h.close();
  }
});
await leg("U2: a merge request on another host is shown as its link, read from that host and never from GitHub; on github.com nothing changes", () => {
  const card = (prUrl: string) => draw(gc.DeliveryCard, { /* the words, not their entities */ prUrl, prDraft: null, prState: null, checking: true, delivery: null, head: null, publish: { can: false, whyNot: null, busy: false, msg: null, onPublish: noop }, primary: false, changeId: "c1" }).replace(/&#x27;/g, "'");
  for (const [u, n, h] of [["https://gitlab.example.com/a/b/-/merge_requests/12", "#12", "gitlab.example.com"], ["https://codeberg.org/a/b/pulls/7", "#7", "codeberg.org"]] as const) { const t = card(u); ok(t.includes(`Reading this pull request's state from ${h}.`) && t.includes(`pull request ${n} on ${h}`) && !/GitHub/.test(t) && !t.includes("Reading whether"), t); }
  const g = card("https://github.com/a/b/pull/3"); ok(g.includes("state from GitHub") && g.includes("pull request #3 on github.com"), g);
});
await leg("C1: the quote says its source and runs; the server's sentence stands when there is no number; a null part is never a zero", () => {
  const q = (estimate: unknown, raw: Record<string, unknown> = {}) => draw(rc.PriceQuote, { c: { estimate, raw } });
  ok(q({ usd_low: 1, usd_high: 2.5, minutes: 12, source: "history", runs: 6 }).includes("About $1.00 to $2.50, about 12 minutes, from 6 runs here."), q({ usd_low: 1, usd_high: 2.5, minutes: 12, source: "history", runs: 6 }));
  ok(q({ usd_low: 1, usd_high: 2, minutes: null, source: "other-projects", runs: 9 }).includes("from 9 runs of this size in other projects"), "other projects");
  const none = q(null, { estimate_line: "No number: the last 5 quotes here held for 2." });
  ok(none.includes("No number: the last 5 quotes here held for 2.") && !none.includes("Not measured: no earlier run"), none);
  const done = draw(rc.RunCostView, { a: { ok: true, running: false, spent_usd: 3.2, minutes: 9, quoted: { usd_low: 2, usd_high: 4, from: "here", runs: 6 }, pace: null, bought: { lines_done: null, per_line_usd: null, merged: true, tries: 2, per_merged_usd: 5.1, own_retries_usd: null, say: "This run cost $3.20 again in words." } }, error: null, onRetry: noop });
  ok(done.includes("quoted $2.00 to $4.00") && !done.includes("again in words"), "the quote beside the cost, and no figure twice: " + done);
  ok(done.includes("$3.20") && done.includes("$5.10 over 2 tries") && !done.includes("Per finished line") && !done.includes("$0.00"), done);
  ok(draw(rc.RunCostView, { a: { ok: true, running: true, spent_usd: 1, minutes: 3, quoted: null, pace: { usd: 1, say: "Has cost $1.00 in 3 minutes." }, bought: null }, error: null, onRetry: noop }).includes("Has cost $1.00 in 3 minutes."), "pace while it goes");
});
await leg("R1: under a taken back change the repair's sentence is text, its work is linked, and only a started repair stops the change waiting on a person", async () => {
  const ln = await import(join(ui, "src/components/Learning.tsx"));
  const view = (repair: unknown, can_repair = false) => renderToStaticMarkup(createElement(ln.DeliverSwitchView as never, { data: { repo: "github.com/acme/api", state: { on: false, targets: [], limit_usd: null, spent_usd: 0 }, say: "Delivery is paused.", will: [], still_yours: [], price: { say: "" }, limit_say: "none", journeys: { say: "" }, host: { say: "" }, batches: [], failing: [], can: [], changes: [{ change: "9", title: "add totals", pr_url: "https://github.com/acme/api/pull/9", run_id: null, state: "taken_back", say: "The change was taken back.", waits: null, steps: [] }], taken_back: [{ change: "9", revert_url: null, repair, can_repair }] }, err: null, busy: false, said: null, onRetry: noop, onOn: noop, onOff: noop, onRepair: noop } as never));
  const started = view({ say: "Loki started a repair for this change.", work: "r2" }), refused = view({ say: "Loki did not start a repair: this change was already a repair. It waits for you.", work: null }), none = view(null);
  ok(plain(started).includes("Loki started a repair for this change.") && started.includes('href="#work/r2"'), plain(started));
  ok(plain(refused).includes("It waits for you.") && !refused.includes("Open the repair"), plain(refused));
  const waits = (h: string): boolean => h.includes('aria-label="Waiting for a person');
  ok(started !== none && waits(refused) && waits(none) && !waits(started), "a started repair waits on no one");
  ok(!waits(view({ say: "The repair is queued.", active: true, work: null })) &&
    waits(view({ say: "Loki started a repair for this change.", active: false, work: "r2" })), "current repair state takes precedence over the wording");
  ok(view(null, true).includes("Start a repair") && !none.includes("Start a repair"), "the press stands here only when it would be taken");
});
await leg("S1: stand-ins show the order and who takes over; the yes button only when can_say_yes, its undo when said; the work page can say who took over", async () => {
  const a = (can: boolean, yes: string) => ({ from: "From the policy file of acme/api.", when_stops: "When a model stops, the next one takes over.", can_say_yes: can, error: null, roles: [{ role: "dev", name: "Development", order: [{ model: "m-one", endpoint: null, yes: "not needed" }, { model: "m-two", endpoint: "https://models.example.com/v1", yes }] }] });
  const draws = (x: unknown) => draw(si.StandInsView, { a: x, error: null, onRetry: noop, onYes: noop, onBack: noop });
  const t = draws(a(true, "needed"));
  ok(t.includes("Used first m-one") && t.includes("Takes over when the first stops m-two at models.example.com") && t.includes("Yes, code may go there"), t);
  ok(!draws(a(false, "needed")).includes("Yes, code may go there"), "no dead button");
  const s = draws(a(true, "said")); ok(s.includes("Take the yes back") && !s.includes("Yes, code may go there"), s);
  ok(si.STAND_INS_EMPTY.includes("loki.yaml") && !/nothing steps in/.test(si.STAND_INS_EMPTY), si.STAND_INS_EMPTY);
  // a run held by a new host: the host, what goes there, Yes and No; once said only the way back; no dead button for who may not
  const press = (id: string, label: string, instead: string | null = null) => ({ id, label, primary: id === "yes_host", method: "POST", path: "/x", body: {}, ask: [], confirm: null, instead });
  const held = (o: object) => draw(si.NewHost, { ask: { host: "models.example.com", name: "m-two", said: false, say: "Loki sends it the task and the files it reads.", actions: [press("yes_host", "Yes, code may go there"), press("no_host", "No, keep it away")], ...o }, onDone: noop });
  const q = held({}), no = held({ actions: [press("yes_host", "Yes, code may go there", "Only an administrator can say yes.")] });
  ok(q.includes("May your code go to models.example.com ?") && q.includes("the task and the files it reads") && q.includes("Yes, code may go there") && q.includes("No, keep it away"), q);
  ok(held({ said: true, actions: [press("back_host", "Take the yes back")] }).includes("Take the yes back") && no.includes("Only an administrator") && !no.includes("Yes, code may go there"), no);
  ok(draws({ ...a(true, "said"), also: ["other.example.com"] }).includes("Other hosts you said yes to other.example.com Take the yes back"), "a yes that is in no list can be taken back");
  const { modelsLine } = await import(join(ui, "src/lib/model.ts"));
  ok(modelsLine?.([{ type: "receipt.sealed", data: { route_line: "The model changed during the run: a stopped answering, and b took over" } }])?.includes("b took over") && modelsLine([{ type: "receipt.sealed", data: {} }]) === null, "the work page has the line the pull request has");
  ok(draw(si.StandInsView, { a: null, error: { status: 403, message: "x" }, onRetry: noop, onYes: noop, onBack: noop }).includes(si.STAND_INS_NOT_ALLOWED), "not allowed");
});
await leg("P1: a person's press starts one repair with the switch off, also for a change a person took back; a second press and an open stop start none", async () => {
  const T = process.argv[3]!, cp = (p: string): string => join(ROOT, "packages/control-plane/src", p), src = (p: string): string => join(ROOT, "loki-ts/src", p);
  const { spawnSync } = await import("node:child_process"), { mkdirSync, writeFileSync } = await import("node:fs");
  const { createApp } = await import(cp("server/app.ts")), schema = await import(cp("db/schema.ts")), { deliveryPass, startRepair, NOT_IN_RECORD } = await import(cp("server/follow.ts"));
  const { withRepairs } = await import(cp("server/routes/ship.ts")), { recordAction } = await import(cp("server/audit.ts")), { tenantOf } = await import(cp("db/tenancy.ts"));
  const { deliveryReview, newRecord, writeRecord } = await import(src("ship/deliver.ts")), { shipRecordDir } = await import(src("ship/ledger.ts"));
  const dir = join(T, "pressed"), repo = "acme/pressed";
  mkdirSync(dir, { recursive: true });
  for (const a of [["init", "-q", "-b", "main"], ["remote", "add", "origin", `https://github.com/${repo}.git`]]) spawnSync("git", a, { cwd: dir });
  const h = createApp({ dbPath: ":memory:", repoDir: join(T, "no-such-folder") }), sql = h.db.$client;
  h.db.delete(schema.localRepos).run();
  h.db.insert(schema.localRepos).values({ sourceId: "0000000000000001", realpath: dir, name: "pressed", discoveredAt: new Date().toISOString() }).run();
  const org = tenantOf(h.db, repo) ?? tenantOf(h.db, null) ?? "", at = new Date().toISOString(), ids = { goal: null, work: null, run: null, session: null };
  const back = (change: string, by: string | null): void => {
    const step = { n: 1, at, state: "watching", act: "take_back", by, say: "It was taken back.", ok: true, undo: null, undone: false, ids, trace_id: null };
    const rec = newRecord({ repo, change, pr_url: `https://github.com/${repo}/pull/${change}`, branch: "loki/x", base: "main", title: "Paging", head: "aaa", run_id: null, ids, trace_id: null, targets: [], now: new Date() });
    writeRecord(shipRecordDir(dir), { ...rec, state: "taken_back", steps: [step] });
  };
  const items = (): number => (sql.query("select count(*) n from queue_items").get() as { n: number }).n;
  const press = (change: string) => startRepair(h.db, { dir, org, repo, change, by: { key: "owner", label: "Asha" }, env: process.env });
  back("7", "Dana");
  const step = { n: 2, at, state: "taken_back", act: "pause", by: null, say: "It was taken back.", ok: true, change: "7" };
  await deliveryPass(h.db, { run: async () => ({ exit: 0, stdout: `${JSON.stringify({ ok: true, say: "done", steps: [step] })}\n`, stderr: "" }) });
  ok(items() === 0, "the pass starts none for a change a person took back");
  const record = shipRecordDir(dir);
  writeFileSync(join(record, "deliver", "13.json"), "{");
  const damage = deliveryReview(record).hold, denied = press("7");
  ok(damage?.kind === "unreadable" && !denied.ok && denied.say === damage.say && !denied.begun && items() === 0 &&
    !sql.query("select 1 from actions where kind = 'delivery.repair' and target = ?").get(`${repo}#7`),
    "a damaged sibling blocks a repair before any work claim");
  back("13", "Dana");
  const first = press("7");
  ok(first.ok && first.say === "The repair requested by Asha is queued." && items() === 1, first.say);
  ok(press("7").say === "A repair for this change was already started." && items() === 1, "a second press starts none");
  back("8", null);
  sql.query("insert into stops (id, kind, target, stopped_by, stopped_at) values ('s1', 'all', '', 'owner', ?)").run(at);
  ok(press("8").say === "Everything is stopped, so no repair starts." && items() === 1, "a stop refuses");
  sql.query("delete from stops").run();
  recordAction(sql, { actor: "loki-control", kind: "delivery.repair", target: `${repo}#8`, result: "refused", org, detail: JSON.stringify({ say: "It waits for you.", item: null }) });
  ok(press("8").ok && items() === 2, "after a refusal of the pass a person may start one");
  ok(press("9").say === NOT_IN_RECORD, "a change the delivery record does not hold");
  writeRecord(shipRecordDir(dir), { ...newRecord({ repo, change: "12", pr_url: `https://github.com/${repo}/pull/12`, branch: "loki/x", base: "main", title: "Paging", head: "aaa", run_id: null, ids, trace_id: null, targets: [], now: new Date() }), state: "watching", steps: [] });
  ok(press("12").say === "This change is not taken back, so there is nothing to repair." && items() === 2, "not taken back");
  const view = withRepairs(h.db, { repo, state: {}, say: "", changes: [], batches: [], failing: [], can: [], taken_back: [{ change: "8" }, { change: "10" }] } as never, repo, true);
  ok(view.taken_back.every((t: { can_repair: boolean }) => t.can_repair === false), "no press is offered without a person, or once one was started");
  const { actorStore } = await import(cp("server/actor.ts")), offered = (queue: boolean) => actorStore.run({ kind: "owner", label: "owner" } as never, () => withRepairs(h.db, { ...view, taken_back: [{ change: "10" }] } as never, repo, queue).taken_back[0]!.can_repair);
  ok(offered(true) === true && offered(false) === false, "no press where the queue of this Hub is off");
  // plants: startRepair asking the queue with the queue off; the row of a failed start left in queue_items
  const at2 = join(T, "pressed-here"), begun: Record<string, string>[] = [];
  mkdirSync(at2, { recursive: true });
  for (const a of [["init", "-q", "-b", "main"], ["remote", "add", "origin", `https://github.com/${repo}.git`]]) spawnSync("git", a, { cwd: at2 });
  let refuse = true;
  const l = createApp({ dbPath: join(at2, "control.db"), repoDir: at2, answerDir: join(at2, "answers"), loopbackOnly: true, startBin: "/usr/bin/true",
    spawnImpl: (async (_a: string[], _c: string, _x: unknown, e: Record<string, string>) => { if (refuse) return { error: "could not start loki" }; begun.push(e); return { pid: 4_000_001 }; }) as never });
  l.db.delete(schema.localRepos).run();
  const horg = tenantOf(l.db, repo) ?? tenantOf(l.db, null) ?? "", here = async () => { const r = startRepair(l.db, { dir, org: horg, repo, change: "7", by: { key: "owner", label: "Asha" }, env: process.env, queue: false }); return (await r.begun) ?? r; };
  const left = (): number => (l.db.$client.query("select count(*) n from queue_items").get() as { n: number }).n;
  const no = await here();
  ok(!no.ok && no.say === "The repair could not start: could not start loki." && left() === 0, `a start that never began holds nothing: ${no.say}`);
  refuse = false;
  ok((await here()).ok && begun.length === 1 && left() === 1 && /^queue:q-/.test(begun[0]!.LOKI_STARTED_BY ?? ""), "the repair starts on this machine, under its item");
  ok((await here()).say === "A repair for this change was already started." && begun.length === 1, "and only once");
  l.close();
  back("11", null);
  recordAction(sql, { actor: "loki-control", kind: "delivery.repair", target: `${repo}#11`, result: "intent", org, detail: JSON.stringify({ say: "", item: null }) });
  ok(press("11").say === "A repair for this change was already started." && items() === 2, "a claim left by a crash or held by another Hub starts no second one");
});
await leg("P2: a waiting repair starts nothing while its repository is busy, then exactly one; the switch is asked again and a no is written once; a press in between wins", async () => {
  const T = process.argv[3]!, cp = (p: string): string => join(ROOT, "packages/control-plane/src", p), src = (p: string): string => join(ROOT, "loki-ts/src", p);
  const { spawnSync } = await import("node:child_process"), { mkdirSync } = await import("node:fs");
  const { createApp } = await import(cp("server/app.ts")), schema = await import(cp("db/schema.ts")), { deliveryPass, startRepair, REPAIR_WAITS } = await import(cp("server/follow.ts"));
  const { startBrief } = await import(cp("server/routes/start.ts")), { recordAction } = await import(cp("server/audit.ts")), { tenantOf } = await import(cp("db/tenancy.ts"));
  const { newRecord, writeRecord } = await import(src("ship/deliver.ts")), { shipRecordDir } = await import(src("ship/ledger.ts"));
  const dir = join(T, "waiting"), repo = "acme/waiting";
  mkdirSync(dir, { recursive: true });
  for (const a of [["init", "-q", "-b", "main"], ["remote", "add", "origin", `https://github.com/${repo}.git`]]) spawnSync("git", a, { cwd: dir });
  const ends: (() => void)[] = [], free = (): void => { for (const end of ends.splice(0)) end(); sql.query("delete from queue_items").run(); }; // a repository is busy until its process ends
  const h = createApp({ dbPath: join(dir, "control.db"), repoDir: dir, answerDir: join(dir, "answers"), loopbackOnly: true, startBin: "/usr/bin/true", spawnImpl: (async (_a: string[], _c: string, end: () => void) => { ends.push(end); return { pid: 4_000_002 }; }) as never });
  const sql = h.db.$client, org = tenantOf(h.db, repo) ?? tenantOf(h.db, null) ?? "", at = new Date().toISOString(), ids = { goal: null, work: null, run: null, session: null };
  h.db.delete(schema.localRepos).run();
  h.db.insert(schema.localRepos).values({ sourceId: "0000000000000002", realpath: dir, name: "waiting", discoveredAt: at }).run();
  sql.query("insert into org_switches (org_id, name, state, by, at) values (?, 'repair', 'on', 'owner', ?)").run(org, at);
  recordAction(sql, { actor: "owner", kind: "switch.repair_by", target: "repair", result: "ok", org, detail: "owner" });
  const waits = (change: string): void => {
    const step = { n: 1, at, state: "watching", act: "take_back", by: null, say: "It was taken back.", ok: true, undo: null, undone: false, ids, trace_id: null };
    const rec = newRecord({ repo, change, pr_url: `https://github.com/${repo}/pull/${change}`, branch: "loki/x", base: "main", title: "Paging", head: "aaa", run_id: null, ids, trace_id: null, targets: [], now: new Date() });
    writeRecord(shipRecordDir(dir), { ...rec, state: "taken_back", steps: [step] });
    recordAction(sql, { actor: "loki-control", kind: "delivery.repair", target: `${repo}#${change}`, result: "waiting", org, detail: JSON.stringify({ say: REPAIR_WAITS, item: null }) });
  };
  const rows = (change: string): string => (sql.query("select result from actions where kind = 'delivery.repair' and target = ? order by id").all(`${repo}#${change}`) as { result: string }[]).map((r) => r.result).join();
  const repairs = (): number => (sql.query("select count(*) n from queue_items where request like '%\"repair:%'").get() as { n: number }).n;
  const pass = () => deliveryPass(h.db, { queue: false, env: { ...process.env, LOKI_CONTROL_ALLOW_TMP: "1" }, run: async () => ({ exit: 0, stdout: `{"ok":true,"say":"done","steps":[]}\n`, stderr: "" }) });
  waits("7");
  await startBrief(sql, false, { brief: "other work", repo }).begun;
  // A local start waits for delivery to finish, unlike a remote queue item.
  // Only a finished run of that exact synthetic lease can supply a proof path.
  {
    const { workerReceipts } = await import(cp("server/follow.ts"));
    const { sourceId } = await import(cp("shipper/ship.ts"));
    const source = sourceId(dir), id = "e10-20261229T081000Z-9001", key = "github.com/" + repo;
    const item = sql.query("select * from queue_items where state='leased'").get();
    const change = newRecord({ repo: key, change: "21", pr_url: "https://github.com/" + repo + "/pull/21", branch: "loki/" + id,
      base: "main", title: "Local", head: "a".repeat(40), run_id: id, ids, trace_id: null, targets: [], now: new Date() });
    h.db.insert(schema.runs).values({ sourceId: source, runId: id, originRepo: repo, startedBy: "queue:" + item.id, changeId: item.change_id,
      orgId: item.org_id, traceId: item.trace_id, verdict: "VERIFIED", partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0,
      outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, fixRounds: 0, escalations: 0, lastSeq: 0, tampered: 0, conflict: 0 }).run();
    const lookup = () => workerReceipts(h.db, { repo, key, dir, org: item.org_id }, [change])[0]?.dir;
    ok(lookup() === null, "an active local run is held");
    sql.query("update runs set ended_at=? where run_id=?").run(at, id);
    ok(lookup() === join(dir, ".loki", "runs", id), "a completed local run can deliver while its Hub item is still leased");
    sql.query("update queue_items set lease_token_sha256='worker' where id=?").run(item.id);
    ok(lookup() === null, "a token-bearing lease needs its worker result");
    sql.query("update queue_items set lease_token_sha256=null where id=?").run(item.id);
    sql.query("delete from runs where run_id=?").run(id);
  }
  await pass();
  ok(rows("7") === "waiting" && repairs() === 0, `busy: nothing is written (${rows("7")})`);
  free();
  const other = newRecord({ repo, change: "10", pr_url: `https://github.com/${repo}/pull/10`, branch: "loki/y",
    base: "main", title: "Totals", head: "bbb", run_id: null, ids, trace_id: null, targets: [], now: new Date() });
  writeRecord(shipRecordDir(dir), { ...other, state: "armed", armed_head: "bbb", intent: { key: "disarm:bbb", act: "disarm", at } });
  const incident = startRepair(h.db, { dir, org, repo, change: "10", live: true, by: { key: "owner", label: "Asha" }, env: process.env, queue: false });
  ok(!incident.ok && incident.deliveryHeld && !incident.begun && !rows("10"), "a live incident cannot bypass pending cancellation");
  await pass();
  await pass();
  ok(rows("7") === "waiting" && repairs() === 0 && ends.length === 0, "pending cancellation preserves the wait without claiming or starting work");
  writeRecord(shipRecordDir(dir), { ...other, state: "stopped" });
  await pass();
  await pass();
  ok(rows("7") === "waiting,intent,ok" && repairs() === 1, `free: one repair, claim first (${rows("7")})`);
  free();
  waits("8");
  sql.query("update org_switches set state = 'off' where name = 'repair'").run();
  await pass();
  await pass();
  ok(rows("8") === "waiting,failed" && repairs() === 0, `switch off: one failed row (${rows("8")})`);
  sql.query("update org_switches set state = 'on' where name = 'repair'").run();
  waits("9");
  await startRepair(h.db, { dir, org, repo, change: "9", by: { key: "owner", label: "Asha" }, env: process.env, queue: false }).begun;
  free();
  await pass();
  ok(rows("9") === "waiting,intent,ok" && repairs() === 0, `a press wins and the pass starts none after it (${rows("9")})`);
  h.close();
});

// Plants: round seconds after taking minutes (V1); drop "--- " lines inside a hunk (V2); count "Added" with nothing to add (V3); cap "to" at 200 (V4); load lib/push only with Settings (V5).
await leg("V1: a length of time never reads 60 seconds", async () => {
  const { duration } = await import(join(ui, "src/lib/model.ts"));
  ok(duration(59.7) === "1m 00s" && duration(119.7) === "2m 00s" && duration(3599.6) === "1h 00m", [59.7, 119.7, 3599.6].map(duration).join(", "));
});
await leg("V2: the change view keeps removed lines that begin with dashes and numbers past the no-newline note", async () => {
  const { patchLines } = await import(join(ui, "src/lib/review.ts"));
  const got = patchLines(["diff --git a/q.sql b/q.sql", "--- a/q.sql", "+++ b/q.sql", "@@ -1,2 +1,3 @@", "--- old note", "\\ No newline at end of file", "+++ new", "+two", " a"]).slice(1).map((l: { n: unknown; sign: string; text: string }) => `${l.n}${l.sign}${l.text}`);
  ok(JSON.stringify(got) === JSON.stringify(["null--- old note", "1+++ new", "2+two", "3 a"]), JSON.stringify(got));
});
await leg("V3: a list with nothing to add says so, and no size is claimed when nothing is cloned", async () => {
  const { headline, diskText } = await import(join(ui, "src/lib/connect_many.ts"));
  const said = headline({ listed: 1, rows: [{ state: "already" }] }, true);
  ok(said === "1 listed. 0 to add, 1 already here.", said);
  ok(diskText({ need_kb: 0, free_kb: 1000 }) === null, String(diskText({ need_kb: 0, free_kb: 1000 })));
});
await leg("The connect route decides import access and the picker reflects only the loaded application", async () => {
  const { ReposAddMany, loadedApplication } = await import(join(ui, "src/components/ReposAddMany.tsx"));
  for (const caps of [null, { act: false }, { act: true }]) {
    const wait = draw(ReposAddMany, { caps, onAdded: noop });
    ok(wait.includes("Checking application access") && !wait.includes("Review repositories"), "work controls must not decide import access: " + wait);
  }
  const id = "km-000000000123", saved = [{ id, name: "Checkout", count: 1 }];
  ok(loadedApplication(saved, null) === "", "a restored pending ID must leave the single saved option selectable");
  ok(loadedApplication(saved, { id, factory: { state: "preview" } }) === "", "a preview is not a saved app");
  ok(loadedApplication(saved, { id, factory: { state: "done" } }) === id, "a saved app should be selected once loaded");
  ok(loadedApplication([], { id, factory: { state: "done" } }) === "", "a missing application must not stay selected");
});
await leg("The application preview belongs to this exact import, mode, revision and review", async () => {
  const { applicationPreview, applicationSaved } = await import(join(ui, "src/lib/connect_many.ts"));
  const { ApplicationSettings } = await import(join(ui, "src/components/ReposAddMany.tsx"));
  const rec = { id: "km-000000000123", review_token: "reviewed" };
  const factory = { ...rec, name: "Checkout", repositories: ["acme/order", "acme/pay"], scopeRef: "hub/tenant/list",
    yaml: "name: Checkout", state: "preview", effectiveMode: "observe", requestedMode: "observe",
    revision: "revision-1", previous_revision: null, warnings: [], edges: [{ from: "acme/order", to: "acme/pay", contract: "order-events" }] };
  const listing = { ...rec, factory };
  ok(applicationPreview(listing, null) === factory, "default preview was unavailable");
  ok(applicationPreview(rec, null) === null, "old Hub incorrectly enabled policy actions");
  const saved = { ...factory, state: "done" }, reviewed = { ...factory, previous_revision: saved.revision, revision: "revision-2" };
  const current = { ...rec, factory: saved };
  ok(applicationSaved(current, factory) && !applicationSaved(listing, factory), "an unsaved preview cannot count as a saved policy");
  for (const patch of [{ yaml: "name: Changed" }, { revision: "other" }, { scopeRef: "other" }, { id: "other" }]) {
    ok(!applicationSaved({ ...rec, factory: { ...saved, ...patch } }, factory), "wrong saved application accepted");
  }
  ok(applicationPreview(current, null) === null && applicationPreview(current, reviewed) === reviewed, "saved policy reused as a preview");
  for (const change of [{ id: "km-other" }, { review_token: "other" }, { scopeRef: "other" }, { previous_revision: "stale" },
    { state: "running" }, { effectiveMode: "merge" }]) {
    ok(applicationPreview(current, { ...reviewed, ...change }) === null, "stale preview accepted " + JSON.stringify(change));
  }
  const view = (policy: unknown) => draw(ApplicationSettings, { policy, draft: null, disabled: false, onEdit: noop, onReset: noop });
  const first = view(factory), done = view(saved), held = view({ ...factory, requestedMode: "merge", state: "held", error: "Missing source" });
  ok(first.includes("Observe only") && first.includes("Generated from this list") && first.includes("2 repositories") && !first.includes("Saved in this Hub"), first);
  ok(done.includes("Saved in this Hub") && done.includes("revision-1"), done);
  ok(done.includes("Provides order-events to acme/pay") && done.includes("--changed acme/order"), done);
  ok(view({ ...factory, edges: [] }).includes("Other consumers may still exist"), "an empty graph cannot imply no impact");
  ok(held.includes("Missing source") && held.includes("import needs attention") && held.includes("requests merge"), held);
});
await leg("Only a fresh application can be renamed in the form. Service settings and evidence remain distinct.", async () => {
  const { namedStarter } = await import(join(ui, "src/lib/connect_many.ts"));
  const { ApplicationSettings } = await import(join(ui, "src/components/ReposAddMany.tsx"));
  const { starterFactoryYaml, parseFactoryYaml } = await import(join(ROOT, "loki-ts/src/factory.ts"));
  const repositories = ["acme/order", "acme/pay"], scopeRef = "hub/tenant/list", name = "Checkout";
  const yaml = starterFactoryYaml(name, repositories, scopeRef);
  const policy = { name, repositories, scopeRef, yaml, state: "preview", previous_revision: null, warnings: [],
    revision: "revision-1", edges: [], effectiveMode: "observe", requestedMode: "observe" };
  const label = 'Checkout "$&": #2';
  const renamed = namedStarter(policy, label);
  const parsed = parseFactoryYaml(renamed);
  ok(parsed.name === label && parsed.scopeRef === scopeRef && parsed.repositories.join() === repositories.join(), "only the root name may change");
  ok(renamed.slice(renamed.indexOf("repositories:")) === yaml.slice(yaml.indexOf("repositories:")), "preserve generated fields exactly");
  for (const change of [{ state: "done" }, { previous_revision: "a" }, { yaml: yaml + "name: other\n" }, { yaml: "# Custom\n" + yaml }])
    ok(namedStarter({ ...policy, ...change }, "Other") === null, "saved or unexpected YAML must remain untouched");
  const planning = { branches: { integration: "trunk", supported: ["release/2.7"] }, versions: { serviceVersion: "semver", releaseMode: "independent" },
    services: { api: { repo: "acme/order" }, client: { repo: "acme/pay", branchMap: { integration: "develop", supported: [] }, versionScheme: "calver" } },
    verification: { checks: { once: { repo: "acme/order", kind: "outcome", assertion: "Refund exactly once" },
      optional: { repo: "acme/order", kind: "integration", assertion: "Report totals" } } },
    changes: { hotfix: { proofRefs: ["once"], requireReproduction: true, approvalRef: "owners" } } };
  const view = (draft: unknown) => draw(ApplicationSettings, { policy: { ...policy, planning }, draft, disabled: false, onName: noop, onEdit: noop, onReset: noop });
  const first = view(null);
  for (const line of ["Application name", "Application branches · trunk · Maintenance release/2.7", "Service branches · develop · No maintenance branches",
    "Service version · calver", "Refund exactly once", "Required for hotfix", "Reproduction required", "Approval from owners", "No change type requires this check", "have not run"])
    ok(first.includes(line), line + " missing. " + first);
  const manual = view({ text: yaml + "# custom", checked: null });
  ok(!manual.includes("Application name") && !manual.includes("Refund exactly once"), "manual YAML hides the name control and stale rules");
});
await leg("Application impact stays on the reviewed revision and only opens a unique, current checkout", async () => {
  const { reviewedOverview, workDestination } = await import(join(ui, "src/lib/connect_many.ts"));
  const { OverviewDetails } = await import(join(ui, "src/components/ApplicationOverview.tsx"));
  const order = ["acme/orders", "acme/store", "acme/help"];
  const policy = { id: "km-000000000123", state: "done", effectiveMode: "observe", revision: "r1", repositories: order, order, warnings: [],
    edges: [{ from: order[0], to: order[1], contract: "orders" }], planning: { changes: { hotfix: { proofRefs: ["once"] } } } };
  const repositories = order.map((repository, i) => ({ repository, indexed: "a".repeat(40), saved: "a".repeat(40), freshness: "indexed",
    startRepo: i === 0 ? "orders-local" : null, work: i === 1 ? { all: 3, ready: 1, waiting: 1, running: 1, queued: 0, costUsd: null } : null }));
  const view = { ...policy, repositories, changed: order[0], impact: order.slice(0, 2), next: ["Review waiting work."],
    checks: [{ id: "once", repo: order[0], assertion: null, kind: "outcome" }] };
  ok(reviewedOverview(policy, order[0], view) && workDestination(view) === "orders-local", "eligible local checkout missing");
  for (const patch of [{ id: "other" }, { revision: "r2" }, { changed: order[2] }, { effectiveMode: "merge" },
    { order: order.slice().reverse() }, { impact: [order[0]] }, { impact: order }, { impact: [order[0], order[0]] },
    { repositories: repositories.slice(0, 2) }, { checks: [{ repo: "other/foreign" }] }])
    ok(!reviewedOverview(policy, order[0], { ...view, ...patch }), "stale or foreign impact accepted " + JSON.stringify(patch));
  const html = renderToStaticMarkup(createElement(OverviewDetails, { policy, view, checking: false, onStart: noop }));
  for (const text of ["New work in acme/orders", "2 of 3 in declared impact", "2 need attention", "Cost unknown", "Work unavailable", "Matches baseline",
    "#work/needs?repo=acme%2Fstore", "#work?repo=acme%2Fstore", "1 required by change type", "No checks ran here", "Review waiting work."])
    ok(html.includes(text), text + " missing. " + html);
  ok(!draw(OverviewDetails, { policy, view }).includes("New work"), "no start permission");
  for (const patch of [{ state: "held" }, { state: "running" }, ...[null, "../orders", "other/checkout"].map(startRepo =>
    ({ repositories: [{ ...repositories[0], startRepo }, ...repositories.slice(1)] }))])
    ok(workDestination({ ...view, ...patch }) === null, "invalid work destination");
  for (const patch of [{ freshness: "stale" }, { freshness: "changed" }, { freshness: "unknown" }, { freshness: "missing" }, { saved: null },
    { startRepo: "orders-local" }, { indexed: "b".repeat(40) }, { indexed: "0".repeat(40), saved: "0".repeat(40) }]) {
    const blocked = { ...view, repositories: [repositories[0], { ...repositories[1], ...patch }, repositories[2]] };
    ok(!workDestination(blocked) && !draw(OverviewDetails, { policy, view: blocked, onStart: noop }).includes("New work"), "ambiguous checkout or impact");
  }
});
await leg("Comparison baseline review requires every source and does not update a policy on view", async () => {
  const { canReviewBaseline } = await import(join(ui, "src/lib/connect_many.ts"));
  const { OverviewDetails } = await import(join(ui, "src/components/ApplicationOverview.tsx"));
  const order = ["a/web", "a/api"];
  const policy = { id: "km-000000000123", revision: "r1", review_token: "reviewed", effectiveMode: "observe", state: "done",
    repositories: order, order, warnings: [], edges: [] };
  const before = "a".repeat(40), after = "b".repeat(40);
  const changed = { repository: order[0], freshness: "changed", saved: before, indexed: after, work: null };
  const other = { repository: order[1], freshness: "unknown", saved: null, indexed: before, work: null };
  const view = { ...policy, changed: order[0], impact: [order[0]], repositories: [changed, other], checks: [], next: [], baseline_token: "snapshot" };
  let writes = 0;
  const controls = { policy, view, onBaseline: () => writes++, folderImport: true };
  const html = draw(OverviewDetails, controls);
  ok(canReviewBaseline(policy, view) && html.includes("Review comparison baseline") && html.includes("Changed since baseline") &&
    html.includes("verified Git host") && !html.includes("Confirm comparison baseline") && !writes, html);
  const indexed = view.repositories.map(r => ({ ...r, freshness: "indexed", saved: r.indexed }));
  for (const patch of [{ baseline_token: null }, { state: "held" }, { revision: "old" }, { repositories: indexed },
    ...[{ indexed: null }, { indexed: "0".repeat(40) }, { freshness: "stale" }, { freshness: "missing" }].map(p =>
      ({ repositories: [changed, { ...other, ...p }] }))]) {
    const invalid = { ...view, ...patch };
    ok(!canReviewBaseline(policy, invalid) && !draw(OverviewDetails, { ...controls, view: invalid }).includes("Review comparison baseline"),
      "ineligible comparison baseline " + JSON.stringify(patch));
  }
});
await leg("Ticket review uses only indexed revisions, counts and one question, with no customer text", async () => {
  const { ticketReview } = await import(join(ui, "src/lib/connect_many.ts"));
  const { OverviewDetails } = await import(join(ui, "src/components/ApplicationOverview.tsx"));
  const privateText = "@someone https://example.com/private /secret token: private";
  const order = ["a/web", "local/secret", privateText], saved = "a".repeat(40), indexed = "b".repeat(40);
  const policy = { id: "km-000000000123", revision: "c".repeat(64), effectiveMode: "observe", state: "done", repositories: order,
    order, warnings: [privateText], yaml: privateText, name: privateText, edges: [{ from: order[0], to: order[1], contract: privateText }],
    planning: { changes: { feature: { proofRefs: [privateText] } } } };
  const repositories = order.map(repository => ({ repository, startRepo: null, saved, indexed: saved, freshness: "indexed",
    work: { all: 0, waiting: 0, ready: 0, costUsd: 187.04 } }));
  const view = { ...policy, repositories, changed: order[0], impact: order.slice(0, 2), next: [privateText], baseline_token: privateText,
    checks: [{ id: privateText, repo: order[0], kind: privateText, assertion: privateText }, { id: "other", repo: order[2] }] };
  const summary = ticketReview(policy, view);
  ok(summary.includes("2 of 3") && summary.includes("1 declared, 1 required") && summary.includes("None run by this review") &&
    summary.includes(saved) && summary.includes(policy.revision) && summary.includes("No approval granted") &&
    summary.includes("index snapshot only") && summary.split("?").length === 2 && !/[@/]|secret|private|187|token/.test(summary), summary);
  const review = (patch: object) => ticketReview(policy, { ...view, repositories: [repositories[0], { ...repositories[1], ...patch }, repositories[2]] });
  ok(review({ indexed, freshness: "changed" }).includes("indexed change in R2") &&
    review({ saved: null, freshness: "unknown" }).includes("baseline for R2") &&
    review({ indexed: privateText, freshness: "stale" }).includes("refreshing its index") &&
    !review({ indexed: privateText, freshness: "stale" }).includes("@someone"), "commit or index guidance");
  ok(ticketReview(policy, { ...view, checks: [] }).includes("Which outcome check") &&
    ticketReview(policy, { ...view, changed: order[1], impact: [order[1]], checks: [{ id: "safe", repo: order[1] }] }).includes("downstream consumers"),
    "check and graph ambiguity");
  ok(ticketReview(policy, { ...view, revision: "stale" }) === null && ticketReview(policy, { ...view, impact: [order[0]] }) === null,
    "invalid scope or version");
  const html = draw(OverviewDetails, { policy, view });
  ok(html.includes("No matching work") && html.includes("Review for a ticket or PR") && !html.includes("Copy review") && !html.includes(summary), "collapsed preview");
});
await leg("V4: the page to open after sign-in is kept up to the length the sign-in route keeps", async () => {
  const { parseQuery } = await import(join(ui, "src/lib/router.ts"));
  const to = "montrics?open=" + "x".repeat(400);
  ok(parseQuery("to=" + encodeURIComponent(to)).to === to, "a long to= was dropped");
});
await leg("V5: a tapped notice is heard without Settings having been opened", async () => {
  const { readFileSync } = await import("node:fs");
  ok(/^import "\.\/lib\/push";$/m.test(readFileSync(join(ui, "src/App.tsx"), "utf8")), "App.tsx does not load lib/push");
  let heard: ((e: unknown) => void) | undefined;
  const g = globalThis as unknown as { window?: unknown }, win = { location: { hash: "" } }, had = g.window;
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { addEventListener: (_: string, f: (e: unknown) => void) => { heard = f; } } });
  try {
    await import(join(ui, "src/lib/push.ts"));
    g.window = win;
    heard?.({ data: { open: "#needs" } });
    ok(win.location.hash === "needs", "the notice moved nothing: " + win.location.hash);
  } finally {
    g.window = had;
    delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
  }
});

console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
