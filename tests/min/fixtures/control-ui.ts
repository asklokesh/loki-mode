import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: the dashboard's view logic and the Start route it uses. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// A spawn stub stands in for `loki start`: no real run is ever started here.
// Usage: bun control-ui.ts <repo root>
import { join } from "node:path";
const ROOT = process.argv[2]!;
const ui = join(ROOT, "packages/control-plane/ui/src");
const model = await import(join(ui, "lib/model.ts"));
const nw = await import(join(ui, "components/StartBox.tsx")).catch(() => null);
const { createApp: openHub } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
// Every app owns a reconcile timer. A completed fixture must stop reading its repository before another one changes HOME.
const hubs = new Set<() => void>();
const createApp = (options: Parameters<typeof openHub>[0]) => {
  const hub = openHub(options);
  const close = () => { if (hubs.delete(close)) hub.close(); };
  hubs.add(close);
  return { ...hub, close };
};
const closeHubs = () => { for (const close of hubs) close(); };

const out: string[] = [];
// What the page is given once it has read the run: what this viewer may do, and that the run is the newest attempt of its piece of work. Without both it offers nothing to press.
const onLatest = (r: any) => ({ caps: { act: true, queue: false, repo_local: true, start: true, start_who: null }, work: { id: `run:${r.source_id}/${r.run_id}`, change_id: r.change_id ?? r.run_id, bucket: "needs", waiting: null, ack: null, attempts: 1, runs: [], latest: { source_id: r.source_id, run_id: r.run_id }, lines: null, odd: null, app: null, trust: null } });
// LOKI_LEG runs only the legs whose name matches it (a regular expression), to work on one; unset, every leg runs.
const ONLY = new RegExp(process.env.LOKI_LEG ?? "");
const leg = (name: string, f: () => void | Promise<void>) => !ONLY.test(name) ? Promise.resolve() : Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };

// a row as the server sends it: its label is the server's own reading
const { readResult } = await import(join(ROOT, "packages/control-plane/src/server/integrity.ts"));
const labelled = <T extends { verdict: string | null; tampered: boolean; attested: boolean; sig_checked: boolean }>(r: T) => ({ effective_verdict: readResult(r).word, ...r });
const row = (o: Record<string, unknown>) => labelled({ source_id: "s", run_id: "r", origin_repo: "o/r", issue_ref: null, title: null, task_source: null, provider: null, model: null, started_at: "2026-11-24T10:00:00Z", ended_at: null, verdict: null, pr_url: null, pr_draft: null, cost_usd: null, partial_usd: null, measured_sessions: 0, total_sessions: 0, input_tokens: null, output_tokens: null, wall_s: null, last_seq: 0, last_event_at: null, tampered: false, conflict: false, attested: true, sig_checked: true, ...o });
const none = new Set<string>();
const ok0 = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
const { readFileSync } = await import("node:fs");

// Where a piece of work is listed is the server's answer (control-hub.ts, the LANE 7 and JOIN legs); these hold the browser to drawing it. Plants (run 2026-12-20 in a copy of
// the tree; each turned its leg red): readWork stops after the first page (S1); a name of the old rule comes back in ui/src (S2); ackWork sends no run id (S3); prWords calls an
// unread pull request open (S4); FilterBar.tsx choicesOf drops the runners (the filter choices leg).
await leg("start acknowledgements cannot confirm a different request or an explicit refusal", async () => {
  const { startConfirmed, exactStartConfirmed } = await import(join(ui, "components/StartBox.tsx"));
  const request = "f367c193-962e-4747-9302-e51a56c23449";
  const id = "rq-20261230082500-beef0123";
  const accepted = { ok: true, client_request_id: request, request_id: id, poll: "/v1/start-requests/" + id };
  eq([startConfirmed(accepted, request),
    startConfirmed({ ...accepted, client_request_id: "01020304-0102-0304-0192-01020304a6bc" }, request),
    startConfirmed({ ...accepted, poll: accepted.poll + "a" }, request),
    startConfirmed({ ...accepted, state: "refused" }, request),
    startConfirmed({ ...accepted, request_id: "other" }, request)],
    [true, false, false, false, false], "match the browser click and keep the distinct Hub poll ID");
  eq([startConfirmed({ ok: true, request_id: request }, request),
    startConfirmed({ ok: true, request_id: "different", pid: 42 }, request),
    startConfirmed({ ok: true, request_id: request, state: "refused" }, request),
    startConfirmed({ ok: true, pid: 42 }, request)],
    [true, false, false, true], "explicit identity dominates legacy execution fields");
  eq([exactStartConfirmed(accepted, request), exactStartConfirmed({ ...accepted, client_request_id: "other" }, request),
    exactStartConfirmed({ ok: true, pid: 42 }, request)], [true, false, false],
    "a lost contract response clears only on the exact request, never an older unpinned start");
});

await leg("assigned goal receipts confirm only the original queued item", async () => {
  const { assignedGoalReceipt } = await import(join(ui, "components/StartBox.tsx"));
  const item = "q-f367c193-962e-4747-9302-e51a56c23449", other = "q-01020304-0102-0304-0192-01020304a6bc";
  const accepted = { state: "accepted", mode: "queued", item_id: item } as const;
  eq([assignedGoalReceipt(accepted), assignedGoalReceipt(accepted,item), assignedGoalReceipt(accepted,other),
    assignedGoalReceipt({ ...accepted, mode: "local" }), assignedGoalReceipt({ ...accepted, mode: "remote" }),
    assignedGoalReceipt({ ...accepted, state: "recorded" }), assignedGoalReceipt({ ...accepted, state: "refused" }),
    assignedGoalReceipt({ ...accepted, item_id: "q-spoofed" }), assignedGoalReceipt({ ...accepted, item_id: undefined }),
    assignedGoalReceipt({ ...accepted, run_id: "unrelated-run" }), assignedGoalReceipt({ ...accepted, source_id: "other-source" }),
    assignedGoalReceipt({ ...accepted, wide_id: "wide-1" }), assignedGoalReceipt(null)],
  [true,true,false,false,false,false,false,false,false,false,false,false,false], "queue item and retained acceptance are both required");
});

await leg("S1: a list reads as many pieces as it shows, page by page through the server's cursor, and keeps the server's counts; a piece that moved pages is one row", async () => {
  const data = await import(join(ui, "lib/data.ts")), all = Array.from({ length: 250 }, (_, i) => ({ id: `w${i}` })), asked: [number, string | undefined][] = [];
  const get = async (q: { limit?: number; cursor?: string }) => { asked.push([q.limit!, q.cursor]); const at = Number(q.cursor ?? 0), n = at + q.limit!; return { work: at ? [all[at - 1], ...all.slice(at, n)] : all.slice(0, n), total: 250, counts: { all: 250 }, next_cursor: n < 250 ? String(n) : null }; };
  const a = await data.readWork({ bucket: "needs" }, 100, get), b = await data.readWork({ bucket: "needs" }, 300, get);
  eq([a.work.length, a.total, a.next_cursor, b.work.length, b.next_cursor, new Set(b.work.map((x: { id: string }) => x.id)).size], [100, 250, "100", 250, null, 250], "one page, then all of it");
  eq(asked, [[100, undefined], [200, undefined], [100, "200"]], "what was asked");
});
await leg("S2: nothing in the pages decides a list, counts one or keeps what was seen: no such rule and no such store is in the source", () => {
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  const src = ["App.tsx", "api.ts", ...["lib", "components"].flatMap((d) => readdirSync(join(ui, d)).map((f) => `${d}/${f}`))].map((f) => [f, readFileSync(join(ui, f), "utf8")] as const);
  for (const [f, t] of src) { ok0(!/shelfOf|workCounts|goalShelf|goalNeedsYou|partOfGoal|countsWithGoals|loki-control-seen/.test(t), `${f} decides a list`); if (/getPrState\(/.test(t)) ok0(["lib/data.ts", "components/Goals.tsx"].includes(f), `${f} asks the route only this machine may`); }
});
await leg("A run trace explains gaps and the source of tool calls without inferring their exits", async () => {
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js")), { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const { TraceView } = await import(join(ui, "components/Run.tsx")), { traceOf } = await import(join(ROOT, "packages/control-plane/src/server/routes/safety.ts"));
  const ts = "2026-01-01T00:00:01Z", run = "r1", session = "s1", what = "private-command";
  const events = [{ run, ts, seq: 0, type: "run.started", data: {} }, { run, ts, seq: 2, type: "session.commands", data: { session_id: session, total: 7, commands: [{ what, tool: "Bash", seconds: 1 }] } }];
  const draw = (t: unknown) => renderToStaticMarkup(createElement(TraceView, { t, runId: run }));
  const partial = draw(traceOf(events));
  for (const word of ["sequence has gaps", "No run end recorded", "Session summaries only", "Sessions reported 7", "outcome unknown"]) ok0(partial.includes(word), word);
  const logged = draw(traceOf(events, undefined, undefined, {}, [], [], [{ run, ts, session, kind: "command", tool: "Bash", what, n: 1 }]));
  ok0(logged.includes("Outside log") && logged.includes("Tool exits were not recorded") && !logged.includes("summaries only") && !(partial + logged).includes(what), "outside log is still not a tool exit");
  ok0(draw(traceOf([])).includes("No events available"), "no recording is unknown");
});
await leg("S3: Mark as seen names the attempt on screen; a newer attempt is said and opened, nothing is hidden; once marked, who and when with a way back; nothing is drawn for work that waits on nobody", async () => {
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js")), { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const { Seen } = await import(join(ui, "components/WorkDetail.tsx")), api = await import(join(ui, "api.ts")), draw = (o: Record<string, unknown>): string => renderToStaticMarkup(createElement(Seen, { work: { id: "issue:acme/api#1", bucket: "needs", waiting: { on: "review", why: "Its pull request is open." }, ack: null, latest: { run_id: "r2" }, ...o }, onChange: () => {} }));
  const text = (x: string): string => x.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), h = draw({}); ok0(text(h) === "Needs you. Its pull request is open. Mark as seen What this does", `the button: ${h}`);
  const once = text(renderToStaticMarkup(createElement(Seen, { work: { id: "w", bucket: "needs", waiting: { on: "review", why: "Its pull request is open." }, ack: null, latest: { run_id: "r2" } }, told: true, onChange: () => {} }))); eq(once, "Mark as seen What this does", "a reason that stands above the tabs is said a second time");
  const seen = draw({ bucket: "history", waiting: null, ack: { by: "ana", at: new Date().toISOString() } }); ok0(seen.includes("Marked as seen by ana just now") && seen.includes(">Put it back</button>") && !seen.includes(">Mark as seen<"), `who and when: ${seen}`);
  eq(draw({ bucket: "delivered", waiting: null }), "", "nothing waits");
  const was = globalThis.fetch, sent: unknown[] = []; let status = 200, body: unknown = { ok: true, by: "ana", at: "t" };
  globalThis.fetch = (async (u: string, o: RequestInit) => { sent.push([o.method, u, o.body ?? null]); return Response.json(body, { status }); }) as never;
  try {
    await api.ackWork("issue:acme/api#1", "r2", "src-api"); await api.unackWork("issue:acme/api#1", { source_id: "src-api", run_id: "r2", by: "ana", at: "t" });
    eq(sent, [["POST", "/v1/work/issue%3Aacme%2Fapi%231/ack", '{"attempt":{"source_id":"src-api","run_id":"r2"}}'], ["POST", "/v1/work/issue%3Aacme%2Fapi%231/ack", '{"attempt":{"source_id":"src-api","run_id":"r2"},"undo":{"by":"ana","at":"t"}}']], "the modern request has no unsafe legacy fallback");
    status = 409; body = { error: "A newer attempt has arrived. Open it.", code: "newer_attempt", run_id: "r3" };
    const e = await api.ackWork("issue:acme/api#1", "r2").catch((x: unknown) => x) as { status: number; code: string }; eq([e.status, e.code], [409, "newer_attempt"], "the refusal keeps its code");
  } finally { globalThis.fetch = was; }
});
await leg("S4: a row says what the server last read of its pull request, and never calls an unread one open; work whose run read no task has words for a title, not a run id", () => {
  const pr = (state: string | null, draft: boolean | null = false) => model.prWords({ url: "u", state, draft, checked_at: null });
  eq([pr("open"), pr("open", true), pr("merged"), pr("closed"), pr(null), model.prWords(null)], ["PR open", "draft PR open", "PR merged", "PR closed", "PR not read yet", ""], "words");
  const t = (o: Record<string, unknown>, ended: string | null = "t") => model.workTitle({ title: "r1", issue_ref: null, latest: { run_id: "r1", ended_at: ended }, ...o });
  eq([t({}), t({}, null), t({ title: "Fix it" }), t({ title: "", issue_ref: "a/b#1" })], ["Ended before its task was read", "Reading its task", "Fix it", "a/b#1"], "titles");
  eq([model.workSub(3, 10, "x"), model.workSub(1, 1, "x"), model.workSub(0, 0, "x")], ["3 pieces of work, 10 attempts.", "1 piece of work.", "x"], "the line above the list");
});
await leg("hub words: a time ahead reads as in 3h and a next start that is due as now; the Needs you tab counts what GET /v1/needs counts; an unread run is never titled by its id", async () => {
  const { ageText } = await import(join(ui, "components/Status.tsx")), { nextText } = await import(join(ui, "components/Lines.tsx")), { tabCount } = await import(join(ui, "components/WorkList.tsx"));
  const at = (min: number): string => new Date(Date.now() + min * 60_000).toISOString();
  eq([ageText(at(180)), ageText(at(20)), ageText(at(-180)), ageText(at(1)), ageText(at(3 * 1440), Date.now(), false)], ["in 3h", "in 20m", "3h ago", "just now", "in 3d"], "ages");
  eq([nextText(at(180)), nextText(at(-5))], ["in 3h", "now"], "next start");
  const counts = { waiting: 10, ready: 4, running: 2 } as never;
  eq([tabCount("needs", counts, () => [], { count: 24, total: 24 }), tabCount("needs", counts, () => [], null), tabCount("running", counts, () => [], null)], [24, undefined, 2], "tab counts");
  eq([model.runTitle(row({})), model.runTitle(row({ title: "r" })), model.runTitle(row({ ended_at: "2026-11-24T11:00:00Z" }))], ["Reading its task", "Reading its task", "Ended before its task was read"], "run titles");
});
await leg("an unattested VERIFIED is never plain VERIFIED (FC-08)", () => {
  const r = row({ verdict: "VERIFIED", status: "completed", attested: false });
  eq(model.verdictOf(r), "UNVERIFIED", "label");
});
await leg("stage table folds unknown stages into the one before", () => {
  eq(model.stageIndex("intake"), 0, "intake");
  eq(model.stageIndex("implement"), 2, "implement");
  eq(model.stageIndex("prove"), 3, "prove");
  eq(model.stageIndex("seal"), 4, "seal");
  eq(model.stageIndex("something_new", 3), 3, "unknown");
  eq(model.stageNow([{ stage: "intake" }, { stage: "plan" }, { stage: "mystery" }], null), 1, "furthest");
});
await leg("the receipt card: an answer that lacks a part is an error the page says, not a broken tab", async () => {
  const lib = await import(join(ui, "lib/card.ts")), real = globalThis.fetch, show = { repo: true, ask: true, cost: true };
  const whole = { card: { label: "VERIFIED", rows: [] }, svg: { wide: "<svg/>", tall: "<svg/>" }, text: "", plain: "", show };
  const read = async (body: unknown): Promise<string> => {
    globalThis.fetch = (async () => Response.json(body)) as never;
    return lib.getCard("s", "e10-1", show).then(() => "read", () => "error");
  };
  try {
    const got: string[] = [];
    for (const body of [whole, { ...whole, svg: undefined }, { ...whole, card: { label: "VERIFIED" } }, {}, null]) got.push(await read(body));
    eq(got, ["read", "error", "error", "error", "error"], "what the page gets");
  } finally { globalThis.fetch = real; }
});
await leg("a cost nobody measured reads not measured, never $0", () => {
  eq(model.money({ cost_usd: null, partial_usd: null }), "not measured", "null");
  eq(model.money({ cost_usd: null, partial_usd: 1.5 }), "$1.50 so far, not all measured", "partial");
  eq(model.money({ cost_usd: 0, partial_usd: null, input_tokens: 900, output_tokens: 100 }), "$0.00", "measured zero");
  eq(model.money({ cost_usd: 0, partial_usd: null }), "not measured", "a zero with no token count");
});
// E2: red if unpricedWhy returns null for an unpriced run, guesses a dollar figure, or spentPhrase goes back to `${money(r)} spent` ("unpriced spent").
await leg("an unpriced run says why in plain words and shows the tokens it used, never a price", () => {
  const ok = (c: boolean, w: string) => { if (!c) throw new Error(w); };
  const base = { cost_usd: null, partial_usd: null, measured_sessions: 0, total_sessions: 3, token_sessions: 3, input_tokens: 12400, output_tokens: 40100, status: "completed" };
  const why = model.unpricedWhy(base) ?? "";
  ok(why.includes("a run on a subscription has no dollar price") && why.includes("12 thousand tokens in and 40 thousand out") && !why.includes("$"), `why: ${why}`);
  eq(model.spentPhrase(base), "12 thousand tokens in and 40 thousand out, no dollar price", "header phrase");
  eq(model.spentPhrase({ ...base, token_sessions: 0, input_tokens: null, output_tokens: null, total_sessions: 0, status: "running" }), "nothing measured yet", "running, nothing yet");
  ok((model.unpricedWhy({ ...base, measured_sessions: 1, partial_usd: 0.5 }) ?? "").startsWith("1 of 3 sessions reported a dollar price"), "partly priced");
  eq([model.unpricedWhy({ ...base, cost_usd: 1.2 }), model.spentPhrase({ ...base, cost_usd: 1.2 })], [null, "$1.20 spent"], "priced");
});
// E3: red if releaseLine compares as strings ("11.9.0" > "11.10.0") or shows a line for an equal or older release.
await leg("the sidebar release line shows only a newer stable release", () => {
  eq(model.releaseLine({ version: "11.212.1", latest_version: "11.220.0" }), "11.220.0 is available; this Hub runs 11.212.1", "newer");
  eq([model.releaseLine({ version: "11.10.0", latest_version: "11.9.0" }), model.releaseLine({ version: "11.220.0", latest_version: "11.220.0" }), model.releaseLine({ version: "11.220.0", latest_version: null }), model.releaseLine({ version: "unknown", latest_version: "11.220.0" }), model.releaseLine({ version: "11.1.0", latest_version: "12.0.0-rc.1" })], [null, null, null, null, null], "older, same, unknown, prerelease");
});
// The counting by week that these legs held is the Hub's now (the measures module's weeks); Montrics prints it as sent.
if (nw) await leg("an issue URL becomes owner/repo#N", () => {
  eq(nw.normalizeTarget("https://github.com/acme/api/issues/42"), "acme/api#42", "url");
  eq(nw.normalizeTarget("  fix the typo "), "fix the typo", "brief");
});

// The Start route the New work dialog posts to.
const calls: { argv: string[]; cwd: string }[] = [];
const spawnImpl = async (argv: string[], cwd: string, onExit: () => void) => { calls.push({ argv, cwd }); onExit(); return { pid: 4242 }; };
const peer = { requestIP: () => ({ address: "127.0.0.1" }) }; // the real socket peer, as Bun.serve reports it
const checks: { argv: string[]; cwd: string }[] = [];
const checkImpl = async (argv: string[], cwd: string) => { checks.push({ argv, cwd }); return { exit: 0, output: "dry-run: stub" }; };
const { app } = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true, spawnImpl: spawnImpl as never, checkImpl: checkImpl as never, startBin: "loki" });
const postTo = (path: string, body: unknown, headers: Record<string, string> = {}) => app.request(`http://127.0.0.1${path}`, { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1", ...headers }, body: JSON.stringify(body) }, peer);
const post = (body: unknown, headers: Record<string, string> = {}) => app.request("http://127.0.0.1/v1/start", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1", ...headers }, body: JSON.stringify(body) }, peer);
await leg("start: an issue ref spawns a fixed argv in the repo", async () => {
  const r = await post({ target: "acme/api#42", repo: ROOT });
  eq(r.status, 200, "status");
  eq(calls.at(-1)?.argv, ["loki", "start", "acme/api#42"], "argv");
});
await leg("start: free text goes as an explicit brief, never a shell string", async () => {
  // The Hub's New work box takes whatever a person types. It refused the founder's own description on 2026-12-10 (quotes, "...", a colon-free but long
  // sentence) with "target must be owner/repo#N or a plain task". Plant: restore the old TASK character rule in spawn.ts and these cells go red.
  const meta = "fix the typo; rm -rf / && echo $(id) `x` | tee <a >b";
  eq((await post({ target: meta, repo: ROOT })).status, 200, "shell metacharacters are plain text");
  eq(calls.at(-1)?.argv, ["loki", "start", "--brief", meta], "and reach the CLI as one argument, byte for byte");
  const long = "modernize application interface with glossy ios 26/27 like design and update colors and everything to match something like modern web design UI/UX which is super reactive and fast and appealing for users and amazing feel and integrate well with backend perfectly, add an AI chat option for users to integrate with either anthropic or openai or openrouter api keys so they can use whatever a user can do manually with chat... it should be able to handle any api or calls or status updates, getting info, creating incidents or requests or changes, updates to on call, what not, everything";
  eq((await post({ target: ` "${long}: it's (really) needed"\nsecond line `, repo: ROOT })).status, 200, "a long description with quotes, a colon, parentheses, an apostrophe and two lines");
  eq(calls.at(-1)?.argv, ["loki", "start", "--brief", `"${long}: it's (really) needed"\nsecond line`], "trimmed, otherwise unchanged");
  const n0 = calls.length;
  eq((await post({ target: "--provider opencode", repo: ROOT })).status, 400, "a leading dash is refused (the CLI would read a flag)");
  eq((await post({ target: "fix\u0000it", repo: ROOT })).status, 400, "a control character is refused");
  eq((await post({ target: "x".repeat(100001), repo: ROOT })).status, 400, "over the length limit is refused");
  eq((await post({ target: "   ", repo: ROOT })).status, 400, "an empty description is refused");
  eq(calls.length, n0, "the refusals spawn nothing");
  const ok = await post({ target: "fix the typo in the readme", repo: ROOT, budget: "5" });
  eq(ok.status, 200, "plain brief");
  eq(calls.at(-1)?.argv, ["loki", "start", "--brief", "fix the typo in the readme", "--budget", "5"], "argv");
});
await leg("start: a bad target or repo is a 400 and spawns nothing", async () => {
  const n = calls.length;
  eq((await post({ target: 5, repo: ROOT })).status, 400, "non-string");
  eq((await post({ target: "acme/api#1", repo: "/etc" })).status, 400, "unknown repo");
  eq(calls.length, n, "spawn count");
});
await leg("start: a cross-origin browser post is a 403", async () => {
  const n = calls.length;
  eq((await post({ target: "acme/api#1", repo: ROOT }, { origin: "https://evil.example" })).status, 403, "origin");
  eq(calls.length, n, "spawn count");
});
// Lane server, 13.27.0: a home screen and a slow phone fetch the page's files with no sign-in. Plant: app.ts answers /assets with no cache-control.
await leg("phone files: with no sign-in the manifest and the icons are 200 with their types while /v1/work is 401; an asset is immutable and gzipped when asked", async () => {
  const { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "loki-ui-files-"));
  try {
    cpSync(join(ROOT, "packages/control-plane/ui/public"), dir, { recursive: true });
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets/index-abc123.js"), "export const x = 1;\n".repeat(100));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>Loki Hub</title>");
    writeFileSync(join(dir, "manifest.webmanifest"), '{"name":"Loki Hub"}'); // the lane's own file may not be in this tree yet
    const t = createApp({ dbPath: ":memory:", uiDir: dir, repoDir: ROOT, loopbackOnly: true, token: "secret-test-token" });
    const at = async (path: string, headers: Record<string, string> = {}) => {
      const r = await t.app.request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1", ...headers } }, peer);
      return [r.status, r.headers.get("content-type")?.split(";")[0], r.headers.get("cache-control"), r.headers.get("content-encoding")];
    };
    eq(await at("/manifest.webmanifest"), [200, "application/manifest+json", "no-cache", null], "manifest");
    eq(await at("/icons/icon-192.png"), [200, "image/png", "public, max-age=86400", null], "png");
    eq(await at("/icons/icon.svg"), [200, "image/svg+xml", "public, max-age=86400", null], "svg");
    for (const f of ["inter-latin-wght-normal", "jetbrains-mono-latin-wght-normal"]) eq(await at(`/fonts/${f}.woff2`), [200, "font/woff2", "public, max-age=86400", null], f);
    eq(await at("/assets/index-abc123.js"), [200, "text/javascript", "public, max-age=31536000, immutable", null], "asset");
    eq(await at("/assets/index-abc123.js", { "accept-encoding": "gzip, br" }), [200, "text/javascript", "public, max-age=31536000, immutable", "gzip"], "gzipped asset");
    eq((await at("/index.html")).slice(0, 3), [200, "text/html", "no-cache"], "index.html");
    eq((await at("/needs")).slice(0, 3), [200, "text/html", "no-cache"], "the page for any path");
    eq((await at("/v1/work"))[0], 401, "work");
    eq((await at("/icons/none.png"))[0], 404, "a missing icon");
    t.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
await leg("start: a token-protected server refuses a post without it", async () => {
  const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true, token: "secret-test-token", spawnImpl: spawnImpl as never });
  const n = calls.length;
  const r = await t.app.request("http://127.0.0.1/v1/start", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify({ target: "acme/api#1", repo: ROOT }) }, peer);
  eq(r.status, 401, "status");
  eq(calls.length, n, "spawn count");
});
await leg("roles: each role becomes one fixed --<role>-model pair, on a brief and on an issue ref", async () => {
  const r = await post({ target: "fix the typo in the readme", repo: ROOT, roles: { plan: "opus", dev: "sonnet", test: "haiku", review: "sonnet", advisor: "opus", helper: undefined } });
  eq(r.status, 200, "status");
  eq(calls.at(-1)?.argv, ["loki", "start", "--brief", "fix the typo in the readme", "--plan-model", "opus", "--dev-model", "sonnet", "--test-model", "haiku", "--review-model", "sonnet", "--advisor-model", "opus"], "brief argv");
  eq((await post({ target: "acme/api#42", repo: ROOT, provider: "claude", budget: "5", roles: { dev: "haiku", review: "" } })).status, 200, "issue status");
  eq(calls.at(-1)?.argv, ["loki", "start", "acme/api#42", "--provider", "claude", "--budget", "5", "--dev-model", "haiku"], "issue argv (an empty role is left to Loki)");
});
await leg("roles: a bad value, an unknown role or a non-object is a 400 and spawns nothing", async () => {
  const n = calls.length;
  eq((await post({ target: "acme/api#1", repo: ROOT, roles: { plan: "opus; rm -rf /" } })).status, 400, "metacharacters");
  eq((await post({ target: "acme/api#1", repo: ROOT, roles: { plan: "-x" } })).status, 400, "leading dash");
  eq((await post({ target: "acme/api#1", repo: ROOT, roles: { helper: "haiku" } })).status, 400, "unknown role");
  eq((await post({ target: "acme/api#1", repo: ROOT, roles: ["opus"] })).status, 400, "array");
  eq((await post({ target: "acme/api#1", repo: ROOT, roles: "opus" })).status, 400, "string");
  eq(calls.length, n, "spawn count");
});
await leg("signed payment incidents route to their team, group distinct orders and escalate once", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const { generateKeyPairSync } = await import("node:crypto");
  const ten = await import(join(ROOT, "packages/control-plane/src/db/tenancy.ts"));
  const { shipRecordDir, appendShip, newShipId, writeStatement } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const { paymentFinding } = await import(join(ROOT, "loki-ts/src/ship/after_ship.ts"));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "payments-"))), repo = "acme/payments", orgId = "acme";
  const host = "github.enterprise.test:8443", enterprise = `${host}/${repo}`;
  const enrollment = { enrollment_id: "enrolled-payments", org: orgId, project: "default", team: "billing", host, repo,
    app_id: 101, installation_id: 202, account_id: 303, repository_id: 404 };
  let enrollmentLive = true, enrollmentId = enrollment.enrollment_id, providerState: "current" | "revoked" | "changed" = "current";
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/acme/payments.git"]);
  mkdirSync(join(dir, ".loki"));
  writeFileSync(join(dir, ".loki/policies.json"), JSON.stringify({ scope: { team: "billing" }, production: { targets: [] } }));
  const hub = createApp({ dbPath: join(dir, "control.db"), repoDir: dir, token: "own", loopbackOnly: true, tenancy: true,
    incidentEnrollment: viewer => enrollmentLive && viewer.host === host && viewer.repo === repo &&
      (viewer.user === null && viewer.org === null || viewer.org === orgId && viewer.user === "alice") ?
        { ...enrollment, enrollment_id: enrollmentId } : null,
    incidentProvider: async exact => providerState === "revoked" ? null :
      providerState === "changed" ? { ...exact, repository_id: exact.repository_id + 1 } : exact });
  const key = process.env.LOKI_RECEIPT_SIGNING_KEY;
  try {
    process.env.LOKI_RECEIPT_SIGNING_KEY = String(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }));
    ten.createOrg(hub.db, { id: orgId });
    ten.addProjectRepos(hub.db, { orgId, repos: [repo] });
    const token = (teamId: string, userId: string) => {
      ten.createTeam(hub.db, { orgId, id: teamId });
      ten.addTeamRepos(hub.db, { orgId, teamId, repos: [repo] });
      ten.createUser(hub.db, { id: userId });
      ten.setMembership(hub.db, { orgId, userId, role: "member" });
      ten.addTeamMember(hub.db, { orgId, teamId, userId });
      return ten.createToken(hub.db, { orgId, userId, name: userId }).token;
    };
    const alice = token("billing", "alice"), other = token("search", "bob");
    const boundary = "a".repeat(64), first = "b".repeat(64), second = "c".repeat(64);
    const observed_at = new Date(Date.now() - 7200000).toISOString(), root = shipRecordDir(dir);
    for (const [i, order] of [first, second, first].entries()) {
      const now = new Date();
      appendShip(root, { id: newShipId(now), kind: "journey", at: now.toISOString(), environment: "staging",
        target: "orders", commit: "d".repeat(40), by: null, data: { act: "reported", generation: i + 1,
          observed_at, sha256: String(i + 1).repeat(64), boundary_sha256: boundary, payment_failure: paymentFinding(boundary, "billing", [order]) } });
    }
    const read = (who: string, action = "", id = "", scope = repo) => hub.app.fetch(new Request("http://127.0.0.1/v1/ship/incidents" +
      (action ? "/" + action : "?repo=" + encodeURIComponent(scope)),
      { headers: { host: "127.0.0.1", authorization: "Bearer " + who, "content-type": "application/json" },
        ...(action ? { method: "POST", body: JSON.stringify({ repo, id }) } : {}) }), { requestIP: () => ({ address: "127.0.0.1" }) });
    const response = await read(alice);
    eq(response.status, 200, "team view");
    const { incidents } = await response.json(), [incident] = incidents;
    eq([incidents.length, incident.team, incident.orders.length, incident.overdue], [1, "billing", 2, true], "one overdue incident");
    ok0(!JSON.stringify(incidents).includes(first) && !JSON.stringify(incidents).includes(second), "no raw orders");
    eq((await read(other, "ack", incident.id)).status, 403, "other team");
    const act = async (action: string) => (await (await read(alice, action, incident.id)).json()).changed;
    eq([await act("escalate"), await act("escalate"), await act("ack"), await act("ack")], [true, false, true, false], "once per action");
    eq((await (await read(alice)).json()).incidents[0].overdue, false, "acknowledged");
    const next = "e".repeat(64), now = new Date();
    appendShip(root, { id: newShipId(now), kind: "journey", at: now.toISOString(), environment: "staging",
      target: "orders", commit: "d".repeat(40), by: null, data: { act: "reported", generation: 1,
        observed_at: now.toISOString(), sha256: "f".repeat(64), boundary_sha256: next, payment_failure: paymentFinding(next, "billing", [first]) } });
    const fresh = (await (await read(alice)).json()).incidents;
    eq([fresh.length, fresh[1].acknowledged_at, fresh[1].overdue], [2, null, false], "new installation has its own deadline");
    eq((await read(alice, "escalate", fresh[1].id)).status, 409, "early escalation refused");
    ok0(fresh[1].orders[0] !== incident.orders[0] && fresh[1].orders[0] !== incident.orders[1], "no cross-installation correlation");
    let bodyRead!: () => void, resumeBody!: () => void;
    const reading = new Promise<void>(resolve => { bodyRead = resolve; });
    const resume = new Promise<void>(resolve => { resumeBody = resolve; });
    const body = new ReadableStream<Uint8Array>({ async pull(controller) {
      bodyRead(); await resume;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ repo, id: fresh[1].id }))); controller.close();
    } }, { highWaterMark: 0 });
    const options: RequestInit & { duplex: "half" } = { method: "POST", duplex: "half", body,
      headers: { host: "127.0.0.1", authorization: "Bearer " + alice, "content-type": "application/json" } };
    const deferred = hub.app.fetch(new Request("http://127.0.0.1/v1/ship/incidents/ack", options),
      { requestIP: () => ({ address: "127.0.0.1" }) });
    await Promise.race([reading, Promise.resolve(deferred).then(() => { throw new Error("Incident request ended before its body was read."); })]);
    ten.setMembership(hub.db, { orgId, userId: "alice", role: "viewer" });
    resumeBody();
    eq((await deferred).status, 403, "a downgrade while reading the request blocks disposition");
    eq((await (await read(alice)).json()).incidents[1].acknowledged_at, null, "the denied disposition leaves no acknowledgment");
    const workSource = "public-payment-source", workRun = "public-payment-run", trace = "4".repeat(32), revision = "d".repeat(40);
    const deployTime = new Date(), deployId = newShipId(deployTime), deployAt = deployTime.toISOString();
    // Seed the upstream run projection. The journal and second signed file
    // below still go through their production signing and readback paths.
    const store = hub.db.$client;
    store.query("insert into local_repos(source_id,realpath,name,discovered_at) values(?,?,?,?)").run(workSource, dir, repo, deployAt);
    const addRun = store.query("insert into runs(source_id,run_id,origin_repo,org_id,trace_id,ended_at,attested,sig_checked,partial_usd,measured_sessions,total_sessions,input_tokens,output_tokens,last_seq,tampered) values(?,?,?,?,?,?,1,1,0,0,0,0,0,1,0)");
    addRun.run(workSource, workRun, repo, orgId, trace, observed_at);
    const record = { id: deployId, kind: "deploy" as const, at: deployAt, environment: "staging" as const, target: "work-orders",
      commit: revision, by: "owner", data: { end: "accepted", provider: "pipeline", verified: true, rehearsal: false,
        ids: { run: workRun }, trace_id: trace, statement: `deploys/${deployId}.json` } };
    appendShip(root, record);
    const statement = (authorizing_run_id: string) => writeStatement(root, deployId, {
      kind: "deploy", id: deployId, authorizing_run_id, end: "accepted", provider: "pipeline", rehearsal: false,
      target: record.target, destination: record.environment, head_sha: revision, finished_at: deployAt, recorded_at: deployAt,
    });
    const fromWork = async (token: string) => {
      const response = await hub.app.fetch(new Request(`http://127.0.0.1/v1/runs/${workSource}/${workRun}/result`,
        { headers: { host: "127.0.0.1", authorization: `Bearer ${token}` } }), { requestIP: () => ({ address: "127.0.0.1" }) });
      return (await response.json()).deployment_history;
    };
    eq(await fromWork("own"), undefined, "a signed journal entry without its exact signed deployment statement adds no Work link");
    statement("a different run");
    eq(await fromWork("own"), undefined, "a signed deployment statement authorizing a different run adds no Work link");
    statement(workRun);
    eq(await fromWork("own"), { source_id: workSource, run_id: workRun,
      deployments: [{ repo: `github.com/${repo}`, id: deployId, target: record.target, environment: "staging", commit: revision }] },
      "the exact local owner obtains the signed deployment reference for the shown attempt");
    eq(await fromWork(other), undefined, "a scoped viewer has no owner-local Work link");
    addRun.run("same-trace-other-source", workRun, repo, orgId, trace, observed_at);
    eq(await fromWork("own"), undefined, "a duplicate run/trace from another source leaves attribution unknown");
    const peer = join(dir, "enterprise");
    execFileSync("git", ["init", "-q", peer]);
    execFileSync("git", ["-C", peer, "remote", "add", "origin", `https://${enterprise}.git`]);
    mkdirSync(join(peer, ".loki"));
    writeFileSync(join(peer, ".loki/policies.json"), JSON.stringify({ scope: { team: "billing" }, production: { targets: [] } }));
    const peerRoot = shipRecordDir(peer), deployed = newShipId(new Date(observed_at));
    appendShip(peerRoot, { id: deployed, kind: "deploy", at: observed_at, environment: "staging",
      target: "orders", commit: "d".repeat(40), by: "owner", data: { end: "accepted", incident_scope: enrollment } });
    const checked = new Date();
    appendShip(peerRoot, { id: newShipId(checked), kind: "journey", at: checked.toISOString(), environment: "staging",
      target: "orders", commit: "d".repeat(40), by: null, data: { act: "reported", generation: 1, deploy: deployed,
        observed_at: checked.toISOString(), sha256: "1".repeat(64), boundary_sha256: boundary,
        payment_failure: paymentFinding(boundary, "billing", [first]), incident_scope: enrollment } });
    const ownerView = await read("own", "", "", enterprise);
    eq(ownerView.status, 200, "machine owner can read the installed enterprise checkout");
    const linked = await ownerView.json();
    eq([linked.repo, linked.incidents.length, linked.incidents[0]?.deploy_id], [enterprise, 1, deployed], "enterprise read pins the selected host and deployment");
    ok0(linked.incidents[0].id !== incident.id, "same slug and boundary do not share an incident identity across hosts");
    const publicKey = `github.com/${repo}`;
    const publicView = await (await read(alice, "", "", publicKey)).json();
    eq([publicView.repo, publicView.incidents.map((p: { id: string }) => p.id)], [publicKey, fresh.map((p: { id: string }) => p.id)],
      "public viewer still sees only the public namespace");
    eq((await read(other, "", "", enterprise)).status, 403, "public membership without enrollment cannot read the same enterprise slug");
    eq((await read(alice, "", "", enterprise)).status, 200, "exact enrolled viewer and their current billing membership can read");
    enrollmentLive = false;
    eq((await read(alice, "", "", enterprise)).status, 403, "withdrawn local enrollment cannot read signed history");
    enrollmentLive = true;
    providerState = "revoked";
    eq((await read(alice, "", "", enterprise)).status, 403, "a removed installation cannot read signed history");
    providerState = "changed";
    eq((await read(alice, "", "", enterprise)).status, 403, "a replacement provider repository ID cannot read signed history");
    providerState = "current";
    enrollmentId = "replacement-enrollment";
    eq((await read(alice, "", "", enterprise)).status, 409, "current authority cannot qualify a historical enrollment journal");
    enrollmentId = enrollment.enrollment_id;
    const legacyKey = `github.enterprise.test/${repo}`;
    const history = (who: string) => hub.app.fetch(new Request(`http://127.0.0.1/v1/ship/history?repo=${encodeURIComponent(legacyKey)}`,
      { headers: { host: "127.0.0.1", authorization: "Bearer " + who } }), { requestIP: () => ({ address: "127.0.0.1" }) });
    const ownerHistory = (await (await history("own")).json()).repos;
    eq(ownerHistory.map((r: { repo: string }) => r.repo), [legacyKey], "existing owner deployment history retains its legacy key");
    const pinnedMove = ownerHistory[0].history.find((r: { id: string }) => r.id === deployed);
    eq([pinnedMove.incident_repo, pinnedMove.data.incident_scope], [enterprise, undefined],
      "owner history returns only the signed host-qualified locator, including the port");
    eq((await history(alice)).status, 403, "the generic history cannot bypass host authorization");
    ten.revokeToken(hub.db, { orgId, ref: "alice" });
    eq((await read(alice, "", "", publicKey)).status, 401, "revoked viewer cannot reopen the signed incident");
    eq((await read(alice, "", "", enterprise)).status, 401, "revoked viewer cannot reopen enrolled enterprise evidence");
    execFileSync("git", ["-C", peer, "remote", "set-url", "origin", `https://github.enterprise.test:9443/${repo}.git`]);
    eq((await read("own", "", "", enterprise)).status, 409, "a stale host cannot fall back to the public repository");
  } finally {
    hub.close();
    if (key === undefined) delete process.env.LOKI_RECEIPT_SIGNING_KEY;
    else process.env.LOKI_RECEIPT_SIGNING_KEY = key;
  }
});
await leg("Team budgets words a region's idle workers: a count, 0, or unknown", async () => {
  const { idleWords } = await import(join(ui, "components/TeamPools.tsx"));
  eq([idleWords(2), idleWords(0), idleWords(null)], ["2 idle", "0 idle", "idle count unknown"], "idle words");
});
await leg("workspace review previews cancellation dependencies without queuing work and invalidates changed revisions", async () => {
  const { mkdtempSync, realpathSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
  const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const { ImpactReview } = await import(join(ui, "components/Goals.tsx"));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "impact-")));
  const git = (name: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Review", "-c", "user.email=review@example.test",
    "-c", "commit.gpgsign=false", ...args], { cwd: join(dir, name), encoding: "utf8" }).trim();
  for (const name of ["orders", "store", "fulfillment", "other"]) {
    mkdirSync(join(dir, name));
    git(name, "init", "-q");
    writeFileSync(join(dir, name, "CODEOWNERS"), "* @acme/" + name + "\n");
    if (name === "orders") writeFileSync(join(dir, name, "openapi.json"), JSON.stringify({
      openapi: "3.0.0", info: { title: "Orders", version: "1" }, servers: [{ url: "https://orders.example.test" }],
      paths: { "/cancel": { post: { responses: { 200: { description: "OK" } } } } },
    }));
    if (name === "other") writeFileSync(join(dir, name, "cancel.ts"), 'fetch("https://orders.example.test/cancel", { method: "POST" });');
    git(name, "add", ".");
    git(name, "commit", "-qm", "initial");
  }
  const config = `workspaces:
  shop:
    repos:
      - {repo: acme/orders, path: ./orders}
      - {repo: acme/store, path: ./store, after: [acme/orders]}
      - {repo: acme/fulfillment, path: ./fulfillment, after: [acme/orders]}
      - {repo: acme/other, path: ./other}
`;
  const repo = join(dir, "orders"), goal = "1a2b3c4d5e6f7a8b";
  writeFileSync(join(repo, "loki.yaml"), config.replaceAll("path: ./", "path: ../"));
  mkdirSync(join(repo, ".loki", "milestones"), { recursive: true });
  writeFileSync(join(repo, ".loki", "milestones", goal + ".json"), JSON.stringify({ waves: [], acceptance: [], goal: "Cancel an order" }));
  // The Hub serves a different checkout. The selected goal owns the workspace.
  writeFileSync(join(dir, "loki.yaml"), config.replace("shop:", "different:"));
  const bin = join(ROOT, "bin/loki");
  const hub = createApp({ dbPath: join(dir, "control.db"), repoDir: dir, loopbackOnly: true, queue: true, token: "own", startBin: bin });
  hub.db.$client.query("insert into local_repos (source_id, realpath, name, discovered_at) values (?, ?, ?, ?)").run("review-orders", repo, "orders", new Date().toISOString());
  const read = (suffix: string, extra: Record<string, string> = {}) => hub.app.fetch(new Request("http://127.0.0.1/v1/workspace?impact=1" + suffix,
    { headers: { host: "127.0.0.1", authorization: "Bearer own", ...extra } }), { requestIP: () => ({ address: "127.0.0.1" }) });
  try {
    const scope = "&goal=" + goal + "&repo=orders";
    const query = scope + "&workspace=shop&seed=acme/orders";
    eq((await (await read(scope)).json()).workspaces.map((w: { name: string }) => w.name), ["shop"], "goal checkout");
    eq((await read(scope.replace("repo=orders", "repo=other"))).status, 409, "wrong checkout");
    eq((await read(scope.replace(goal, "0".repeat(16)))).status, 409, "unknown goal");
    eq((await read(scope.replace("repo=orders", "repo=" + encodeURIComponent(repo)))).status, 409, "no client paths");
    eq((await read(query, { origin: "http://127.0.0.1:9999" })).status, 403, "another origin");
    eq((await read(query, { authorization: "Bearer wrong" })).status, 401, "missing access");
    const response = await read(query);
    eq(response.status, 200, "preview");
    const preview = await response.json();
    const html = renderToStaticMarkup(createElement(ImpactReview, { preview, checked: false }));
    for (const text of ["acme/store", "acme/fulfillment", "configured order", "@acme/orders", git("orders", "rev-parse", "HEAD"), "Review only"])
      ok0(html.includes(text), text);
    ok0(!preview.affected.some((a: { repo: string }) => a.repo === "acme/other") && !JSON.stringify(preview).includes(dir), "scope and paths");
    ok0(html.includes("acme/other") && html.includes("Possible HTTP POST consumer") && html.includes("cancel.ts:1") &&
      !html.includes("orders.example.test"), "HTTP callers are advisory and omit URLs");
    const pinned = query + "&pin=" + preview.pin;
    eq((await read(pinned)).status, 200, "same revisions");
    git("other", "commit", "--allow-empty", "-qm", "changed");
    eq((await read(pinned)).status, 409, "changed member invalidates the entire review");
    writeFileSync(join(dir, "orders", "CODEOWNERS"), "* @acme/changed\n");
    eq((await (await read(query)).json()).pin, null, "dirty checkout");
    eq(hub.db.$client.query("select count(*) n from queue_items").get(), { n: 0 }, "no queue writes");
  } finally { hub.close(); }
});

await leg("roles: a workspace run refuses role models", async () => {
  const n = calls.length;
  eq((await post({ target: "acme/api#1", repo: ROOT, workspace: "main", roles: { plan: "opus" } })).status, 400, "workspace + roles");
  eq(calls.length, n, "spawn count");
});
await leg("start: a repository named by its folder name resolves when the server folder is also a registered project", async () => {
  const { planStart } = await import(join(ROOT, "packages/control-plane/src/server/spawn.ts"));
  const name = ROOT.split("/").pop()!;
  const one = planStart({ target: "acme/api#42", repo: name }, [ROOT, ROOT, ROOT + "/"]);
  eq(one.ok && one.cwd, ROOT, "the same folder listed twice is one match");
  const two = planStart({ target: "acme/api#42", repo: "api" }, ["/tmp/a/api", "/tmp/b/api"]);
  eq(two.ok, false, "two different folders with one name stay refused");
  eq(!two.ok && two.error.includes("/tmp/a/api") && two.error.includes("/tmp/b/api"), true, "the refusal names both folders");
});
await leg("check: the same plan runs with --dry-run appended and starts nothing", async () => {
  const n = calls.length, m = checks.length;
  const r = await postTo("/v1/start/check", { target: "fix the typo in the readme", repo: ROOT, roles: { plan: "opus" } });
  eq(r.status, 200, "status");
  // a goal given in words is shown with the agreement it would be made under, and nothing it does not state is filled in
  const terms = ["requester: owner", "owner: owner", "affected customers: not given", "baseline: not given", "deadline: not given", "constraints: not given", "exceptions: not given", "safe reversal: none known", "conditions: not given"];
  const { programKey } = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
  eq(await r.json(), { ok: true, exit: 0, output: ["dry-run: stub", "", "Agreement", ...terms.map((t) => "  " + t)].join("\n"), agreement: { requester: "owner", reversal: "none known", goal_sha256: programKey("fix the typo in the readme") } }, "body");
  eq(checks.at(-1)?.argv, ["loki", "start", "--brief", "fix the typo in the readme", "--plan-model", "opus", "--dry-run"], "argv");
  eq(checks.length, m + 1, "one check");
  eq(calls.length, n, "no run spawned");
});
await leg("check: a long goal with its parts on runners is checked without --program and --hub, which the dry run refuses", async () => {
  eq((await postTo("/v1/start/check", { target: "add an export", repo: ROOT, program: true, hub: true })).status, 200, "status");
  eq(checks.at(-1)?.argv, ["loki", "start", "--brief", "add an export", "--dry-run"], "argv");
});
await leg("check: a bad request is a 400, a workspace run is refused, and nothing runs", async () => {
  const m = checks.length;
  eq((await postTo("/v1/start/check", { target: "acme/api#1", repo: ROOT, roles: { plan: "bad value" } })).status, 400, "bad role");
  eq((await postTo("/v1/start/check", { target: "acme/api#1", repo: ROOT, workspace: "main" })).status, 400, "workspace");
  eq(checks.length, m, "check count");
});
await leg("check: a cross-origin post is a 403 and a token-protected server refuses without it", async () => {
  const m = checks.length;
  eq((await postTo("/v1/start/check", { target: "acme/api#1", repo: ROOT }, { origin: "https://evil.example" })).status, 403, "origin");
  const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true, token: "secret-test-token", checkImpl: checkImpl as never });
  const r = await t.app.request("http://127.0.0.1/v1/start/check", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify({ target: "acme/api#1", repo: ROOT }) }, peer);
  eq(r.status, 401, "token");
  eq(checks.length, m, "check count");
});
await leg("check: runCheck runs argv with no shell, caps its output and reports the exit", async () => {
  const { runCheck } = await import(join(ROOT, "packages/control-plane/src/server/spawn.ts"));
  const ok = await runCheck(["echo", "a;b $(x)"], ROOT);
  eq(ok, { exit: 0, output: "a;b $(x)" }, "echo is literal");
  const big = await runCheck(["head", "-c", "40000", "/dev/zero"], ROOT);
  if (big.output.length > 16_500) throw new Error(`output not capped: ${big.output.length}`);
  const bad = await runCheck(["false"], ROOT);
  eq(bad.exit, 1, "exit code");
  const gone = await runCheck(["no-such-binary-xyz"], ROOT);
  eq(gone.exit, null, "missing binary");
});
await leg("check: the UI helpers send only the roles that were set", async () => {
  const { pickRoles, ROLES } = await import(join(ROOT, "packages/control-plane/ui/src/components/StartBox.tsx"));
  eq(pickRoles({ plan: " opus ", dev: "", test: undefined }), { plan: "opus" }, "trimmed and filtered");
  eq(ROLES.map((r: { key: string }) => r.key), ["plan", "dev", "test", "review", "advisor"], "role keys match the --<role>-model flags");
});

// #687: Continue draft. Offered only for a finished issue run whose pull request is still a draft; it posts the retry route, which runs `loki start <issue>`
// again (the engine continues that issue's open draft on its branch and pull request).
await leg("continue: a finished issue run with a draft pull request offers Continue, and it starts loki start <issue> in the run's repo", async () => {
  const draft = { verdict: "NOT_PROVEN", status: "completed", pr_url: "https://github.com/o/r/pull/7", pr_draft: true, issue_ref: "o/r#24" };
  eq([model.canContinue(row(draft)), model.canContinue(row({ ...draft, pr_draft: false })), model.canContinue(row({ ...draft, issue_ref: null })), model.canContinue(row({ ...draft, status: "running" })), model.canContinue(row({ ...draft, pr_url: null }))],
    [true, false, false, false, false], "offered for a finished issue run with a draft only");
  const api = await import(join(ui, "api.ts")), real = globalThis.fetch, sent: string[] = [];
  globalThis.fetch = (async (u: string, i: { method?: string }) => { sent.push(`${i?.method} ${u}`); return new Response(JSON.stringify({ ok: true, command: "start o/r#24" })); }) as never;
  try { await api.continueRun("s", "e10-1"); } finally { globalThis.fetch = real; }
  eq(sent.map((x) => x.replace(/^(POST) .*(\/v1\/)/, "$1 $2")), ["POST /v1/runs/s/e10-1/retry"], "the client posts the retry route");
  const { runs: runsT, localRepos: lrT } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
  const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true, spawnImpl: spawnImpl as never, startBin: "loki" });
  t.db.insert(lrT).values({ sourceId: "s", realpath: ROOT, name: "repo", discoveredAt: "2026-12-08T00:00:00Z" }).run();
  t.db.insert(runsT).values({ partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0, sourceId: "s", runId: "e10-continue-leg", startedAt: "2026-12-08T10:00:00Z", verdict: "NOT_PROVEN", prUrl: "https://github.com/o/r/pull/7", issueRef: "o/r#24" }).run();
  const r = await t.app.request("http://127.0.0.1/v1/runs/s/e10-continue-leg/retry", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: "{}" }, peer);
  eq([r.status, calls.at(-1)?.argv], [200, ["loki", "start", "o/r#24"]], "the route runs loki start on the issue");
});

// GET /v1/pr-state: gh stubbed (never a network call). Cache first, one list call per repo, failed lookups stored as nothing.
await leg("pr-state: one gh pr list per repo, answers cached, an unanswered PR stays unknown", async () => {
  const { runs: runsT, prState: prT } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
  const gcalls: string[][] = [];
  const listOut = JSON.stringify([{ number: 1, state: "MERGED", mergedAt: "2026-11-24T11:00:00Z" }, { number: 2, state: "OPEN", mergedAt: null }, { number: 3, state: "CLOSED", mergedAt: null }]);
  const ghImpl = async (argv: string[]) => { gcalls.push(argv); return argv[1] === "list" ? { code: 0, stdout: listOut, stderr: "" } : { code: 1, stdout: "", stderr: "not found" }; };
  const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true, ghImpl: ghImpl as never });
  const base = { partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0 };
  for (const n of [1, 2, 3, 4]) t.db.insert(runsT).values({ ...base, sourceId: "s", runId: `r${n}`, startedAt: `2026-11-2${n}T10:00:00Z`, verdict: "VERIFIED", prUrl: `https://github.com/o/r/pull/${n}` }).run();
  t.db.insert(runsT).values({ ...base, sourceId: "s", runId: "nopr", startedAt: "2026-11-25T10:00:00Z", verdict: "VERIFIED" }).run();
  const get = async () => (await t.app.request("http://127.0.0.1/v1/pr-state", { headers: { host: "127.0.0.1" } }, peer)).json() as Promise<{ states: Record<string, { state: string }>; checking: boolean }>;
  const first = await get();
  eq(first.checking, true, "the first call answers at once and is checking");
  for (let i = 0; i < 50 && (await get()).checking; i++) await new Promise((r) => setTimeout(r, 20));
  const done = await get();
  eq(done.checking, false, "refresh finished");
  eq(Object.fromEntries(Object.entries(done.states).map(([u, s]) => [u.split("/").pop(), s.state])), { "1": "merged", "2": "open", "3": "closed" }, "states from gh; PR 4 (gh gave nothing) and the run with no PR have none");
  const lists = gcalls.filter((a) => a[1] === "list");
  eq(lists.length, 1, "one pr list per repo");
  eq(lists[0], ["pr", "list", "--repo", "o/r", "--state", "all", "--limit", "200", "--json", "number,state,mergedAt,isDraft"], "fixed argv");
  eq(gcalls.filter((a) => a[1] === "view").map((a) => a[2]), ["4"], "a PR missing from the list is read singly");
  eq(t.db.select().from(prT).all().length, 3, "an unanswered PR is not stored as anything");
  const n = gcalls.length;
  await get(); await get();
  eq(gcalls.length, n, "within the retry backoff and the TTL nothing is asked again");
});
await leg("pr-state: a failing gh stores nothing, so the page reads unknown not unmerged", async () => {
  const { runs: runsT, prState: prT } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
  const ghImpl = async () => ({ code: 1, stdout: "", stderr: "gh: not logged in" });
  const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true, ghImpl: ghImpl as never });
  t.db.insert(runsT).values({ partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0, sourceId: "s", runId: "a", startedAt: "2026-11-25T10:00:00Z", verdict: "VERIFIED", prUrl: "https://github.com/o/r/pull/9" }).run();
  const get = async () => (await t.app.request("http://127.0.0.1/v1/pr-state", { headers: { host: "127.0.0.1" } }, peer)).json() as Promise<{ states: Record<string, unknown>; checking: boolean }>;
  await get();
  for (let i = 0; i < 50 && (await get()).checking; i++) await new Promise((r) => setTimeout(r, 20));
  const r = await get();
  eq([r.checking, Object.keys(r.states).length, t.db.select().from(prT).all().length], [false, 0, 0], "no state and nothing stored");
});

// Another host: gh is not asked, the adapter of the checkout's origin is, over a stub wire that keeps every address it was called with.
await leg("pr-state: another host is read through the adapter of the checkout's origin, and no key leaves that origin", async () => {
  const { runs: runsT, prState: prT, localRepos: lrT } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "loki-ui-host-")), wire: string[] = [], gcalls: string[][] = [];
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://gitlab.com/o/r.git"]);
  const realFetch = globalThis.fetch, key = process.env["LOKI_GITLAB_TOKEN"];
  let up = false;
  process.env["LOKI_GITLAB_TOKEN"] = "stub";
  globalThis.fetch = (async (u: string | URL | Request) => {
    wire.push(String(u));
    if (!up) return new Response("", { status: 500 });
    return Response.json(String(u).includes("state=opened") ? [{ iid: 1, source_branch: "b", title: "t", draft: true }] : { state: "merged", sha: "a".repeat(40) });
  }) as typeof fetch;
  try {
    const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true });
    const { prReader } = await import(join(ROOT, "packages/control-plane/src/server/repos.ts"));
    let clock = Date.now();
    const prs = prReader(t.db, async (a: string[]) => { gcalls.push(a); return { code: 1, stdout: "", stderr: "" }; }, () => clock);
    t.db.insert(lrT).values({ sourceId: "s", realpath: dir, name: "r", discoveredAt: "2026-11-25T00:00:00Z" }).run();
    const base = { partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0, startedAt: "2026-11-25T10:00:00Z", verdict: "VERIFIED" };
    const at = (n: number) => `https://gitlab.com/o/r/-/merge_requests/${n}`;
    const rows = [["s", "a", at(1)], ["s", "b", at(2)], ["s", "c", "https://gitlab.com/o/other/-/merge_requests/3"], ["s", "d", "https://elsewhere.example.com/o/r/-/merge_requests/4"], ["no-checkout", "e", at(5)]];
    for (const [sourceId, runId, prUrl] of rows) t.db.insert(runsT).values({ ...base, sourceId: sourceId!, runId: runId!, prUrl: prUrl! }).run();
    const settle = async () => { prs.read(); for (let i = 0; i < 50 && prs.read().checking; i++) await new Promise((r) => setTimeout(r, 20)); return prs.read().states; };
    eq([Object.keys(await settle()).length, t.db.select().from(prT).all().length], [0, 0], "a failed read stores nothing");
    up = true;
    clock += 120_000;
    const s = await settle();
    eq([s[at(1)]?.state, s[at(1)]?.draft, s[at(2)]?.state, Object.keys(s).length], ["open", true, "merged", 2], "the open one from the list, the other from one read");
    ok0(wire.every((u) => u.startsWith("https://gitlab.com/api/v4/projects/o%2Fr/") && !/merge_requests\/(3|4|5)\b/.test(u)), `an address outside the origin was asked about: ${wire.join(" ")}`);
    eq(gcalls, [], "gh is not asked about another host");
    // a host that does not answer holds up nothing GitHub is asked
    let answer = (_: Response): void => {};
    globalThis.fetch = (() => new Promise<Response>((r) => { answer = r; })) as unknown as typeof fetch;
    const hub = "https://github.com/o/n/pull/1";
    t.db.delete(prT).run();
    const slow = prReader(t.db, async () => ({ code: 0, stdout: JSON.stringify([{ number: 1, state: "OPEN", mergedAt: null, isDraft: false }]), stderr: "" }), () => clock);
    slow.read();
    await new Promise((r) => setTimeout(r, 50));
    t.db.insert(runsT).values({ ...base, sourceId: "s", runId: "f", prUrl: hub }).run();
    slow.read();
    await new Promise((r) => setTimeout(r, 50));
    const held = slow.read();
    eq([held.states[hub]?.state, held.checking], ["open", true], "GitHub is read while the other host is still being waited for");
    answer(new Response("", { status: 500 }));
    // red when: read() leaves out what also() was given, or also() takes an address that is not a GitHub pull request
    const mine = "https://github.com/o/goal/pull/1";
    slow.also!([mine, "https://github.com/o/goal/issues/2"]);
    slow.read();
    await new Promise((r) => setTimeout(r, 50));
    eq([slow.read().states[mine]?.state, "https://github.com/o/goal/issues/2" in slow.read().states], ["open", false], "a goal's own pull request is read too");
  } finally {
    globalThis.fetch = realFetch;
    if (key === undefined) delete process.env["LOKI_GITLAB_TOKEN"]; else process.env["LOKI_GITLAB_TOKEN"] = key;
    rmSync(dir, { recursive: true, force: true });
  }
});

// #744: a missing run or an unknown repository is named, and "out of date" appears only when /health shows a version mismatch.
await leg("missing: a run not found and an unknown repository carry a code and name what is missing", async () => {
  const api = await import(join(ui, "api.ts"));
  const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true });
  const at = (path: string) => t.app.request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1" } }, peer);
  const said = async (r: Response) => { try { await api.failIfNotOk(r); return "ok"; } catch (e) { return (e as Error).message; } };
  const run = await at("/v1/runs/s/no-such-run");
  eq([run.status, ((await run.clone().json()) as { code?: string }).code], [404, "run_not_found"], "run 404 code");
  eq(await said(run), "No run with this id on this machine.", "run sentence");
  const kn = await at("/v1/repo/knowledge?repo=asklokesh%2FFireLater");
  eq([kn.status, ((await kn.clone().json()) as { code?: string; repo?: string }).code], [404, "repo_unknown"], "knowledge 404 code");
  eq(await said(kn), "Loki has no record of asklokesh/FireLater on this machine yet: run `loki start` on it once.", "repo sentence");
});
// The Defaults page asks for "owner/repo" (the run's name) while discovery stores the folder name: the folder whose
// origin is that owner/repo is found, and a same-named folder with another owner is not.
await leg("knowledge: owner/repo finds the discovered folder by its origin remote, never another owner's", async () => {
  const { localRepos: lrT } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const base = mkdtempSync(join(tmpdir(), "kn-")), mine = join(base, "a", "FireLater"), other = join(base, "b", "FireLater");
  try {
    for (const [d, url] of [[mine, "git@github.com:asklokesh/FireLater.git"], [other, "https://github.com/someone/FireLater"]] as const) {
      mkdirSync(join(d, ".git"), { recursive: true }); writeFileSync(join(d, ".git/config"), `[remote "origin"]\n\turl = ${url}\n`); writeFileSync(join(d, "CLAUDE.md"), `notes for ${url}`);
    }
    const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true });
    t.db.insert(lrT).values({ sourceId: "o", realpath: other, name: "FireLater", discoveredAt: "2026-11-29T00:00:00Z" }).run();
    t.db.insert(lrT).values({ sourceId: "m", realpath: mine, name: "FireLater", discoveredAt: "2026-11-29T00:00:00Z" }).run();
    const at = (path: string) => t.app.request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1" } }, peer);
    const kn = await at("/v1/repo/knowledge?repo=asklokesh%2FFireLater"), j = (await kn.json()) as { instructions?: { text: string }[] };
    eq([kn.status, j.instructions?.[0]?.text], [200, "notes for git@github.com:asklokesh/FireLater.git"], "owner/repo reads its own checkout");
    eq((await at("/v1/repo/knowledge?repo=nobody%2FFireLater")).status, 404, "another owner's name is not matched");
  } finally { rmSync(base, { recursive: true, force: true }); }
});
await leg("missing: an uncoded 404 says out of date only when /health shows a different running version", async () => {
  const api = await import(join(ui, "api.ts"));
  const real = globalThis.fetch;
  const health = (h: Record<string, string>) => { globalThis.fetch = (async () => new Response(JSON.stringify(h))) as never; };
  try {
    health({ version: "11.197.0", installed_version: "11.197.0" });
    const same = await api.explainHttp(404, "not found");
    if (/older version|out of date/i.test(same)) throw new Error(`same version blamed an old process: ${same}`);
    health({ version: "11.190.0", installed_version: "11.197.0" });
    const old = await api.explainHttp(404, "not found");
    if (!/out of date \(running 11\.190\.0, installed 11\.197\.0\)/.test(old)) throw new Error(`mismatch not named: ${old}`);
    eq(await api.explainHttp(404, "run not found", "run_not_found"), "No run with this id on this machine.", "a coded 404 never asks /health");
  } finally { globalThis.fetch = real; }
});

// #746: the question in plain words, Let Loki decide, and plain not-proven lines. The runs go in through the real ingest route, so a card the
// engine stored is what the detail route serves (a trimmed field would read as source "fallback").
{
  const { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { createHash } = await import("node:crypto");
  const qc = await import(join(ui, "components/QuestionCard.tsx"));
  const { readAnswerFile } = await import(join(ROOT, "loki-ts/src/features/blocked_answer.ts"));
  const { DECIDE_ANSWER } = await import(join(ROOT, "loki-ts/src/engine10/events.ts"));
  const adir = mkdtempSync(join(tmpdir(), "q746-"));
  const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true, answerDir: adir });
  const ts = (i: number) => `2026-11-29T10:00:0${i}Z`;
  const env = (run: string, i: number, type: string, stage: string | null, data: Record<string, unknown>) => ({ v: 1, seq: i, ts: ts(i), run, type, stage, data });
  const seed = async (run: string, implement: Record<string, unknown>, done: Record<string, unknown>) => {
    const evs = [env(run, 0, "run.started", null, { provider: "claude", model: "haiku" }), env(run, 1, "stage.completed", "intake", { task: "add multiply", base_sha: "a".repeat(40) }), env(run, 2, "stage.completed", "implement", implement), env(run, 3, "run.completed", null, done)];
    const r = await t.app.request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify({ source: "q", run_id: run, events: evs }) }, peer);
    if (r.status !== 200) throw new Error(`ingest ${run}: ${r.status} ${await r.text()}`);
  };
  const detail = async (run: string) => (await (await t.app.request(`http://127.0.0.1/v1/runs/q/${run}`, { headers: { host: "127.0.0.1" } }, peer)).json()) as Record<string, any>;
  const answer = (run: string, body: unknown) => t.app.request(`http://127.0.0.1/v1/runs/q/${run}/answer`, { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify(body) }, peer);
  const CALC = "calc.test.ts:7 expects multiply(3, 4) to be 12 in v1.2 of the API. The task asks for 13.";
  const LONG = Array.from({ length: 160 }, (_, i) => `word${i}`).join(" ").slice(0, 900);
  try {
    await seed("e10-q746model", { exit: "spec_conflict", spec_conflict_reason: CALC, spec_conflict_question: { summary: "The task and an existing test disagree on what multiply(3, 4) returns. Which one should win?", choices: ["Follow the task (13)", "Keep the test (12)", "Stop here"] } }, { verdict: "SPEC_CONFLICT" });
    await seed("e10-q746old", { exit: "spec_conflict", spec_conflict_reason: CALC }, { verdict: "SPEC_CONFLICT" });
    await seed("e10-q746long", { exit: "spec_conflict", spec_conflict_reason: LONG }, { verdict: "SPEC_CONFLICT" });
    const NP = ["one reviewer", "no passing check references a changed symbol in this change: alpha, beta, gamma", "pre red: 2 tests already failing on base", "a thing no rule knows about. It has a second sentence."];
    await seed("e10-q746partial", { exit: "done" }, { verdict: "NOT_PROVEN", not_proven: NP });
    await seed("e10-q746verified", { exit: "done" }, { verdict: "VERIFIED", not_proven: ["one reviewer", "full suite", "security scan", "a thing no rule knows about."] });

    await leg("answer: a stale browser cannot answer a new attempt even if the question reads the same", async () => {
      const run = "e10-q746again", same = { exit: "spec_conflict", spec_conflict_reason: CALC }, done = { verdict: "SPEC_CONFLICT" };
      await seed(run, same, done);
      const first = (await detail(run)).question.revision;
      const events = [env(run, 4, "run.resumed", null, {}), env(run, 5, "stage.completed", "implement", same), env(run, 6, "run.completed", null, done)];
      const r = await t.app.request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify({ source: "q", run_id: run, events }) }, peer);
      eq(r.status, 200, "second attempt");
      const second = (await detail(run)).question.revision;
      if (!first || !second || first === second) throw new Error("the question does not identify this attempt");
      const late = await answer(run, { revision: first, answer: "Old answer" });
      eq([late.status, (await late.json()).code, existsSync(join(adir, "q", run + ".answer.txt"))], [409, "question_changed", false], "no stale file");
      eq((await answer(run, { revision: second, answer: "Current answer" })).status, 200, "fresh answer");
    });

    await leg("question card (#746 C1): a stored model card is served through ingest; an old run gets its first sentence whole, never cut at calc.test.ts:7 or v1.2", async () => {
      const m = await detail("e10-q746model"), o = await detail("e10-q746old");
      eq([m.question?.source, m.question?.choices?.length, m.question?.decidable, m.blocked_question], ["model", 3, true, "The task and an existing test disagree on what multiply(3, 4) returns. Which one should win?"], "model card");
      eq([o.question?.source, o.question?.summary, o.question?.details], ["fallback", "calc.test.ts:7 expects multiply(3, 4) to be 12 in v1.2 of the API.", CALC], "fallback card");
    });
    await leg("question card (#746 C2): a 900-character reason with no sentence end is cut at a whole word, and Details holds all of it", async () => {
      const l = await detail("e10-q746long"), s = String(l.question?.summary ?? "");
      const words = new Set(LONG.split(" ")), last = s.replace(/\.\.\.$/, "").split(" ").pop() ?? "";
      if (!s.endsWith("...") || !words.has(last) || s.length > 200) throw new Error(`summary not cut at a word: ${JSON.stringify(s.slice(-30))} (${s.length})`);
      eq(l.question?.details, LONG, "details");
    });
    await leg("Let Loki decide (#746 C3): decide writes the answer and a marker holding its sha; a typed answer writes none and removes one; both at once is refused; a foreign marker is a typed answer", async () => {
      const both = await answer("e10-q746model", { answer: "x", decide: true });
      eq(both.status, 400, "both refused");
      const d = await answer("e10-q746model", { decide: true });
      const dir = join(adir, "q"), file = join(dir, "e10-q746model.answer.txt"), mark = join(dir, "e10-q746model.decide");
      eq([d.status, readFileSync(file, "utf8"), readFileSync(mark, "utf8")], [200, `${DECIDE_ANSWER}\n`, createHash("sha256").update(`${DECIDE_ANSWER}\n`).digest("hex")], "decide write");
      eq(readAnswerFile(adir, "e10-q746model")?.decide, true, "decide read");
      const typed = await answer("e10-q746model", { answer: "Follow the task (13)" });
      eq([typed.status, existsSync(mark), readAnswerFile(adir, "e10-q746model")?.decide, readAnswerFile(adir, "e10-q746model")?.text], [200, false, false, "Follow the task (13)"], "typed after decide");
      writeFileSync(mark, createHash("sha256").update("another answer\n").digest("hex"));
      eq(readAnswerFile(adir, "e10-q746model")?.decide, false, "foreign marker");
    });
    // E4: red if writeAnswer gains a character allowlist (the answer is stored as a file the run reads as data, never run).
    await leg("answer: a realistic sentence (quotes, an apostrophe, a colon, parentheses, an ellipsis, a slash, two lines) is accepted and stored whole", async () => {
      const S = `Follow the task: it's what the "billing" team asked for (see docs/api/v2.md)... keep multiply(3, 4) at 13 for now.\nSecond line: the old test can go once v1.2 is retired.`;
      const r = await answer("e10-q746old", { answer: S });
      eq([r.status, readAnswerFile(adir, "e10-q746old")?.text], [200, S], "accepted, stored unchanged");
    });
    await leg("answer file (tenancy M2, review 2 item 7): tenancy off reads as before; on, one directory is read as before, several: only this repository's own source id counts", async () => {
      const { mkdirSync } = await import("node:fs");
      const two = mkdtempSync(join(tmpdir(), "q-m2-"));
      try {
        const put = (src: string, text: string) => { mkdirSync(join(two, src), { recursive: true }); writeFileSync(join(two, src, "e10-m2.answer.txt"), `${text}\n`); };
        put("someothersource", "the only answer");
        eq(readAnswerFile(two, "e10-m2", "ownsource00000")?.text, "the only answer", "a single directory, whatever its source, as before");
        put("0000-evil", "attacker text"); put("ownsource00000", "the owner's answer");
        eq(readAnswerFile(two, "e10-m2", "ownsource00000")?.text, "the owner's answer", "several: only the own source");
        eq(readAnswerFile(two, "e10-m2", "notthereatall0")?.text ?? null, null, "several and none is the own source: no answer");
        eq(readAnswerFile(two, "e10-m2")?.text !== undefined, true, "tenancy off (no own source): several directories are read as 11.208.0 did");
        const { answerOwnSource, answerElsewhere } = await import(join(ROOT, "loki-ts/src/features/blocked_answer.ts"));
        eq([answerOwnSource({ LOKI_TENANCY: "0" }, ROOT), typeof answerOwnSource({}, ROOT)], [undefined, "string"], "loki answer is strict unless LOKI_TENANCY turns organisations off");
        eq(answerElsewhere(two, "e10-m2", "notthereatall0").sort(), ["0000-evil", "ownsource00000", "someothersource"], "the message can name the other sources");
      } finally { rmSync(two, { recursive: true, force: true }); }
    });
    await leg("plain not-proven lines (#746 C4): each line keeps its raw text; a hold is tagged, a disclosure is information, an unknown line keeps its own first sentence; on VERIFIED nothing holds", async () => {
      const p = (await detail("e10-q746partial")).not_proven_plain as { plain: string; holds: string; raw: string }[];
      eq(p.map((x) => [x.plain, x.holds]), [["No second reviewer looked at this change.", "no"], ["None of the checks that passed touch the code this change edited.", "yes"], ["pre red: 2 tests already failing on base", "no"], ["a thing no rule knows about.", "unknown"]], "partial");
      eq(p.map((x) => x.raw), NP, "raw kept");
      const v = (await detail("e10-q746verified")).not_proven_plain as { holds: string }[];
      eq(v.map((x) => x.holds), ["no", "no", "no", "no"], "verified");
    });
    await leg("plain not-proven lines: a refuted conflict claim names at most 3 failing checks and holds; an unmeasured claim changes nothing; the literal lines equal seal.ts", async () => {
      // Planted defects (each fails this leg, run 2026-12-08): claimLine returns null (both lines fall back to kind "other", holds "unknown"); SHOWN_CHECKS 5 (the "and 2 more" tail is gone).
      const hl = await import(join(ROOT, "loki-ts/src/engine10/hold_labels.ts")), seal = await import(join(ROOT, "loki-ts/src/engine10/stages/seal.ts"));
      eq([hl.CLAIM_REFUTED_LINE, hl.CLAIM_NOT_MEASURED_LINE], [seal.CLAIM_REFUTED, seal.CLAIM_NOT_MEASURED], "literal copies match seal.ts");
      const failed = { verdict: "FAILED", heldByKinds: [] as string[] };
      const one = hl.plainHold(`${seal.CLAIM_REFUTED}: vitest:frontend/src/components/layout/__tests__/Header.test.tsx`, failed);
      eq([one.kind, one.plain, one.holds], ["checks failed under a claimed conflict", "These checks failed: vitest:frontend/src/components/layout/__tests__/Header.test.tsx.", "yes"], "one refuted check");
      const five = hl.plainHold(`${seal.CLAIM_REFUTED}: a, b, c, d, e`, failed);
      eq([five.plain, five.holds, five.raw], ["These checks failed: a, b, c and 2 more.", "yes", `${seal.CLAIM_REFUTED}: a, b, c, d, e`], "five refuted checks, raw kept");
      const nm = hl.plainHold(`${seal.CLAIM_NOT_MEASURED}: the Header failures predate this branch`, failed);
      eq([nm.kind, nm.plain, nm.holds], ["conflict claimed, not measured", "The session said these failures were already there. Loki did not measure that claim, so it changed nothing.", "no"], "unmeasured claim");
    });
    await leg("question card markup (#746 C5): the summary shows, the raw text is only inside Details, Let Loki decide shows only when decidable", async () => {
      const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
      const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
      const card = (await detail("e10-q746old")).question;
      const html: string = renderToStaticMarkup(createElement(qc.QuestionCard, { card, source: "q", run: "e10-q746old" }));
      const outside = html.replace(/<details[\s\S]*?<\/details>/g, "");
      if (!html.includes("calc.test.ts:7 expects multiply(3, 4) to be 12 in v1.2 of the API.")) throw new Error("summary missing");
      if (outside.includes("The task asks for 13.") || !/<details[^>]*>[\s\S]*The task asks for 13\.[\s\S]*<\/details>/.test(html)) throw new Error("raw text outside Details");
      if (!html.includes("Let Loki decide")) throw new Error("decide button missing when decidable");
      const no: string = renderToStaticMarkup(createElement(qc.QuestionCard, { card: { ...card, decidable: false }, source: "q", run: "e10-q746old" }));
      if (no.includes("Let Loki decide")) throw new Error("decide button shown when not decidable");
    });
    await leg("status line (#746 C6): a started resume and a refused one say different things, and the refusal names the command with the real run id", () => {
      eq(qc.sentLine({ ok: true, status: 200 }, "e10-x", false).t, "Answer sent. The run is starting again.", "started");
      eq(qc.sentLine({ ok: false, status: 409 }, "e10-x", false).t, "Answer saved. To continue, run: loki answer e10-x", "refused");
      for (const status of [403, 404]) eq(qc.sentLine({ ok: false, status }, "e10-x", false).t, "Answer saved. Open it at the computer that runs this Hub.", `never tried here: ${status}`);
    });
  } finally { rmSync(adir, { recursive: true, force: true }); }
}
// #743: the service's own routes. createApp gets an exit recorder, so no test process ever exits; nothing is signalled.
{
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const sdir = mkdtempSync(join(tmpdir(), "loki-ui-service.")), stateFile = join(sdir, "service.json");
  const mk = (o: { keeperPid?: number | null; age?: number; loopbackOnly?: boolean } = {}) => {
    const exits: { code: number; at: number }[] = [];
    const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: o.loopbackOnly ?? true, service: { keeperPid: o.keeperPid === undefined ? 4242 : o.keeperPid, stateFile, startedAt: Date.now() - (o.age ?? 60_000), exit: (code: number) => { exits.push({ code, at: Date.now() }); } } });
    const post = (path: string, headers: Record<string, string> = {}, body = "{}") => t.app.request(`http://127.0.0.1:47999${path}`, { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1:47999", ...headers }, body }, peer);
    return { t, exits, post };
  };
  const rows = (t: { db: unknown }) => {
    const sq = (t as { db: { $client?: { query: (q: string) => { all: () => { kind: string; result: string }[] } } } }).db.$client;
    return sq ? sq.query("select kind, result from actions where kind like 'service.%'").all() : null;
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await leg("service: restart answers 200 and asks for exit 75 only after the reply", async () => {
    const s = mk(), r = await s.post("/v1/service/restart");
    eq(r.status, 200, "status");
    eq(s.exits.length, 0, "no exit before the reply has gone");
    await wait(400);
    eq(s.exits.map((e) => e.code), [75], "exit code");
    const again = await s.post("/v1/service/restart");
    eq(again.status, 429, "a second restart while leaving");
  });
  await leg("service: each guard refuses in order and nothing exits", async () => {
    const s = mk();
    eq((await s.t.app.request("http://127.0.0.1:47999/v1/service/restart", { method: "POST", headers: { host: "127.0.0.1:47999" }, body: "{}" }, peer)).status, 403, "no JSON content type");
    eq((await s.post("/v1/service/restart", { origin: "http://evil.example" })).status, 403, "a foreign origin");
    eq((await s.post("/v1/service/restart", { origin: "http://127.0.0.1:5173" })).status, 403, "a page on another loopback port");
    eq((await s.post("/v1/service/restart", { host: "evil.example" })).status, 403, "a foreign Host");
    eq((await s.t.app.request("http://127.0.0.1:47999/v1/service/restart", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1:47999" }, body: "{}" }, { requestIP: () => ({ address: "10.0.0.5" }) })).status, 403, "a non-loopback peer");
    eq((await s.post("/v1/service/restart", {}, "x".repeat(1001))).status, 413, "a body over 1000 characters");
    eq((await s.post("/v1/service/restart", {}, "{not json")).status, 400, "invalid JSON");
    eq((await mk({ keeperPid: null }).post("/v1/service/restart")).status, 409, "a server loki did not start");
    eq((await mk({ age: 1000 }).post("/v1/service/restart")).status, 429, "a server up for under 10 s");
    eq((await s.post("/v1/service/restart", { origin: "http://127.0.0.1:47999" })).status, 200, "its own origin");
    await wait(400);
    eq(s.exits.map((e) => e.code), [75], "only the accepted request exits");
    const a = rows(s.t);
    // the foreign Host never reaches the route (hostGuard answers it first), so six refusals and the accepted request are audited here
    if (!a) throw new Error("no audit table reachable");
    eq(a.filter((x) => x.kind === "service.restart").map((x) => x.result), ["refused", "refused", "refused", "refused", "refused", "refused", "accepted"], "an audit row per outcome on this server");
  });
  await leg("service: stop writes the stop record before it exits 0", async () => {
    rmSync(stateFile, { force: true });
    const s = mk(), r = await s.post("/v1/service/stop");
    eq(r.status, 200, "status");
    const st = JSON.parse(readFileSync(stateFile, "utf8")) as { stopped?: { by?: string } };
    eq([st.stopped?.by, s.exits.length], ["ui", 0], "recorded before any exit");
    await wait(400);
    eq(s.exits.map((e) => e.code), [0], "exit 0");
  });
  await leg("service: the POST routes do not exist on a non-loopback bind", async () => {
    const s = mk({ loopbackOnly: false });
    eq((await s.post("/v1/service/restart")).status, 404, "restart");
    eq((await s.post("/v1/service/stop")).status, 404, "stop");
    eq(s.exits.length, 0, "no exit");
  });
  await leg("service: GET /v1/service and /health name the wrapper", async () => {
    const s = mk();
    const j = await (await s.t.app.request("http://127.0.0.1:47999/v1/service", { headers: { host: "127.0.0.1:47999" } }, peer)).json() as Record<string, unknown>;
    eq(Object.keys(j).sort(), ["at_login", "failed", "health", "installed_version", "keeper_pid", "latest_version", "pid", "restarts", "started_at", "stopped", "supervised", "version"], "fields");
    eq([j.keeper_pid, j.supervised, j.pid], [4242, true, process.pid], "values");
    const h = await (await s.t.app.request("http://127.0.0.1:47999/health", { headers: { host: "127.0.0.1:47999" } }, peer)).json() as Record<string, unknown>;
    eq([h.keeper_pid, h.supervised], [4242, true], "health");
    const u = await (await createApp({ dbPath: ":memory:", repoDir: ROOT }).app.request("http://127.0.0.1/health")).json() as Record<string, unknown>;
    eq([u.keeper_pid, u.supervised], [null, false], "a server with no wrapper");
  });
  await leg("service: the Settings sentences", () => {
    eq(model.TITLES.setup, "Settings", "title");
    eq(model.serviceText("idle"), "", "idle");
    eq(model.serviceText("restarting"), "Restarting...", "restarting");
    if (!/^Restarted\. Running 11\.0\.0 since /.test(model.serviceText("back", { version: "11.0.0", since: "2026-11-29T10:00:00Z" }))) throw new Error(`back: ${model.serviceText("back", { version: "11.0.0", since: "2026-11-29T10:00:00Z" })}`);
    eq(model.serviceText("timeout"), "It did not come back at this address within 30 seconds. Run `loki dashboard` in a terminal.", "timed out");
    eq(model.serviceText("unsupervised"), "This Hub was not started by the loki command, so it cannot restart itself. Run `loki dashboard` in a terminal.", "unsupervised");
    eq(model.serviceText("stopped"), "Stopped. It stays down until the next `loki start` or `loki dashboard`.", "stopped");
    const now = Date.parse("2026-11-29T10:10:00Z");
    eq(model.restartsLine([{ at: "2026-11-29T09:00:00Z", exit: 1, signal: null }], now), "", "an old restart is not shown");
    if (!/^Restarted 2 times in the last 10 minutes, last at .+ \(signal SIGKILL\)\.$/.test(model.restartsLine([{ at: "2026-11-29T10:05:00Z", exit: 1, signal: null }, { at: "2026-11-29T10:06:00Z", exit: null, signal: "SIGKILL" }], now))) throw new Error("two recent restarts");
  });
  await leg("service: #settings opens the Settings page", async () => {
    const router = await import(join(ui, "lib/router.ts"));
    eq([router.parse("#settings").hub, router.parse("#settings").tab, router.parse("#setup").hub], ["settings", "hub", "setup"], "#settings; #setup is the first visit of a Hub (13.20.0)");
  });
  rmSync(sdir, { recursive: true, force: true });
}

// Run page layers and the grouped work list (the 2026-12-08 redesign): promises are counted apart from information lines, what holds the label comes first, sections have addresses.
{
  const router = await import(join(ui, "lib/router.ts"));
  const hold = (plain: string, holds: "yes" | "no" | "unknown", kind = "disclosure") => ({ kind, plain, holds, raw: plain });
  const list = [hold("pre red: renders search input", "no"), hold("outside stated scope: README.md", "no"), hold("pre red: has search icon", "no"), hold("An existing test was changed.", "yes", "weakened or changed tests"), hold("ran no test in verify", "no")];
  await leg("run page: what holds the label is the first group, and information lines are grouped by kind with the prefix removed", () => {
    const g = model.groupHolds(list);
    eq(g.map((x: { holds: string; items: unknown[] }) => `${x.holds}:${x.items.length}`), ["yes:1", "no:2", "no:1", "no:1"], "groups");
    eq(g[0].title, "Weakened or changed tests", "the holding group's title");
    eq(g[1].title, "Tests that were already failing before this change", "pre-red title");
    eq(g[1].items.map((x: { text: string }) => x.text), ["renders search input", "has search icon"], "prefix removed, run order kept");
    eq(g[2].title, "Files changed outside the stated scope", "scope title");
    eq(model.holdCounts(list), { holding: 1, unknown: 0, info: 4 }, "counts");
  });
  await leg("run page: promises are counted apart from information lines", () => {
    eq(model.promisedText(17, 17), "17 of 17 promises proven", "all proven");
    eq(model.promisedText(0, 1), "0 of 1 promise proven", "singular");
    eq(model.promisedText(0, 0), "No promise list", "none");
  });
  await leg("run page: each section has its own address and an unknown one falls back to the overview", () => {
    eq(router.parse("#run/s/r").run, { source: "s", run: "r", section: "overview" }, "no section");
    eq(router.parse("#run/s/r/open").run.section, "open", "open items");
    eq(router.parse("#run/s/r/nonsense").run.section, "overview", "unknown section");
    eq(router.href.run("s", "r"), "#run/s/r", "overview has the short address");
    eq(router.href.run("s", "r", "cost"), "#run/s/r/cost", "section address");
    eq(router.parse(router.href.run("a b", "r", "change")).run, { source: "a b", run: "r", section: "change" }, "round trip");
  });
  // Since 13.6.0 the Overview answers four questions (done, left, who, next) in the server's own words and leads to the one list of things to check; the promised
  // lines are on that tab too, and the raw reason is under Details.
  await leg("run page: the overview says the promise count, what is left and the next step, leads to the holding item, and keeps the information lines out", async () => {
    const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
    const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
    const wd = await import(join(ui, "components/WorkDetail.tsx"));
    const d = { ...row({ verdict: "NOT_PROVEN", status: "completed", title: "Add paging" }), stages: [], stages_completed: [], receipt: null,
      acceptance: [{ line: "creates an alert", status: "met", checks: 1, reason: null }, { line: "pages the on-call", status: "met", checks: 1, reason: null }],
      not_proven: list.map((x) => x.raw), not_proven_plain: list };
    const said = (o: Record<string, unknown>) => ({ lines: { label: "NOT PROVEN", done: "all 2 things asked for are proven", left: "An existing test was changed.", left_raw: null, who: "you", next: "Read the changed test", command: null, left_items: [], left_count: 1, can_rerun: false, ended: "finished", ...o }, odd: null, actions: [] });
    const draw = (r: Record<string, unknown>, section: string, result: unknown, more: Record<string, unknown> = {}): string => renderToStaticMarkup(createElement(wd.RunPage, { ...onLatest(r), r, d: r, err: null, section, back: null, onGone: () => {}, result, ...more }));
    const page = (section: string): string => draw(d, section, said({}));
    const over = page("overview");
    for (const w of ['data-testid="detail-left"><p>All 2 things asked for are proven. Left: An existing test was changed.</p>', "<p>Read the changed test</p>"]) if (!over.includes(w)) throw new Error(`the overview does not say: ${w}`);
    if (/<h2>(Result|What to do now)<\/h2>/.test(over)) throw new Error("the old headings are back");
    if (!/<a [^>]*href="#run\/s\/r"[^>]*>[\s\S]*?What is left/.test(over) || !over.includes("<h2>1 thing to check</h2>")) throw new Error("the overview does not lead to the item that holds the label");
    const fl = [...list, { kind: "other", plain: "These checks failed: vitest:a.test.ts", holds: "unknown" as const, raw: "these failing checks label the run FAILED: vitest:a.test.ts" }];
    const fd = { ...d, verdict: "FAILED", issue_ref: "o/r#7", stop_reason: "The run failed: 1 check did not pass.", not_proven: fl.map((x) => x.raw), not_proven_plain: fl };
    const act = { id: "start_again", label: "Start it again", primary: true, method: "POST", path: "/v1/runs/s/r/retry", body: {}, ask: [], confirm: null, instead: null };
    const failed = draw(fd, "overview", { ...said({ label: "FAILED", who: "loki", next: "Start it again; it works on what is left", command: "loki start o/r#7", can_rerun: true }), actions: [act] }, { events: [] });
    if (!draw(fd, "open", said({ label: "FAILED" })).includes("These checks failed: vitest:a.test.ts")) throw new Error("a failed run does not show its unclassed lines on To check");
    if (!draw(fd, "proof", { ...said({ label: "FAILED" }), actions: [act] }, { events: [] }).includes("The run failed: 1 check did not pass.")) throw new Error("the raw reason for the label is not on Record");
    if (!/<button type="button" class="lk-btn lk-main"[^>]*>Start it again<\/button>/.test(failed) || !draw(fd, "proof", said({ label: "FAILED", command: "loki start o/r#7" })).includes("loki start o/r#7")) throw new Error("a failed run with no pull request does not say how to try again");
    if (over.includes("These checks failed")) throw new Error("fixture leak");
    if (over.includes("renders search input")) throw new Error("an information line stands open on the overview");
    for (const s of ["activity", "promised"]) if (!over.includes(`#run/s/r/${s}"`)) throw new Error(`no link to the ${s} section`);
    const open = page("open");
    const held = open.lastIndexOf("An existing test was changed."), info = open.indexOf("Other notes");
    if (held < 0 || info < 0 || held > info) throw new Error("the holding item is not first");
    if (open.includes("Tests that were already failing before this change") || open.includes("renders search input")) throw new Error("an information group is open by default (the holding item is listed above them, open)");
    if (open.includes('data-testid="promises"')) throw new Error("the promised lines stand under What is left");
    for (const s of ["promised"]) { const h = page(s), p = h.slice(h.indexOf('data-testid="promises"')); if (!h.includes(">2 of 2</span>") || !p.includes("2 lines.") || !p.includes("creates an alert") || p.includes("renders search input")) throw new Error(`${s}: the promised lines are missing or mixed with other lines`); }
  });
  // Hub review fixes (2026-12-09): one count of what needs a person, a lead sentence that never contradicts the label, the Wall shown before Build,
  // and "Mark as seen" applied to the server's work list and the sidebar counts.
  await leg("run page review: the tab badge, the To check tab and the lead card count the same items; a FAILED run counts its unclassed lines, a NOT PROVEN run only the server's items", async () => {
    const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
    const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
    const wd = await import(join(ui, "components/WorkDetail.tsx"));
    const un = ["first unclassed line", "second unclassed line", "third unclassed line"].map((t) => ({ kind: "other", plain: t, holds: "unknown" as const, raw: t }));
    const at = (verdict: string, section = "overview") => { const d = { ...row({ verdict, status: "completed", title: "Add paging" }), stages: [], stages_completed: [], receipt: null, acceptance: [{ line: "a", status: "met", checks: 1, reason: null }], not_proven: un.map((x) => x.raw), not_proven_plain: un };
      return renderToStaticMarkup(createElement(wd.RunPage, { ...onLatest(d), r: d, d, err: null, section, back: null, onGone: () => {}, checks: { items: [], disclosed: { count: 0, groups: [] } } })) as string; };
    const html = at("FAILED");
    if (!html.includes("<h2>3 things to check</h2>") || html.includes(">See the 3 things to check</a>")) throw new Error("What is left does not hold the 3 unclassed lines of a FAILED run, or the old button is back");
    if (!at("FAILED", "open").includes("<h2>3 things to check</h2>")) throw new Error("the To check tab does not say 3");
    const p = at("NOT_PROVEN");
    if (/See the .*to check/.test(p) || />\d+ things? to check</.test(at("NOT_PROVEN", "open"))) throw new Error("a NOT PROVEN run counted lines the server does not hold");
  });
  await leg("withheld check (#931): To check shows a person what the independent checks ran and printed, and nothing when there is none", async () => {
    // Planted defect: WorkDetail.tsx without its checks_said block.
    const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js")), { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js")), wd = await import(join(ui, "components/WorkDetail.tsx"));
    const page = (more: object): string => { const d = { ...row({ verdict: "NOT_PROVEN", status: "completed", title: "Add paging" }), stages: [], stages_completed: [], receipt: null, acceptance: [], not_proven: [], not_proven_plain: [], ...more };
      return renderToStaticMarkup(createElement(wd.RunPage, { ...onLatest(d), r: d, d, err: null, section: "open", back: null, onGone: () => {}, checks: { items: [], disclosed: { count: 0, groups: [] } } })) as string; };
    const said = page({ checks_said: [{ about: "1 + 1 is 2", ran: "bash ask-1.sh", printed: "got 3, wanted 2", file: "/x/ask-1.log" }] });
    for (const x of ["What the independent checks printed", "1 did not pass", "1 + 1 is 2", "It ran: bash ask-1.sh", "got 3, wanted 2", "All of it: /x/ask-1.log"]) if (!said.includes(x)) throw new Error(`a person does not see "${x}"`);
    if (page({}).includes("What the independent checks printed")) throw new Error("a run with nothing withheld shows the block");
  });
  await leg("running stage review: the Wall shows as Contract with its own sentence, never Verify, and never moves the bar back", async () => {
    const dt = await import(join(ui, "lib/detail.ts"));
    const a = dt.runningStage("wall", [{ stage: "intake" }, { stage: "plan" }, { stage: "wall" }]);
    eq([a.name, a.sentence], ["Plan", "Writing the tests the change must pass, before it is built."], "wall open beside plan");
    eq(dt.runningStage(null, [{ stage: "intake" }, { stage: "wall" }]).name, "Plan", "no current stage, wall seen");
    const b = dt.runningStage("wall", [{ stage: "intake" }, { stage: "plan" }, { stage: "wall" }, { stage: "implement" }]);
    eq([b.name, b.sentence], ["Build", "Finishing the tests written first, before the change is checked."], "wall still open after implement");
    eq(dt.runningStage("fix", [{ stage: "implement" }, { stage: "verify" }]).name, "Build", "a fix round still steps back to Build");
    eq(model.stageIndex("wall"), 1, "wall maps to Contract");
  });
}

await leg("Needs you: a refresh reads again every page Show more brought in, and keeps what only the first page sends", async () => {
  const data = await import(join(ui, "lib/data.ts")), asked: (string | null)[] = [];
  const page = (c: string | null) => { asked.push(c); return Promise.resolve({ items: [], queue: [{ id: c ?? "first" }], changes: c ? [] : [{ id: "read" }], next_cursor: c ? null : "p2", total: 2, can: { answer: true }, others: 0 }); };
  const a = await data.readNeedPages(page, 2);
  eq([asked, a.queue.map((n: { id: string }) => n.id), a.changes.length, a.next_cursor], [[null, "p2"], ["first", "p2"], 1, null], "both pages");
});

// Lane E1/E2: the signed record of a piece of work and the Organisation area (components/Record.tsx, components/Org.tsx), drawn from
// props with no fetch, and the tenancy probe read against a real createApp with the switch off and on.
{
  const router = await import(join(ui, "lib/router.ts"));
  const rc = await import(join(ui, "components/Record.tsx"));
  const og = await import(join(ui, "components/Org.tsx"));
  const sh = await import(join(ui, "components/Shell.tsx"));
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
  const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const draw = (c: unknown, p: Record<string, unknown>): string => renderToStaticMarkup(createElement(c, p));
  const chg = (o: Record<string, unknown>) => ({ change_id: "chg-1", request_ref: "acme/api#12", repo: "acme/api", status: "completed", pr_url: null, pr_state: null, verdict: "VERIFIED", last_run: null, run_count: 1,
    tampered: false, cost_usd: 1.25, partial_usd: 0, measured_sessions: 1, total_sessions: 1, decision_count: 0, approval_count: 0, deploy: null, first_seen: "2026-12-01T00:00:00Z", last_seen: "2026-12-01T00:00:00Z", ...o });
  const fact = (ts: string, data: Record<string, unknown>, signed: boolean | undefined) => ({ ts, source_id: "s", run_id: "r", seq: 1, from_stream: false, counted: signed === true, ...(signed === undefined ? {} : { in_signed_log: signed }), data });
  const detail = (o: Record<string, unknown>) => ({ ...chg({}), runs: [], runs_truncated: false, unsigned_decision_count: 0, unsigned_approval_count: 0, unsigned_deploy_count: 0, unsigned_link_count: 0,
    policy_decisions: [], approvals: [], deploys: [], links: [], ...o });

  await leg("record (E2): a tampered change says its label and its record cannot be trusted, in red words and not as a calm label", () => {
    const page = draw(rc.RecordView, { c: detail({ verdict: "VERIFIED", tampered: true }), err: null });
    if (!/data-tone="bad"|lk-bad/.test(page) || !page.includes("Its label and its record cannot be trusted.")) throw new Error("the record does not say tampered");
  });
  await leg("record: a piece of work with two change ids (an old attempt's change is its run id) shows the approvals and deploys of both, and TAMPERED of either", () => {
    const w = { id: "w1", change_id: "chg-aaaa", runs: [{ change_id: "chg-aaaa" }, { change_id: "old1" }, {}] };
    eq([rc.recordIds(w), rc.recordIds({ id: "w2", runs: [{}] }), rc.recordIds({ id: "w3", change_id: "c", runs: [] })], [["chg-aaaa", "old1"], ["w2"], ["c"]], "the ids read");
    const both = rc.mergeChanges([detail({ change_id: "chg-aaaa" }), detail({ change_id: "old1", tampered: true, approvals: [fact("2026-12-01T01:00:00Z", { action: "merge", decision: "approved", approver: "alice" }, true)], deploy: { status: "succeeded", environment: "prod" }, deploys: [fact("2026-12-01T02:00:00Z", { environment: "prod", status: "succeeded" }, true)] })]);
    const html = draw(rc.RecordView, { c: both, err: null });
    if (!(html.includes("2 entries from signed") && html.includes("Deploy succeeded in prod") && html.includes("cannot be trusted"))) throw new Error("the earlier attempt's record is not on the page");
  });
  await leg("changes (E2): unsigned events never appear in the signed group, and an event with no in_signed_log field is unsigned", () => {
    const d = detail({ approval_count: 1, unsigned_approval_count: 2,
      approvals: [fact("2026-12-01T01:00:00Z", { action: "merge", decision: "approved", approver: "alice-signed" }, true), fact("2026-12-01T02:00:00Z", { action: "merge", decision: "approved", approver: "mallory-unsigned" }, false),
        fact("2026-12-01T03:00:00Z", { action: "deploy", decision: "approved", approver: "oldserver-nofield" }, undefined)] });
    const sp = model.splitFacts(d);
    eq([sp.signed.length, sp.unsigned.length], [1, 2], "split");
    const html = draw(rc.RecordView, { c: d, err: null });
    const signed = /data-group="signed">([\s\S]*?)<\/div><\/div>/.exec(html)?.[1] ?? html.slice(0, html.indexOf("Not part of the signed record"));
    if (!signed.includes("alice-signed")) throw new Error("the signed approval is missing from the signed group");
    if (signed.includes("mallory") || signed.includes("oldserver")) throw new Error("an unsigned entry is in the signed group");
    const uns = html.slice(html.indexOf("Not part of the signed record"));
    if (!/<details><summary[^>]*>Not part of the signed record \(2\)/.test(html)) throw new Error("the unsigned group is not a separate closed group");
    if (!uns.includes("mallory-unsigned") || !uns.includes("Unsigned approval claim") || /st ok|Approved by|approved by mallory/i.test(uns)) throw new Error("an unsigned item is shown as an approval");
  });
  await leg("changes (3d): signed true counts as signed only with counted true; neither flag is unsigned", () => {
    const base = fact("2026-12-01T01:00:00Z", { status: "succeeded", environment: "prod" }, undefined);
    const d = detail({ deploys: [{ ...base, counted: true, signed: true, in_signed_log: false, data: { status: "a-signed" } }, { ...base, counted: false, signed: true, data: { status: "b-uncounted" } },
      { ...base, counted: true, data: { status: "c-noflag" } }] });
    const sp = model.splitFacts(d);
    eq(sp.signed.map((x: { f: { data: { status: string } } }) => x.f.data.status), ["a-signed"], "signed group");
    eq(sp.unsigned.map((x: { f: { data: { status: string } } }) => x.f.data.status).sort(), ["b-uncounted", "c-noflag"], "unsigned group");
  });
  await leg("router (E1/E2): the addresses round-trip, a hash that names no page opens Home, and the pages that became tabs or rows have no address of their own", () => {
    // since 13.6.0 the organisation's pages are two tabs of Settings: an old address opens the tab that holds its page
    eq([router.parse("#org/tokens"), router.parse("#org"), router.parse("#org/company").hub], [{ view: "all", run: null, hub: "settings", tab: "people", part: "access", org: "tokens" }, { view: "all", run: null, hub: "settings", tab: "people", org: "members" }, "montrics"], "old organisation addresses");
    eq([router.href.org("tokens"), router.href.org("members"), router.parse(router.href.org("tokens")).tab], ["#settings/access", "#settings/people", "people"], "organisation links");
    const needs = { view: "needs", run: null, hub: "home" }, settings = { view: "all", run: null, hub: "settings", tab: "hub" };
    const old: [string, unknown][] = [["#needs", needs], ["#all", { view: "all", run: null, show: "all", state: "all" }], ["#work/running", { view: "running", run: null, show: "running", state: "running" }], ["#delivered", { view: "delivered", run: null, show: "delivered", state: "done" }], ["#runners", { ...settings, tab: "connections", part: "runners" }], ["#spend", { view: "all", run: null, hub: "montrics", query: { open: "/v1/montrics/rows?measure=spent" } }], ["#causes", { view: "all", run: null, hub: "montrics", query: { open: "/v1/montrics/rows?measure=not_delivered" } }],
      ["#settings", settings], ["#setup", { view: "all", run: null, hub: "setup" }], ["", needs], ["#junk", needs],
      ["#changes", needs], ["#overview", needs], ["#change/chg-1", needs], ["#goals", needs], ["#real", needs], ["#get-started", needs], ["#connect", needs],
      ["#run/s/r/promised", { view: "all", run: { source: "s", run: "r", section: "promised" } }], ["#runs/s/r", { view: "all", run: { source: "s", run: "r", section: "overview" } }],
      ["#run/s/r/change", { view: "all", run: { source: "s", run: "r", section: "change" } }], ["#work/c1/record", { view: "all", run: null, work: { id: "c1", section: "record" } }]];
    for (const [h, want] of old) eq(router.parse(h), want, `hash ${h || "(empty)"}`);
    eq(router.href.run("a b", "r/1", "cost"), "#run/a%20b/r%2F1/cost", "run links unchanged");
  });
  await leg("organisation (E1): tenancy off (route not mounted, or a host-guard 403) hides the people and access pages; on, an admin and the owner are offered them, a viewer is not", async () => {
    const ten = await import(join(ROOT, "packages/control-plane/src/db/tenancy.ts"));
    const ask = async (t: { app: { request: (u: string, i: RequestInit, e: unknown) => Promise<Response> } }, h: Record<string, string> = {}) => {
      const r = await t.app.request("http://127.0.0.1/v1/whoami", { headers: { host: "127.0.0.1", ...h } }, peer); return model.tenancyFrom(r.status, await r.json().catch(() => null));
    };
    const off = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true }), offTok = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true, token: "e12-owner" });
    eq(await ask(off), false, "switch off: /v1/whoami is not mounted");
    eq(await ask(off, { host: "evil.example" }), false, "a host-guard 403 is not tenancy");
    eq(await ask(offTok), false, "switch off with a token, none sent: 401");
    eq(await ask(offTok, { authorization: "Bearer e12-owner" }), false, "switch off, owner token: 404");
    const on = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true, token: "e12-owner", tenancy: true });
    ten.createOrg(on.db, { id: "acme", name: "Acme" }); ten.createUser(on.db, { id: "rita" }); ten.setMembership(on.db, { orgId: "acme", userId: "rita", role: "viewer" });
    const narrow = ten.createToken(on.db, { orgId: "acme", name: "runs-only", userId: "rita", scopes: ["runs:read"] });
    eq(await ask(on, { authorization: "Bearer e12-owner" }), true, "switch on, owner");
    eq(await ask(on, { authorization: `Bearer ${narrow.token}` }), true, "switch on, a token without org:read (403 scope_missing)");
    // since 13.6.0 these pages are tabs of Settings (Settings.tsx), not an entry of the menu
    const st = await import(join(ui, "components/Settings.tsx")), whoami = async (h: Record<string, string>) => { const r = await on.app.request("http://127.0.0.1/v1/whoami", { headers: { host: "127.0.0.1", ...h } }, peer); return r.status === 200 ? await r.json() : null; };
    (globalThis as Record<string, unknown>).location ??= { hash: "", origin: "http://127.0.0.1", hostname: "127.0.0.1", reload: () => undefined }; // the page has an address since 13.18.0
    const elsewhere = draw(st.TeamPolicy, { selectedOrg: "beta" });
    ok0(elsewhere.includes("home organisation") && !elsewhere.includes("<form"), "another organisation hides the home preview");
    const homePolicy = draw(st.TeamPolicy, {});
    ok0(homePolicy.includes("<form") && homePolicy.includes("Select Preview again to refresh the same inputs."),
      "home organisation offers a refreshable preview with explicit guidance");
    const preview = draw(st.TeamPreview, { impact: { org: "acme", team: "red", repos: ["acme/api"],
      usd: 5, days: 30, spent: 5, reached: true, aged: { runs: 1, logs: 0 } } });
    for (const text of ["acme/api", "$5", "30 days", "cap reached", "1 finished run", "protected evidence counts unavailable"])
      ok0(preview.includes(text), text);
    const known = draw(st.TeamPreview, { impact: { org: "acme", team: "red", repos: ["acme/api"],
      usd: 5, days: 30, spent: 5, reached: true, aged: { runs: 3, logs: 2 }, hold_status: "matched",
      expiring: 1, protected: 2, expiring_logs: 1, protected_logs: 1 } });
    ok0(known.includes("1 run(s) and 1 log(s) meet") && known.includes("holds cover 2 run(s)"), "show the proposed expiry and held counts separately");
    const offered = (tenancy: boolean, who: unknown): boolean => { const h = draw(st.Settings, { tab: "about", who, tenancy }); return h.includes('href="#settings/people"'); }; // Access is inside People
    const owner = await whoami({ authorization: "Bearer e12-owner" });
    eq([offered(false, owner), offered(true, owner), offered(true, { kind: "user", actor: "user:ada@acme", role: "admin", scopes: ["org:admin"] }), offered(true, await whoami({ authorization: `Bearer ${narrow.token}` }))], [false, true, true, false], "who is offered the pages");
    if (!draw(st.Settings, { tab: "people", who: owner, tenancy: false }).includes("Organisations are not turned on for this Hub")) throw new Error("tenancy off: an old address does not say why there is no page");
  });
  const noActs = Object.fromEntries(["onRole", "onRemove", "onCap", "onTakeBack", "onEndpoints", "onRetention", "onTenant", "onRepo", "onFilter", "onOlder", "onExport"].map((k) => [k, async () => undefined]));
  await leg("organisation (E1): a 403 on members says what this token may not see and how to do it from the terminal; the owner's 400 is explained", () => {
    // since 13.18.0 the pages read themselves, so the sentence is read where they take it from (model.ts accessText, drawn by Org.tsx Refused); the command beside it is ORG_CLI
    const say = (what: string, err: unknown): string => model.accessText(what, "admins of the organisation and the owner of this Hub", err);
    const html = say("the member list", { status: 403, code: "scope_missing", message: "this token lacks the org:read scope" });
    if (!html.includes("may not see the member list. It is open to admins of the organisation and the owner of this Hub.")) throw new Error(`no plain 403 sentence: ${html}`);
    if (!model.ORG_CLI.members.includes("loki control tenancy member add") || !model.ORG_CLI.tokens.includes("loki control tenancy token create")) throw new Error("no terminal command");
    const src = readFileSync(join(ui, "components/Org.tsx"), "utf8");
    if (!src.includes('what="the list of people" err={people.err} cli={ORG_CLI.members}') || !src.includes('what="the audit list" err={err}')) throw new Error("a page does not draw the sentence and the command");
    if (!say("the API tokens", { status: 400, code: "owner_no_org" }).includes("You are signed in as the owner of this Control Plane. The owner belongs to no organisation, so the API tokens cannot be shown here.")) throw new Error("the owner's 400 is not explained");
    const a401 = say("the audit list", { status: 401 }), a404 = say("the audit list", { status: 404 });
    if (!a401.includes("Sign in to see the audit list") || !a404.includes("does not serve the audit list")) throw new Error(`401 or 404 not worded: ${a401} ${a404}`);
  });
  // Not yet planted: QuestionCard.tsx Answers draws the choose buttons without a conflict (the last test).
  await leg("two answers (#1030): both are shown with who gave them and a button for each; a chosen one says who chose it and offers no button", async () => {
    const qa = await import(join(ui, "components/QuestionCard.tsx"));
    const said = (o: Record<string, unknown>) => ({ id: 1, by: "user:ann@acme", at: "2026-12-01T00:00:00Z", answer: "Use tabs", decide: false, state: "open", decided_by: null, yours: true, ...o });
    const card = (answers: unknown[], conflict: boolean): string => draw(qa.Answers, { said: { question: "tabs or spaces", answers, conflict }, off: false, onChoose: () => {} });
    const both = card([said({}), said({ id: 2, by: "user:bob@acme", answer: "Use spaces", yours: false })], true);
    for (const x of ["Two people answered differently.", "<b>You</b>: Use tabs", "<b>user:bob@acme</b>: Use spaces", 'aria-label="Use your answer: Use tabs"', 'aria-label="Use the answer of user:bob@acme: Use spaces"']) if (!both.includes(x)) throw new Error(`missing: ${x}`);
    const done = card([said({ state: "set_aside" }), said({ id: 2, by: "user:bob@acme", answer: null, decide: true, state: "chosen", decided_by: "user:ann@acme", yours: false })], false);
    if (!done.includes("Let Loki decide") || !done.includes("Chosen by user:ann@acme") || !done.includes("Not used") || done.includes("<button")) throw new Error(`after the choice: ${done}`);
    eq(card([], false), "", "nobody answered");
  });
  await leg("hostile text (E1/E2): names, refs and audit details render as text; a pull request links only as an https pull request URL", async () => {
    const bad = '<img src=x onerror=alert(1)><script>alert(2)</script><a href="javascript:alert(3)">x</a>';
    eq([model.safePrHref("javascript:alert(1)"), model.safePrHref("acme/api#12"), model.safePrHref("/acme/api/pull/1"), model.safePrHref("http://github.com/a/b/pull/1"), model.safePrHref("https://u:p@github.com/a/b/pull/1")], [null, null, null, null, null], "refused");
    eq(model.safePrHref("https://github.com/acme/api/pull/12"), "https://github.com/acme/api/pull/12", "a real pull request URL");
    // the people table reads itself since 13.18.0 (Org.tsx PeopleLimits); it draws names as React text, and no component writes markup from a string
    const { readdirSync } = await import("node:fs");
    for (const f of readdirSync(join(ui, "components"))) if (/dangerouslySetInnerHTML|innerHTML/.test(readFileSync(join(ui, "components", f), "utf8"))) throw new Error(`${f} writes markup from a string`);
    const adm = await import(join(ui, "components/Admin.tsx"));
    const tokens = draw(adm.Tokens, { tokens: [{ id: "t1", name: bad, org_id: "acme", user_id: null, role: "viewer", scopes: ["runs:read"], created_at: "2026-12-01T00:00:00Z", expires_at: null, revoked_at: null, last_used_at: null }] });
    const audit = draw(adm.Audit, { page: { records: [{ type: "action", id: "1", ts: "2026-12-01T00:00:00Z", actor: bad, action: bad, target: bad, result: "ok", detail: bad, repo: bad, issue: null, started_by: null, session: null, trigger: null, login_kind: null, runner: null, provider: null, model: null, loki_version: null, pr_url: "javascript:alert(1)", cost_usd: null }], next_cursor: null, facets: { people: [], actions: [] } }, loading: false, filter: {}, onFilter: () => {}, onMore: () => {}, onExport: async () => {}, onOpen: () => {}, openId: null });
    const page = draw(rc.RecordView, { c: detail({ request_ref: bad, approvals: [fact("2026-12-01T01:00:00Z", { approver: bad, decision: bad }, true), fact("2026-12-01T01:00:00Z", { approver: bad }, false)] }), err: null });
    for (const [w, h] of [["tokens", tokens], ["audit", audit], ["signed record", page]] as const) {
      // a quoted value is text (a quote in it would be &quot;), so the names of attributes are read with the values taken out
      if (/<img|<script|href="javascript/i.test(h) || /<[^>]*\sonerror=/i.test(h.replace(/="[^"]*"/g, '=""')) || !h.includes("&lt;img src=x onerror=alert(1)&gt;")) throw new Error(`${w}: server text became markup or a link, or was not shown as text`);
    }
  });
  await leg("teams: a file is saved only under the sign-in and access that asked for it", async () => {
    const api = await import(join(ui, "api.ts")), detail = await import(join(ui, "lib/detail.ts")), card = await import(join(ui, "lib/card.ts"));
    const g = globalThis as { localStorage?: unknown; document?: unknown }, real = globalThis.fetch, kept = [g.localStorage, g.document], saved: string[] = [];
    let user = "first";
    try {
      g.localStorage = { getItem: () => user };
      g.document = { createElement: () => ({ download: "", click() { saved.push(this.download); }, remove() {} }), body: { appendChild() {} } };
      globalThis.fetch = Object.assign(async () => new Response("Title\nOrder\n"), { preconnect() {} });
      const files: [string, () => Promise<void>][] = [
        ["loki-audit.jsonl", () => api.downloadAudit("jsonl")],
        ["montrics.csv", () => api.downloadMontricsCsv("/v1/montrics.csv")],
        ["receipt-run.json", () => detail.downloadReceipt("shop", "run")],
        ["loki-receipt-run.pdf", () => card.saveCardPdf("shop", "run", { repo: true, ask: true, cost: true })],
        ["work.csv", () => api.downloadWorkCsv({}, ["ready", "merged"])],
      ];
      for (const [name, read] of files) {
        await read(); eq(saved.splice(0), [name], "one file while allowed");
        for (const change of [() => api.forgetAnswers(), () => { user += "x"; }]) {
          const pending = read();
          change();
          eq([await pending.then(() => "saved", (e: Error) => e.message), saved], ["Your access changed. Reload your work before exporting again.", []], name);
        }
      }
    } finally { globalThis.fetch = real; [g.localStorage, g.document] = kept; }
  });
  await leg("teams: opening a run asks for local files only as the Hub owner, and still reads an allowed runner check", async () => {
    const ten = await import(join(ROOT, "packages/control-plane/src/db/tenancy.ts")), api = await import(join(ui, "api.ts"));
    const g = globalThis as { localStorage?: unknown }, kept = g.localStorage, real = globalThis.fetch;
    const paths = ["previews", "app-proof", "app-proof/run", "checks", "result"];
    try {
      for (const mode of ["owner", "here", "shared", "older"]) {
        const hub = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: mode !== "shared", tenancy: true, token: "test-owner-files" });
        ten.createOrg(hub.db, { id: "shop" });
        ten.createUser(hub.db, { id: "reader" });
        ten.setMembership(hub.db, { orgId: "shop", userId: "reader", role: "viewer" });
        const token = mode === "owner" ? "test-owner-files" : ten.createToken(hub.db, { orgId: "shop", userId: "reader", name: "reader" }).token;
        g.localStorage = { getItem: () => token };
        const sent: string[] = [];
        globalThis.fetch = (async (url: string) => {
          if (url.endsWith("/v1/whoami")) {
            if (mode === "older") return Response.json({ kind: "user", role: "viewer", scopes: ["runs:read"] });
            return hub.app.request("http://127.0.0.1/v1/whoami", { headers: { host: "127.0.0.1", authorization: "Bearer " + token } }, peer);
          }
          sent.push(url.split("/sample/run/")[1]!);
          return Response.json({});
        }) as typeof fetch;
        for (const part of paths) await api.get("/v1/runs/sample/run/" + part).catch((e: unknown) => { if (!(e instanceof Error && e instanceof api.HttpError && "status" in e && e.status === 403)) throw e; });
        eq(sent, paths.slice(mode === "owner" ? 0 : mode === "here" ? 3 : 2), mode);
        hub.close();
      }
    } finally { g.localStorage = kept; globalThis.fetch = real; }
  });
  await leg("stream (E1): a tenancy-guard 403 on /v1/stream stops the stream and never shows the service as down; a 403 with no code still counts", async () => {
    const stream = await import(join(ui, "lib/stream.ts"));
    const real = globalThis.fetch;
    const run = async (body: string): Promise<{ calls: number; down: number }> => {
      let calls = 0, down = 0;
      globalThis.fetch = Object.assign(async () => { calls++; return new Response(body, { status: 403, headers: { "content-type": "application/json" } }); }, { preconnect() {} });
      const stop = stream.watchHub({ run: () => {}, down: () => { down++; } }, 5);
      await new Promise((r) => setTimeout(r, 80)); stop(); await new Promise((r) => setTimeout(r, 10));
      return { calls, down };
    };
    try {
      const scoped = await run('{"error":"this token lacks the machine scope","code":"scope_missing"}');
      eq([scoped.calls, scoped.down], [1, 0], "scoped token: one request, never down");
      const host = await run('{"error":"host not allowed"}');
      if (host.down !== 1 || host.calls < 2) throw new Error(`a 403 with no tenancy code must still count as a miss: ${JSON.stringify(host)}`);
    } finally { globalThis.fetch = real; }
  });
  // Plants (the code of 13.99.0 turns it red): watchRunEvents keeps its connection in a hidden tab.
  await leg("run stream: a hidden tab holds no connection, and on return it reads on from the last event seen", async () => {
    const detail = await import(join(ui, "lib/detail.ts")), g = globalThis as { document?: unknown }, real = globalThis.fetch, had = g.document;
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const asked: string[] = [], signals: AbortSignal[] = [], got: number[] = [];
    g.document = doc;
    globalThis.fetch = (async (url: string, o: { signal: AbortSignal }) => {
      asked.push(String(url).replace(/.*after=/, "")); signals.push(o.signal);
      return new Response(new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode(`event: event\ndata: {"seq":${6 + asked.length},"type":"stage.started","ts":"","stage":"dev","data":{}}\n\n`)); o.signal.addEventListener("abort", () => c.error(new Error("aborted"))); } }));
    }) as typeof fetch;
    const turn = (v: string): void => { doc.visibilityState = v; doc.dispatchEvent(new Event("visibilitychange")); };
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 40));
    try {
      const stop = detail.watchRunEvents("s", "r", 5, (e: { seq: number }[]) => got.push(...e.map((x) => x.seq)), 5);
      await settle(); turn("hidden"); await settle();
      eq([asked, signals[0]!.aborted], [["5"], true], "hidden: the connection is closed and no other is opened");
      turn("visible"); await settle();
      eq([asked, got], [["5", "7"], [7, 8]], "back: read on from the last event");
      stop(); await settle(); eq(signals[1]!.aborted, true, "stopped");
    } finally { globalThis.fetch = real; g.document = had; }
  });
  await leg("record (E2, review): an entry the server did not count is unsigned even when it says it is in a signed log; the run page links only an https pull request", () => {
    const d = detail({ approval_count: 0, unsigned_approval_count: 1, approvals: [{ ...fact("2026-12-01T01:00:00Z", { action: "merge", decision: "approved", approver: "uncounted" }, true), counted: false }] });
    const sp = model.splitFacts(d);
    eq([sp.signed.length, sp.unsigned.length], [0, 1], "counted false is never signed");
    // the run page links any forge's https pull or merge request and nothing else
    eq([model.safeHttpsHref("https://gitlab.example/g/p/-/merge_requests/4"), model.safeHttpsHref("javascript:alert(1)"), model.safeHttpsHref("http://github.com/a/b/pull/1"), model.safeHttpsHref("https://u:p@github.com/a/b/pull/1"), model.safeHttpsHref("//evil.example/x"), model.safeHttpsHref("local:///tmp/o.git#b")],
      ["https://gitlab.example/g/p/-/merge_requests/4", null, null, null, null, null], "run page link targets");
  });
}

// #760 F2: the display label. The FireLater#101 run (display-label-run.json, events only, as this server reads it) reads TESTED with one item;
// each planted fact keeps NOT PROVEN with its reason; the chip shows the label in amber (never red); bucket, filter and counts keep reading the verdict.
{
  const { displayFor } = await import(join(ROOT, "packages/control-plane/src/server/runs.ts"));
  const fx = JSON.parse(await Bun.file(join(ROOT, "tests/min/fixtures/display-label-run.json")).text()) as { events: { type: string; stage: string | null; data: Record<string, unknown> }[] };
  const evs = (edit?: (e: { type: string; stage: string | null; data: Record<string, unknown> }) => void) => fx.events.map((e) => { const c = structuredClone(e); edit?.(c); return c; });
  // holds (the Hub's holding items) is checked by the hub actions legs; these legs read the label and its reason.
  const at = (v: string | null, list = evs()) => { const { holds: _h, ...label } = displayFor(null as never, "s", "r", v, list as never); return label; };
  await leg("F2: the FireLater#101 run reads TESTED, 1 item to check", () => eq(at("NOT_PROVEN"), { display_label: "TESTED", display_reason: "1 item to check" }, "display"));
  await leg("F2: an unmet acceptance line stays NOT PROVEN with the count", () => eq(at("NOT_PROVEN", evs((e) => { if (e.stage === "seal" && e.type === "stage.completed") (e.data.issue_acceptance as { status: string }[])[3]!.status = "unmet"; })), { display_label: "NOT_PROVEN", display_reason: "1 of 17 acceptance lines not met" }, "unmet"));
  await leg("F2: a check failing on the change stays NOT PROVEN", () => eq(at("NOT_PROVEN", evs((e) => { if (e.stage === "verify" && e.type === "stage.completed") (e.data.checks as unknown[]).push({ name: "vitest:new.test.ts", result: "fail" }); })), { display_label: "NOT_PROVEN", display_reason: "1 check fails on the change" }, "failing"));
  await leg("F2: more than five items to check stays NOT PROVEN", () => eq(at("NOT_PROVEN", evs((e) => { if (e.stage === "seal" && e.type === "stage.completed") (e.data.not_proven as string[]).push(...[1, 2, 3, 4, 5].map((i) => `weakened test: t${i}.test.ts`)); })), { display_label: "NOT_PROVEN", display_reason: "6 items to check, more than 5" }, "six"));
  await leg("F2: a VERIFIED run keeps its verdict as the label", () => eq(at("VERIFIED"), { display_label: "VERIFIED", display_reason: null }, "verified"));
  await leg("F2: chip and tone show TESTED in amber", () => {
    const r = row({ verdict: "NOT_PROVEN", effective_verdict: "NOT_PROVEN", status: "completed", display_label: "TESTED", display_reason: "1 item to check" });
    eq(model.chipText(r), "TESTED", "chip"); eq(model.tone(r), "warn", "tone (amber, never bad)");
    eq(model.chipText(row({ verdict: "VERIFIED", effective_verdict: "VERIFIED", status: "completed", display_label: "TESTED" })), "VERIFIED", "a display label never relabels a run that is not NOT PROVEN");
    eq(model.chipText(row({ verdict: "NOT_PROVEN", effective_verdict: "NOT_PROVEN", status: "completed" })), "NOT PROVEN", "no display label: the verdict");
  });
}

// Hub work page in the four labels (12.1 Base, lane hub): a run of each label draws one of VERIFIED, TESTED, NOT PROVEN, FAILED with its cause on every hold, and every run
// row says adapter, model and isolation tier from the statement fields; an older receipt (PARTIAL, READY FOR REVIEW, TAMPERED) reads through the one mapper. Plants (each turned its
// leg red, then restored): model.ts labelWord returns PARTIAL as it came (words leg); statementOf in runs.ts drops isolation_tier (fields leg); WorkDetail.tsx DetailsFold leaves builtBy out (what built it leg).
{
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
  const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const { statementOf } = await import(join(ROOT, "packages/control-plane/src/server/runs.ts"));
  const FOUR = ["VERIFIED", "TESTED", "NOT PROVEN", "FAILED"];
  const stmt = { adapter: "claude-code", adapter_version: "2.1.0", model: "sonnet-x", endpoint: "api.example.test", isolation_tier: "container", label_version: "1" };
  const said = (label: string, next: string, o: Record<string, unknown> = {}) => ({ label, done: "the change is on its branch", left: "one thing", left_raw: null, who: "you", next, command: null, left_items: [], left_count: 1, can_rerun: false, ended: "finished", ...o });
  const att = (label: string, reason: string | null, more: Record<string, unknown> = {}) => ({ id: `w-${label}`, issue_ref: `o/r#${label.length}`, title: `Work ${label}`, origin_repo: "o/r", label, reason, holds: null, bucket: "history", waiting: null, ack: null, attempts: 1, cost_usd_total: 1,
    latest: { source_id: "s", run_id: `r-${label}`, status: "completed", current_stage: null, started_at: "2026-12-20T10:00:00Z", ended_at: "2026-12-20T10:05:00Z", cost_usd: 1, elapsed_s: 300, pr_url: null, ...stmt }, runs: [], ...more });
  // Since 13.18.0 the list reads itself (WorkList.tsx), so the words are read on the page each row opens; the list in a browser is control-pages.ts.
  const wdp = await import(join(ui, "components/WorkDetail.tsx"));
  const page = (items: ReturnType<typeof att>[]): string => items.map((i) => { const m = i as unknown as { lines?: unknown; odd?: unknown }, r = { ...row({ verdict: i.label.replace(/ /g, "_"), status: "completed", display_label: i.label }), title: i.title, stages: [], stages_completed: [], receipt: null, acceptance: [], not_proven: [], not_proven_plain: [], stop_reason: i.reason };
    return renderToStaticMarkup(createElement(wdp.RunPage, { ...onLatest(r), r, d: r, err: null, section: "overview", back: null, onGone: () => {}, result: { lines: m.lines ?? null, odd: m.odd ?? null, actions: [] } })); }).join("\n");
  // Since 13.6.0 a row says one line, the next step in the server's words; the cause is on the page of the piece of work (its four lines, and the raw line under Details).
  await leg("work page labels: a run of each label draws its one of the four words and its next step; a hold says its cause on its page", async () => {
    const html = page([att("VERIFIED", null, { lines: said("VERIFIED", "Review and merge the pull request") }), att("TESTED", "Its own tests fail before and pass after.", { lines: said("TESTED", "Read the changed test") }), att("NOT_PROVEN", "No test was shown to fail before the change.", { lines: said("NOT PROVEN", "Start it again; it works on what is left") }), att("FAILED", null)]);
    for (const w of ["Verified", "Tested", "Not proven", "Failed"]) ok0(html.includes(`data-proof="${w}"`), `the mark ${w} is not drawn`);
    for (const w of ["Review and merge the pull request", "Read the changed test", "Start it again; it works on what is left"]) ok0(html.includes(`<p>${w}</p>`), `the page does not say the next step: ${w}`);
    const wd = await import(join(ui, "components/WorkDetail.tsx")), d = { ...row({ verdict: "NOT_PROVEN", status: "completed", title: "Add paging" }), stages: [], stages_completed: [], receipt: null, acceptance: [], not_proven: [], not_proven_plain: [], stop_reason: "The run stopped: no test failed before the change." };
    const work = renderToStaticMarkup(createElement(wd.RunPage, { ...onLatest(d), r: d, d, err: null, section: "overview", back: null, onGone: () => {}, result: { lines: said("NOT PROVEN", "Start it again", { left: "no test was shown to fail before the change" }), odd: null, actions: [] } }));
    ok0(/data-testid="detail-left"><p>[^<]*Left: no test was shown to fail before the change/i.test(work) && renderToStaticMarkup(createElement(wd.RunPage, { ...onLatest(d), r: d, d, err: null, section: "proof", back: null, onGone: () => {}, events: [], result: null })).includes("The run stopped: no test failed before the change."), "the cause of a NOT PROVEN run is not on its page");
  });
  await leg("work page labels: an older receipt reads through the one mapper; no retired word is drawn", () => {
    eq(["PARTIAL", "READY FOR REVIEW", "READY_FOR_REVIEW", "SPEC_CONFLICT", "ALREADY_SATISFIED", "TAMPERED", "FAILED", "TESTED", "NOT PROVEN", "VERIFIED", "RUNNING", "", null].map((l) => model.labelWord(l as string | null)),
      ["NOT PROVEN", "TESTED", "TESTED", "NEEDS ANSWER", "ALREADY DONE", "FAILED", "FAILED", "TESTED", "NOT PROVEN", "VERIFIED", "RUNNING", "", ""], "words");
    const html = page([att("PARTIAL", "1 item to check"), att("READY FOR REVIEW", "1 item to check"), att("TAMPERED", null, { lines: said("TAMPERED", "Do not use this result"), odd: { kind: "edited", say: "Something other than Loki changed this record." } })]);
    ok0(!/>(PARTIAL|READY FOR REVIEW|TAMPERED)</.test(html) && !/data-proof="(Partial|Ready|Tampered)/i.test(html), "a retired word is on a chip");
    ok0(html.includes("Something other than Loki changed this record."), "a tampered run does not say why");
  });
  await leg("work page labels: the page of a run says adapter, model and isolation tier, and says so when the run did not record them", async () => {
    const wd = await import(join(ui, "components/WorkDetail.tsx")), built = (o: Record<string, unknown>): string => { const d = { ...row({ verdict: "VERIFIED", status: "completed" }), stages: [], stages_completed: [], receipt: null, acceptance: [], not_proven: [], not_proven_plain: [], ...o };
      return renderToStaticMarkup(createElement(wd.RunPage, { ...onLatest(d), r: d, d, err: null, section: "proof", back: null, onGone: () => {}, result: { lines: said("VERIFIED", "x"), odd: null, actions: [] } })); }; // under Ids on Record since 13.18.0
    ok0(/Built by<\/[a-z]+>(<[^>]*>)*claude-code 2\.1\.0 on sonnet-x, isolation container</.test(built(stmt)), "the page does not say what built it");
    ok0(built({ adapter: null, adapter_version: null, model: null, isolation_tier: null }).includes("adapter not recorded on model not recorded, isolation not recorded"), "an older run is not said as not recorded");
    eq(model.builtBy({ adapter: "opencode", model: "m" }), "opencode on m, isolation not recorded", "a part missing");
  });
  await leg("work page labels: the statement fields are read tolerantly from run.started and run.completed", () => {
    const s = (a: unknown, b: unknown = {}) => statementOf([{ type: "run.started", data: a as Record<string, unknown> }, { type: "run.completed", data: b as Record<string, unknown> }], "fallback-model");
    eq(s({ adapter: "claude-code", adapter_version: "2.1", model: "m1", endpoint: "e", isolation_tier: "container", label_version: 1 }), { adapter: "claude-code", adapter_version: "2.1", model: "m1", endpoint: "e", isolation_tier: "container", label_version: "1" }, "flat fields");
    eq(s({ statement: { adapter: { name: "opencode", version: "1.4" }, isolation_tier: "none" } }, { model: "m2" }), { adapter: "opencode", adapter_version: "1.4", model: "m2", endpoint: null, isolation_tier: "none", label_version: null }, "nested statement, the later line wins");
    eq(s({ isolation: "worktree", adapter: 7, endpoint: {} }), { adapter: "7", adapter_version: null, model: "fallback-model", endpoint: null, isolation_tier: null, label_version: null }, "git isolation is not a tier; a bad field is not guessed");
  });
}

// Hub actions (2026-12-09): the run a person looked at (hub-actions-run.json, a trimmed real NOT PROVEN run with two open reviewer findings, a check that
// did not run and a pull request that was not opened), ingested into a scratch server and read through its own routes, then drawn. One count of
// what holds the label everywhere, a reading and real controls per kind, delivery at the top, and the next action as the primary button.
// Planted defects (run 2026-12-09, each applied alone, this driver run, the file restored from a copy; the legs that went red): A1 model.ts
// groupHolding keeps the "PR not opened" line (count leg); A2 model.ts holdKindOf drops the reviewer-finding rule (count, controls and delivery
// legs); A3 model.ts nextAction checks fix before publish (delivery leg); A4 CheckItems.tsx why() back to the one sentence for every kind (count leg).
// After the lead's count decision (count items, number each item; run 2026-12-09, same method): A5 model.ts holdingCount returns the number of
// kinds (count leg); A6 CheckItems.tsx HoldList numbers each kind instead of each item (count leg); A7 GitHubCard.tsx the recorded line stays
// closed for the generic push reason (delivery leg).
{
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
  const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const wd = await import(join(ui, "components/WorkDetail.tsx"));
  const ci = await import(join(ui, "components/CheckItems.tsx"));
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const fx = JSON.parse(await Bun.file(join(ROOT, "tests/min/fixtures/hub-actions-run.json")).text()) as { run_id: string; events: { type: string; stage: string | null; ts: string; data: Record<string, unknown> }[] };
  const dir = mkdtempSync(join(tmpdir(), "loki-hubact-"));
  const prevAllow = process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES; process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
  const t = createApp({ dbPath: ":memory:", repoDir: dir, answerDir: join(dir, "a"), loopbackOnly: true });
  const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };
  const send = (method: string, path: string, body?: unknown) => t.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }), LOOP);
  await send("POST", "/v1/ingest", { source: "8fc4ef0141d25c4e", run_id: fx.run_id, events: fx.events.map((e, seq) => ({ v: 1, seq, ts: e.ts, run: fx.run_id, type: e.type, stage: e.stage, data: e.data })) });
  const base = `/v1/runs/8fc4ef0141d25c4e/${fx.run_id}`;
  const d = await (await send("GET", base)).json(), checks = await (await send("GET", `${base}/checks`)).json(), decisions = await (await send("GET", `${base}/decisions`)).json(), result = await (await send("GET", `${base}/result`)).json(), work = await (await send("GET", "/v1/work?bucket=all&full=1")).json();
  const page = (section: string, over: Record<string, unknown> = {}, more: Record<string, unknown> = {}): string => renderToStaticMarkup(createElement(wd.RunPage, { ...onLatest({ ...d, ...over }), r: { ...d, ...over }, d: { ...d, ...over }, err: null, section, back: null, onGone: () => {}, checks, decisions, events: [], result, ...more }));
  const text = (h: string): string => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

  await leg("hub actions: one count everywhere: the list row's holds, the main button, the tab badge and the To check tab all count 3 items, grouped by kind (2 reviewer findings, 1 check did not run); PR not opened is never an item", () => {
    eq([d.display_reason, checks.items.length], ["2 left to finish, 1 to check", 3], "the run's own reason and the server's three items");
    const line = "3 things keep it from verified: 2 reviewer findings are still open, and 1 check did not run.";
    eq(model.holdingLine(model.groupHolding(work.work[0].holds)), line, "what the work list says holds it");
    const over = page("overview"), open = page("open");
    for (const kind of ["2 reviewer findings are still open", "check did not run"]) if (!text(open).toLowerCase().includes(kind)) throw new Error(`What is left does not name the kind: ${kind}: ${text(open)}`);
    if (text(open).includes(line)) throw new Error("the count of what is left is said a second time, in a sentence over the list");
        if (/class="tiles"/.test(over)) throw new Error("the Overview repeats the tabs as tiles");
    if (!open.includes("<h2>3 things to check</h2>")) throw new Error("What is left does not say 3 things");
    ok0(!/<span class="lk-mono">\d+<\/span>/.test(open), "a number stands on a row of its own above an item");
    // Since the three item groups (60edd9558), the two findings and the check that did not run are all under "Loki can fix 3", with one fix button
    // for the group after its last item; the findings still stand together under their kind's title.
    const can = page("open", {}, { result: { ...result, lines: { ...result.lines, can_rerun: true } } });
    if ((can.match(/>Have Loki fix these 3<\/button>/g) ?? []).length !== 1 || !text(open).includes("Loki can fix 3") || open.indexOf("2 reviewer findings are still open</h2>") < 0 || open.indexOf("2 reviewer findings are still open</h2>") > open.indexOf(">DEFECT</span>") || can.indexOf(">Have Loki fix these 3</button>") < can.indexOf("sla-business-hours.test.ts")) throw new Error("the two findings are not shown together under their kind with one fix button");
    const g = model.groupHolding([...checks.items, { kind: "other", plain: "PR not opened: x", raw: "PR not opened: push failed" }]);
    eq(g.map((x: { kind: string; items: unknown[] }) => [x.kind, x.items.length]), [["finding", 2], ["notrun", 1]], "groups, the delivery line left out");
    eq(model.holdingLine(model.groupHolding([checks.items[0], checks.items[1]].filter((i: { kind: string }) => i.kind !== "other").concat(checks.items.filter((i: { kind: string }) => i.kind === "other").slice(0, 1)))), "2 things keep it from verified: 1 reviewer finding is still open, and 1 check did not run.", "1 finding and 1 check that did not run are 2 things");
    for (const h of [over, open]) if (h.includes("Read it and decide whether it should keep the label where it is.")) throw new Error("the old sentence is still drawn");
  });
  await leg("hub actions: each kind reads plainly with its controls: findings as text with their tag and a fix action, the check with why and its command, decisions off with the reason on a NOT PROVEN run", () => {
    const open = page("open"), t2 = text(open);
    for (const want of [">DEFECT</span>", ">UNMET</span>", "Read the whole finding", "it ends here in the run&#x27;s own record",
      "The file ran, but no test in it ran: it has no tests, or every test in it was skipped.", "cd backend &amp;&amp; npx --no-install vitest run tests/integration/sla-business-hours.test.ts", ">Copy the command</button>",
      ]) if (!open.includes(want)) throw new Error(`To check lacks: ${want}`);
    // a press that cannot be used is not drawn: here the pull request comes first, and the run's own next step says so under the title
    ok0(!open.includes("Have Loki fix") && !open.includes("Not now."), "a fix that cannot start is drawn");
    const on = page("open", {}, { result: { ...result, lines: { ...result.lines, can_rerun: true } } });
    if (!/<button type="button" class="lk-btn[^>]*>Have Loki fix these 3<\/button><\/div><p[^>]*>This starts fresh from the issue, because there is no draft pull request to continue\./.test(on) || /disabled="[^>]*>Have Loki fix/.test(on)) throw new Error("the fix is not on when another run helps");
    if (page("open", {}, { result: { ...result, odd: { kind: "edited", say: "x" } } }).includes("Have Loki fix")) throw new Error("an edited record offers a fix");
    if (t2.includes("reviewer finding still open after the fix")) throw new Error("the engine prefix is shown");
    // A run that cannot take decisions draws no decision button and no sentence about them; what every item would say is said once, or not at all.
    if (open.includes("It is fair") || open.includes("Decisions are taken only")) throw new Error("a fixable finding draws decision buttons");
    const list = (items: object[]): string => renderToStaticMarkup(createElement(ci.ItemSections, { items: items.map((x, i) => ({ id: `q${i}`, holds: true, diff: null, file: null, ...x })), full: true })), plain = (n: number) => ({ kind: `odd ${n}`, plain: `Thing ${n}.`, raw: `odd ${n}: x` }), edit = (n: number) => ({ kind: "weakened or changed tests", plain: "An existing test was changed.", file: `src/${n}.test.ts`, raw: `weakened test: src/${n}.test.ts` });
    const times = (h: string, w: string): number => h.split(w).length - 1, counts = "as a reason the work is not verified", fair = "If the test still checks what it used to, this is fine.";
    eq([times(list([plain(1), plain(2)]), counts), times(renderToStaticMarkup(createElement(ci.HoldList, { items: [plain(1), plain(2), edit(1)].map((x) => ({ holds: true, diff: null, file: null, ...x })), full: true })), counts), times(list([edit(1), edit(2)]), fair), times(list([plain(1), edit(1), edit(2)]), fair)], [0, 1, 1, 1], "a sentence is said on every item");
    const stuck = (n: number) => ({ ...plain(n), advice: { can_another_run_help: false, why: `reason ${n}.`, next: `Do ${n}.` } }), three = list([stuck(1), stuck(2), stuck(3)]);
    eq([times(three, "Another run cannot fix"), times(three, "need your decision"), three.includes(">Reason 2.</p>")], [1, 1, true], "that no run helps is said on every item");
    ok0(!list([edit(1)]).includes("It is fair") && !/<button[^>]*disabled/.test(list([edit(1)])), "a decision button on a run that takes none");
    ok0(!list([{ kind: "no fail-then-pass test", plain: "No test was shown to fail before the change and pass after it.", raw: "no fail-then-pass test" }]).includes("Read why it failed"), "a test that was never shown to fail is called a failure");
    const f = model.findingOf("reviewer finding still open after the fix: UNMET: First sentence here is long enough. And a second part that the record cuts mid-wo");
    eq([f.tag, f.short, f.more, f.cut], ["UNMET", "First sentence here is long enough.", true, true], "finding reading");
    eq([model.notRunWhy("no tests executed (ran 0 tests, empty or all skipped)")?.startsWith("The file ran"), model.notRunWhy("odd reason"), model.notRunWhy(null)], [true, "Loki recorded: odd reason", null], "why a check did not run");
  });
  await leg("hub actions: delivery comes right after the result: no pull request names why, the branch, the command and Open the pull request as the primary button; with a pull request it is a link and the next action is the fix; merged, unchanged and refused by policy each read as one story", async () => {
    // until the publication status is read the page says so and claims nothing about a pull request; the stories below are drawn for a run with no receipt, whose delivery needs no such read
    const unread = page("overview");
    if (!unread.includes("Reading publication status for this attempt.") || unread.includes("No pull request was opened.")) throw new Error("an unread publication status is not said, or a pull request is claimed either way");
    const read = (section: string, over: Record<string, unknown> = {}, more: Record<string, unknown> = {}): string => page(section, { receipt: null, ...over }, more);
    const over = read("overview");
    const top = over.indexOf("No pull request was opened."), lead = over.indexOf('data-testid="detail-left"'), bar = over.indexOf('data-testid="tabs"');
    if (lead < 0 || top < lead || bar < top) throw new Error("the change is not between what is left and the tabs");
    for (const want of ["Loki could not push the branch: the push was refused or failed.", "engine10-push: push refused or failed (rc=1)", `loki/${fx.run_id}`, `loki start --resume ${fx.run_id}`]) if (!over.includes(want)) throw new Error(`delivery lacks: ${want}`);
    if (!new RegExp(`<p[^>]*>Branch <span class="lk-mono">loki/${fx.run_id}</span>( at commit <span class="lk-mono">[0-9a-f]{7}</span>)?, in this machine`).test(over)) throw new Error("the branch (and commit) are not on one line");
    if (!/<details open=""><summary[^>]*>What the run recorded<\/summary>/.test(over)) throw new Error("the generic push reason does not show the run's own line open");
    eq((over.match(/class="lk-btn lk-main"/g) ?? []).length, 0, "nothing is offered to press that the run cannot do");
    // the run's next step and the main button are the same thing (WorkDetail.tsx prFirst)
    eq([result.lines.next, result.lines.command === d.delivery.publish_command], [`The work is safe on loki/${fx.run_id}; open its pull request`, true], "the next step");
    // the button itself, on the card of a sealed run whose publication status has been read as ready
    const gh = await import(join(ui, "components/GitHubCard.tsx"));
    const ready = renderToStaticMarkup(createElement(gh.DeliveryCard, { prUrl: null, prDraft: null, prState: null, checking: false, delivery: d.delivery, head: null, publish: { can: true, whyNot: null, busy: false, msg: null, onPublish: () => {} }, gone: false, primary: true }));
    eq([...ready.matchAll(/class="lk-btn lk-main"[^>]*>([^<]+)</g)].map((m) => m[1]), ["Open the pull request"], "Open the pull request is the primary button");
    eq((over.match(/No pull request was opened\./g) ?? []).length, 1, "delivery is said once");
    const withPr = read("overview", { pr_url: "https://github.com/asklokesh/FireLater/pull/120", pr_draft: true });
    if (!withPr.includes(">draft pull request #120 on github.com</a>") || withPr.includes(">Open the pull request</button>")) throw new Error("with a pull request the card is not its link");
    // with a pull request the server's own action is the main button: have Loki fix them, one start on this screen
    const fixIt = { id: "start_again", label: "Have Loki fix these 3", primary: true, method: "POST", path: `${base}/retry`, body: {}, ask: [], confirm: null, instead: null }, again = read("overview", { pr_url: "https://github.com/asklokesh/FireLater/pull/120", pr_draft: true }, { result: { ...result, lines: { ...result.lines, command: "loki start asklokesh/FireLater#102", can_rerun: true }, actions: [fixIt] } });
    eq([...again.matchAll(/class="lk-btn lk-main"[^>]*>([^<]+)</g)].map((m) => m[1]), ["Have Loki fix these 3"], "with a pull request the fix is the one primary action");
    eq([model.nextAction({ canPublish: true, canFix: true, findings: 2, holding: 2, canReady: false }), model.nextAction({ canPublish: false, canFix: true, findings: 0, holding: 1, canReady: false }), model.nextAction({ canPublish: false, canFix: true, findings: 0, holding: 1, canReady: true }), model.nextAction({ canPublish: false, canFix: true, findings: 0, holding: 0, canReady: false })], ["publish", "check", "ready", null], "the order");
    eq([model.notOpenedDo(null, { canPublish: true, gone: false }), model.notOpenedDo("gh auth failed", { canPublish: true, gone: false }), model.notOpenedDo("push failed", { canPublish: false, gone: false }), model.notOpenedDo("x", { canPublish: true, gone: true })], ["Press Open the pull request.", "Sign in to GitHub on this machine with gh auth login, then press Open the pull request.", "", "The branch is not on this computer, so start the work again from New work."], "one press, or nothing");
    const goneSaid = "This Hub no longer knows the repository of this run, so it cannot start it again. Add the repository again under Repositories, or start the task from New work";
    eq([goneSaid, "This task ran in Loki's own copy of the repository, and this computer has no other folder of it. Start the task again from New work", "Review and merge the pull request"].map(model.isGoneNext), [true, true, false], "the gone sentences");
    const goneRun = ["overview", "open"].map((s) => read(s, {}, { result: { ...result, actions: [], lines: { ...result.lines, next: goneSaid, command: null, can_rerun: false } } }));
    if (goneRun.some((h) => h.includes("Not now.") || h.includes(">Start it again</button>")) || !goneRun[0]!.includes(goneSaid)) throw new Error("a run nobody can start again still promises a start");
    // Plant: WorkDetail.tsx without the files check: a run that changed nothing is told its branch is missing and to start again.
    const away = (files: object[]) => read("overview", { pr_url: null, diff_stat: { base: "a".repeat(40), head: "b".repeat(40), files, added: 1, removed: 0 } }, { caps: { act: true, queue: false, repo_local: false, start: true, start_who: null } }).includes("The branch is not on this computer");
    eq([away([{ path: "a.ts", added: 1, removed: 0 }]), away([])], [true, false], "only a run with a change speaks of its branch");
    // One sentence in all when nothing can be done about it here, and not the one that stands above the tabs.
    const card = (next: string): string => { const h = read("overview", { pr_url: null }, { caps: { act: true, queue: false, repo_local: false, start: true, start_who: null }, result: { ...result, actions: [], lines: { ...result.lines, next, command: null, can_rerun: false } } }), at = h.indexOf('data-testid="card-change"'); return text(h.slice(at, h.indexOf('data-testid="card-see"', at))).replace(/^[^>]*>/, "").replace(/<[^>]*$/, "").replace("See what changed", "").trim(); };
    eq([card(goneSaid), card("Review it")], ["The change No pull request was opened. Compare the tries Show the timeline", "The change The branch is not on this computer, so start the work again from New work. Compare the tries Show the timeline"], "a run whose work is gone");
    const failed = read("overview", { verdict: "FAILED", effective_verdict: "FAILED", display_label: "FAILED" });
    if (/>Open the pull request<\/button>/.test(failed) || !failed.includes("so there is nothing to publish")) throw new Error("a FAILED run offers to open a pull request, or does not say why it cannot");
    // One story (2026-12-23): the page reads the server's one answer. Red if the to check button comes back when nothing is left to do, or if an unmeasured run counts zero proven.
    const told = (delivery: object, more: object = {}, over2: Record<string, unknown> = {}) => read("overview", over2, { result: { ...result, actions: [], lines: { ...result.lines, delivery: { url: null, at: null, can_open: false, say: "", ...delivery }, ...more } } });
    const merged = told({ state: "merged", url: "https://github.com/o/r/pull/112", at: "2026-12-23T22:09:37Z", say: "Pull request #112 was merged." }, { nothing: true, next: "Nothing to do: the pull request was merged", done: "all 5 things asked for are proven. Checked again 2026-12-24T03:35:26.516Z: nothing needed to change" }, { acceptance: ["a", "b"].map((line) => ({ line, status: "waiting", checks: 0, reason: null })) });
    for (const no of ["things to check</a>", "No pull request was opened.", ">Open the pull request<", "lk-btn lk-main", "0 of 2", "2026-12-24T03:35", "It is fair</button>", "draft pull request"]) ok0(!merged.includes(no), `a merged piece still says: ${no}`);
    for (const yes of ["https://github.com/o/r/pull/112", 'data-state="merged">Merged</span>', ">See the pull request</a>", "Not checked line by line", "Checked again ", "What was not proven when it ended"]) ok0(merged.includes(yes), `a merged piece does not say: ${yes}`);
    const same = told({ state: "unchanged", say: "Nothing changed, so there is no pull request." }, { no_open: { code: "nothing_to_publish", say: "Nothing changed, so there is no pull request." } });
    ok0(same.includes("Nothing changed, so there is no pull request.") && !same.includes("No pull request was opened.") && !same.includes(">Open the pull request<"), "a run that changed nothing");
    const policy = told({ state: "none", say: "No pull request was opened." }, { no_open: { code: "refused_by_policy", say: "A policy of this repository does not allow this pull request." } });
    ok0(policy.includes("No pull request was opened.") && !policy.includes(">Open the pull request<") && !policy.includes("Or from a terminal"), "refused by policy");
    const why = "A policy of this repository does not allow this pull request.", refused = text(renderToStaticMarkup(createElement(gh.DeliveryCard, { prUrl: null, prDraft: null, prState: null, checking: false, delivery: d.delivery, say: { url: null, at: null, can_open: false, say: "No pull request was opened.", state: "none" }, head: null, publish: { can: false, whyNot: why, busy: false, msg: null, onPublish: () => {} }, gone: false, primary: true })));
    ok0(refused.includes(why) && !refused.includes("Open the pull request") && !refused.includes("Or from a terminal"), "a sealed run refused by policy says why");
    ok0(!/>What is left<span[^>]*data-testid="count"/.test(merged) && />What is left<span[^>]*data-testid="count"/.test(over), "a merged piece has no count on What is left, an open one has");
    // the measured numbers stand with the result, one paragraph each, and a record without them shows none
    const said = "asked under 500 ms | before 810 ms | after 410 ms | met", worse = "p95 got worse with this change", numbers = told({ state: "none" }, { numbers: [{ asked: "under 500 ms", before: "810 ms", after: "410 ms", verdict: "met", said }], numbers_worse: [worse] }), leftOf = (h: string): string => h.slice(h.indexOf('data-testid="detail-left"'), h.indexOf('data-testid="card-change"'));
    ok0(leftOf(numbers).includes(`</p><p>${said}</p><p>${worse}</p>`) && !leftOf(told({ state: "none" })).includes("<p></p>"), "the numbers are not under the result");
    // a run that came after the merge: its one sentence and the way to the work; its own unmeasured lines never speak for the merged attempt
    const later = read("overview", { acceptance: [{ line: "a", status: "waiting", checks: 0, reason: null }] }, { work: { id: "w1", change_id: "chg-1", bucket: "delivered", state: "merged", waiting: null, ack: null, attempts: 2, runs: [], latest: { source_id: d.source_id, run_id: d.run_id }, shown: { source_id: d.source_id, run_id: "first" }, proof: { label: "tested", proven: 2, total: 2 }, lines: null, odd: null, app: null, trust: null } });
    ok0(later.includes("This run came after the work was merged.") && later.includes('href="#work/chg-1">Open the work</a>') && later.includes(">2 of 2</span>") && !later.includes("Not checked line by line"), "a later run of merged work");
    // what a command printed is folded under the plain sentence, wherever the page shows it
    const api = await import(join(ui, "api.ts")), st = await import(join(ui, "components/Status.tsx"));
    api.keepCommand("The pull request could not be opened.", "error: raw text (exit 2)");
    const note = renderToStaticMarkup(createElement(st.Note, { tone: "bad" }, "The pull request could not be opened. Try again."));
    ok0(/<details><summary[^>]*>What the command said<\/summary><pre[^>]*>error: raw text \(exit 2\)<\/pre><\/details>/.test(note), `the fold: ${note}`);
  });
  // The work page (lane 8, 12.0.0). Plants (each turned its leg red, then restored): the overview draws the tiles again (W1); WorkSummary's cost card back above the verdict (W1);
  // `again` asks for an issue ref (W2); a tab is a button again (W3); App.tsx steps on ArrowDown (W4).
  const router = await import(join(ui, "lib/router.ts")), wk = work.work[0], onWork = (section: string, over: Record<string, unknown> = {}): string => renderToStaticMarkup(createElement(wd.RunPage, { ...onLatest({ ...d, ...over }), r: { ...d, ...over }, d: { ...d, ...over }, err: null, section, back: null, onGone: () => {}, checks, decisions, events: [], result, work: wk, workPage: true, base: (x: string) => `#work/chg-1${x === "overview" ? "" : `/${x}`}` }));
  await leg("W1 the work page opens on the result and the next step; attempts and cost are under Details, closed; no tile repeats a tab", () => {
    const over = onWork("overview", { receipt: null }), rec = onWork("history"), v = over.indexOf('data-testid="detail-left"'), now = over.indexOf('data-testid="card-change"'), tabs = over.indexOf('data-testid="tabs"');
    ok0(v > 0 && now > v && tabs > now && over.includes(`<p>${result.lines.next}</p>`), "no result or next step before the tabs"); ok0(!/class="tiles"|class="card fact"/.test(over), "tiles repeat the tabs");
    // attempts and rounds are under History; cost and time are under Details, which an old cost address opens
    ok0(rec.includes("Attempts") && !over.includes(">Attempts<"), "the attempts are not under History only");
    ok0(onWork("cost").includes("Time and money by step") && !over.includes("Time and money by step"), "where the time and money went is not under Details only");
    ok0(over.indexOf("No pull request was opened.") > v, "the pull request is above the result");
  });
  // Two pieces of work started from words, read through the server's own routes: failed with no pull request, and unproven with its pull request open.
  const words = async (run: string, end: Record<string, unknown>) => {
    const evs = [["run.started", null, { task_source: "text", origin_repo: "acme/api", issue_ref: null }], ["stage.completed", "intake", { title: "Redesign the settings page", task: "Redesign the settings page" }], ["receipt.sealed", null, { receipt_sha256: "a".repeat(64), signed: false, verdict: end.verdict, not_proven: end.not_proven }], ["run.completed", null, end]].map(([type, stage, data], seq) => ({ v: 1, seq, ts: "2026-12-20T10:00:00Z", run, type, stage, data }));
    await send("POST", "/v1/ingest", { source: "8fc4ef0141d25c4e", run_id: run, events: evs });
    const at = `/v1/runs/8fc4ef0141d25c4e/${run}`, r = await (await send("GET", at)).json(), res = await (await send("GET", `${at}/result`)).json();
    return { res, html: renderToStaticMarkup(createElement(wd.RunPage, { ...onLatest(r), r: { ...r, receipt: null }, d: { ...r, receipt: null }, err: null, section: "overview", back: null, onGone: () => {}, checks: await (await send("GET", `${at}/checks`)).json(), decisions: null, events: [], result: res })) };
  };
  const failing = "reviewer finding still open after the fix: DEFECT: The save button does nothing.";
  const failedWords = await words("e10-words-failed", { verdict: "FAILED", not_proven: ["a check fails: settings.test.ts"] }), openWords = await words("e10-words-open", { verdict: "NOT_PROVEN", not_proven: [failing], pr_url: "https://github.com/acme/api/pull/9", pr_draft: true });
  await leg("W2 a failed run from a brief whose repository this Hub does not know names what can work, not a start", () => {
    ok0(!/>Start it again</.test(failedWords.html) && failedWords.res.actions.find((x: { id: string }) => x.id === "start_again")?.instead === "This Hub no longer knows the repository of this run, so it cannot start it again.", `a start that cannot work is offered: ${JSON.stringify(failedWords.res.actions)}`); ok0(/<p>This Hub no longer knows the repository of this run[^<]*start the task from New work/.test(failedWords.html), `the next step: ${failedWords.res.lines?.next}`);
  });
  await leg("W2b a brief whose pull request is open whose record this Hub does not hold is not offered Start it again; Review the pull request and the one sentence of what a start does stand in its place", () => {
    ok0(!/>(Start it again|Have Loki fix [^<]*)</.test(openWords.html.replace(/<button[^>]* (aria-)?disabled="[^>]*>[^<]*<\/button>/g, "")), "a start on an open draft"); ok0(openWords.res.actions.every((a: { id: string }) => a.id !== "start_again") && openWords.res.lines.can_rerun === false, `the server offers a start: ${JSON.stringify(openWords.res.actions)}`);
    ok0(/<a class="lk-btn lk-main" href="https:\/\/github.com\/acme\/api\/pull\/9"[^>]*>Review the pull request<\/a>/.test(openWords.html), "no Review the pull request");
    ok0(openWords.html.includes("<p>Start it again with the same words on the machine it ran on; it goes on with the open pull request</p>"), `no sentence: ${openWords.res.lines.next}`);
  });
  await leg("W3 every tab has an address and the digit keys count them all; an old address of a tab that is under Details opens Details", async () => {
    const all4 = { diff_stat: { base: "a", head: "b", files: [{ path: "a.ts", added: 1, removed: 0 }], added: 1, removed: 0 } }, over = onWork("overview", all4), nav = /<nav class="lk-tabs[\s\S]*?<\/nav>/.exec(over)![0];
    const keys = (await import(join(ui, "components/Palette.tsx"))).paletteActions({ repos: [], org: false, onNew: () => {}, onToggleTheme: () => {} }).find((x: { label: string }) => x.label === "Open one tab of a piece of work");
    eq(keys.cli, `1 to ${(nav.match(/<a /g) ?? []).length}`, "the search names a key for each tab there is");
    ok0(!nav.includes("<button"), "a tab is a button"); eq([...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), ["#work/chg-1", "#work/chg-1/promised", "#work/chg-1/activity"], "the tabs");
    eq([router.parse("#work/chg-1/proof").work, router.parse("#work/chg-1/history").work, router.parse("#run/s/r/proof").run, router.href.work("chg-1", "history")], [{ id: "chg-1", section: "proof" }, { id: "chg-1", section: "history" }, { source: "s", run: "r", section: "proof" }, "#work/chg-1/history"], "routes");
    ok0(/href="#work\/chg-1\/activity"[^>]*aria-current="page"/.test(onWork("proof")) && !/href="#work\/chg-1"[^>]*aria-current/.test(onWork("proof")), "the open tab is not marked");
    for (const [s, at] of [["history", "\\/activity"], ["rounds", "\\/activity"], ["cost", ""]] as const) { const h = onWork(s); ok0(/aria-expanded="true"/.test(h) && new RegExp(`href="#work\\/chg-1${at}"[^>]*aria-current="page"`).test(h), `${s} does not open its fold`); }
    ok0(/href="#work\/chg-1\/activity"[^>]*aria-current="page"/.test(onWork("record")), "the signed record is not under History");
  });
  // Plants (each turned its leg red, then restored): liveSpend reads the first spend.now and not the newest (L1); a null usd reads as $0.00 (L1); the over-the-quote line stops at 1x (L1); spend.now is not kept (L1).
  await leg("L1 a running work page shows the dollars so far from the newest spend.now, says not measured for null, and only says it when the spend passes twice the quote", async () => {
    const at = (seq: number, data: Record<string, unknown>) => ({ seq, ts: "2026-12-20T10:00:00Z", type: "spend.now", stage: null, data });
    const det = await import(join(ui, "lib/detail.ts"));
    eq(det.liveSpend([]), null, "none arrived: nothing new is drawn");
    eq(det.liveSpend([at(1, { usd: 0.4, quoted_usd: 3, sessions: 1 }), at(2, { usd: 2.5, quoted_usd: 3, sessions: 2 })]), { now: "$2.50 so far.", quote: null }, "the newest one, under the quote");
    eq(det.liveSpend([at(1, { usd: 6.5, quoted_usd: 3, sessions: 2 })]), { now: "$6.50 so far.", quote: "That is more than twice the $3.00 the start quoted. It goes on until it ends or you stop it." }, "over twice the quote: said, never stopped");
    eq(det.liveSpend([at(1, { usd: 6, quoted_usd: 3, sessions: 2 })])?.quote, null, "exactly twice is not more");
    eq(det.liveSpend([at(1, { usd: null, quoted_usd: null, sessions: 0 })]), { now: "Nothing is measured yet.", quote: null }, "null is not measured, never $0.00");
    ok0(det.keepEvent(at(1, {})), "spend.now is not kept by the page");
    const live = { status: "running", verdict: null, effective_verdict: null, ended_at: null, current_stage: "implement", cost_usd: null, partial_usd: null };
    const runPage = renderToStaticMarkup(createElement(wd.RunPage, { ...onLatest({ ...d, ...live }), r: { ...d, ...live }, d: { ...d, ...live }, err: null, section: "open", back: null, onGone: () => {}, events: [at(1, { usd: 6.5, quoted_usd: 3, sessions: 2 })] }));
    ok0(text(runPage).includes("$6.50 so far.") && text(runPage).includes("more than twice the $3.00 the start quoted") && text(runPage).includes("$6.50 spent"), "the running page does not show the live dollars");
  });
  await leg("W4 the arrow keys scroll: j and k step the lists, no page answers an arrow to change the open work", () => {
    for (const f of ["App.tsx", "components/Checks.tsx", "components/Goals.tsx", "components/WorkList.tsx"]) ok0(!/Arrow(Up|Down)/.test(readFileSync(join(ui, f), "utf8")), `${f} answers an arrow`);
  });
  t.close(); rmSync(dir, { recursive: true, force: true });
  if (prevAllow === undefined) delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES; else process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = prevAllow;
}

// Hub wiring (rel-hub-final, 2026-12-09): the UI calls the four Hub routes (decisions.ts, steer.ts, contract.ts, runners.ts) with exactly the paths and
// bodies the server reads, and a refusal reaches the page in the server's own words. fetch is replaced by a recorder for the legs below; the contract
// legs send the client's request through the real contract and start routes (stub dry run, stub spawn), so a body the route would refuse fails here.
// Planted defects (each applied uncommitted on top of commit 87d7cdf43, then restored with git checkout of that file; each turned only its own leg
// red, run 2026-12-09): see tests/min/control-ui.sh.
{
  const api = await import(join(ui, "api.ts"));
  const ci = await import(join(ui, "components/CheckItems.tsx"));
  const sv = await import(join(ui, "components/Steer.tsx"));
  const nwc = await import(join(ui, "components/StartBox.tsx"));
  const rv = await import(join(ui, "components/Runners.tsx"));
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
  const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  type Sent = { method: string; path: string; body: unknown; ct: string | null };
  let sent: Sent[] = [];
  let answer: (s: Sent) => Response | Promise<Response> = () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  const realFetch = globalThis.fetch;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input), h = new Headers(init.headers ?? {});
    const s: Sent = { method: (init.method ?? "GET").toUpperCase(), path: url.replace(/^https?:\/\/[^/]+/, ""), body: typeof init.body === "string" ? JSON.parse(init.body || "null") : null, ct: h.get("content-type") };
    sent.push(s);
    return answer(s);
  }) as typeof fetch;
  const html = (el: unknown): string => renderToStaticMarkup(el);
  const item = (o: Record<string, unknown> = {}) => ({ id: "a1b2c3d4e5f60718", kind: "weakened or changed tests", plain: "An existing test was changed.", file: "src/x.test.ts", raw: "weakened test: src/x.test.ts", decision: null, decided_by: null, decided_at: null, note: null, ...o });
  const dec = (o: Record<string, unknown> = {}) => ({ source_id: "s", run_id: "r", display_label: "TESTED", decidable: true, receipt_sha256: "f".repeat(64), pr_url: "https://github.com/o/r/pull/7", items: [item()], all_fair: false, decisions: [], ready: null, ...o });
  const view = (d: unknown, extra: Record<string, unknown> = {}) => html(createElement(ci.DecisionsView, { dec: d, checks: [], busy: false, msg: null, retry: {}, onDecide: () => {}, onReady: () => {}, onSendBack: () => {}, ...extra }));

  // Plants (each turned its leg red, then restored): the button is drawn for one item; it is drawn on a run that takes no decisions; it counts items already decided.
  await leg("B1 two or more undecided items get one Mark all fair button; one item, a run that takes no decisions, and every item decided do not", () => {
    const three = dec({ items: [item({ id: "a1" }), item({ id: "a2" }), item({ id: "a3", decision: "fair" })] });
    ok0(view(three, { onAll: () => {} }).includes(">Mark all 2 fair</button>"), "no Mark all 2 fair for two undecided items");
    for (const [w, d, extra] of [["one item", dec(), { onAll: () => {} }], ["not decidable", dec({ decidable: false, items: [item({ id: "a1" }), item({ id: "a2" })] }), { onAll: () => {} }], ["all decided", dec({ items: [item({ id: "a1", decision: "fair" }), item({ id: "a2", decision: "fair" })] }), { onAll: () => {} }], ["no handler", three, {}]] as const)
      ok0(!view(d, extra).includes("Mark all"), `${w}: a Mark all button`);
  });
  await leg("B1b Mark all fair posts one fair decision for each undecided item and none for a decided one, and stops with the server's reason when one is refused", async () => {
    const items = [item({ id: "a1" }), item({ id: "a2", decision: "fair" }), item({ id: "a3" }), item({ id: "a4" })], post = (id: string, d: "fair" | "not_fair") => api.postDecision("s", "r", id, d);
    sent = []; answer = () => json({ ok: true, existing: false, decision: {}, all_fair: false, retry: null });
    eq(await ci.markAllFair(items, post), "Recorded: 3 items are fair.", "the message");
    eq(sent.map((x) => [x.method, x.path, x.body]), ["a1", "a3", "a4"].map((id) => ["POST", "/v1/runs/s/r/decisions", { item: id, decision: "fair" }]), "one post for each undecided item");
    sent = []; answer = (x) => ((x.body as { item?: string } | null)?.item === "a3" ? json({ error: "Decisions are taken only on a run labelled TESTED.", code: "not_decidable" }, 409) : json({ ok: true, existing: false, decision: {}, all_fair: false, retry: null }));
    let said = ""; try { await ci.markAllFair(items, post); } catch (e) { said = (e as Error).message; }
    ok0(said.includes("TESTED"), `the refusal is not said: ${said}`); eq(sent.length, 2, "it stops at the refused item");
  });
  await leg("B1c Mark all fair reads the decisions again first and leaves alone an item that was decided since the page read it, or that the page never showed", async () => {
    const shown = [item({ id: "a1" }), item({ id: "a2" })], now = [item({ id: "a1", decision: "not_fair" }), item({ id: "a2" }), item({ id: "a3" })];
    const posted: string[] = [];
    eq(await ci.markAllFair(shown, async (id: string) => { posted.push(id); }, async () => ({ items: now })), "Recorded: 1 item is fair.", "the message");
    eq(posted, ["a2"], "only the item still undecided that this page showed");
  });
  await leg("B1d a check whose command was not read here is not said to be unrecorded, and the edit can be scrolled from the keyboard", () => {
    const notrun = (cmd: Record<string, unknown>) => view(dec({ items: [item({ kind: "check not run" })] }), { checks: [item({ kind: "check not run", ...cmd })] });
    ok0(!notrun({}).includes("did not record the command"), "an unread command is said to be unrecorded");
    ok0(notrun({ cmd: null }).includes("did not record the command"), "a command the run did not record is not said");
    ok0(html(createElement(ci.ItemReading, { it: item({ diff: { lines: ["+x"], added: 1, removed: 0, truncated: false } }), full: true })).includes('class="lk-code lk-tall" tabindex="0"'), "the edit box takes no focus");
  });
  await leg("hub wiring: To check calls GET and POST decisions, ready and the returned retry request with the server's paths and bodies", async () => {
    sent = []; answer = (s) => json(s.path.endsWith("/decisions") && s.method === "POST" ? { ok: true, existing: false, decision: {}, all_fair: false, retry: { method: "POST", path: "/v1/runs/s%201/r/retry", headers: {}, body: {}, note: "n", note_carried: false } } : s.method === "GET" ? dec() : { ok: true });
    await api.getDecisions("s 1", "r");
    const r = await api.postDecision("s 1", "r", "a1b2c3d4e5f60718", "not_fair", "  keep the old assertion ");
    await api.postDecision("s 1", "r", "a1b2c3d4e5f60718", "fair");
    await api.markReady("s 1", "r");
    await api.sendBack(r.retry);
    const requestId = (sent.at(-1)?.body as { request_id?: string })?.request_id;
    ok0(requestId && /^\w{8}-\w{4}-4\w{3}-\w{4}-\w{12}$/.test(requestId), "send back carries a retry UUID");
    eq(sent.map((x) => [x.method, x.path, x.body, x.ct]), [
      ["GET", "/v1/runs/s%201/r/decisions", null, null],
      ["POST", "/v1/runs/s%201/r/decisions", { item: "a1b2c3d4e5f60718", decision: "not_fair", note: "keep the old assertion" }, "application/json"],
      ["POST", "/v1/runs/s%201/r/decisions", { item: "a1b2c3d4e5f60718", decision: "fair" }, "application/json"],
      ["POST", "/v1/runs/s%201/r/ready", {}, "application/json"],
      ["POST", "/v1/runs/s%201/r/retry", { request_id: requestId }, "application/json"],
    ], "calls");
    sent = [];
    let refused = "";
    await api.sendBack({ method: "POST", path: "/v1/start", headers: {}, body: {}, note: "", note_carried: false }).catch((e: Error) => { refused = e.message; });
    if (!refused || sent.length) throw new Error("a retry request naming another route was sent");
  });
  await leg("retry reconciliation: same-tab refresh, exact inputs, sign-in isolation and expiry", async () => {
    const g = globalThis as { localStorage?: unknown; sessionStorage?: unknown };
    const saved = [g.localStorage, g.sessionStorage], values = new Map<string, string>();
    let token = "fixture-sign-in-one";
    g.localStorage = { getItem: () => token };
    g.sessionStorage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
    const source = "retry-fixture-source", run = "retry-fixture-run", note = "private retry wording";
    const send = (value = note) => api.remarkRun(source, run, value);
    const refusal = (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);
    try {
      sent = []; answer = () => json({ code: "commit_unknown" }, 500);
      ok0((await refusal(send())).includes("did not confirm"), "reports the unknown outcome");
      const original = sent[0]?.body;
      const [storageKey] = values.keys();
      const stored = JSON.stringify([...values]);
      ok0(storageKey && values.size === 1 && [source, run, note, token].every(secret => !stored.includes(secret)), "storage contains only opaque retry metadata");
      api.forgetAnswers();
      ok0((await refusal(send("different note"))).includes("original inputs") && sent.length === 1, "changed inputs cannot reuse an unresolved retry");
      token = "fixture-sign-in-two";
      answer = () => json({ ok: true, item_id: "second-user" });
      await send();
      ok0(JSON.stringify(sent[1]?.body) !== JSON.stringify(original), "another sign-in receives its own retry UUID");
      token = "fixture-sign-in-one";
      answer = () => json({ ok: true, deduped: true, item_id: "original" });
      eq((await send()).item_id, "original", "the original result is returned to its sign-in");
      eq(sent[2]?.body, original, "recovered bytes contain the original UUID and input");
      eq(values.size, 0, "definitive result clears persisted identity");
      answer = () => json({ code: "commit_unknown" }, 500);
      await refusal(send());
      ok0(JSON.stringify(sent[3]?.body) !== JSON.stringify(original), "a new intentional retry receives a fresh UUID");
      const expired = JSON.parse(values.get(storageKey!)!);
      values.set(storageKey!, JSON.stringify({ ...expired, expires: Date.now() - 1 }));
      api.forgetAnswers();
      ok0((await refusal(send())).includes("expired") && sent.length === 4 && values.size === 0, "expiry holds the next submission and discards the old identity");
    } finally {
      api.forgetAnswers();
      [g.localStorage, g.sessionStorage] = saved;
    }
  });
  await leg("hub wiring: To check shows who decided and when, a stale decision as stale, the ready button only when every item is fair, and a refusal in the server's words", async () => {
    const fresh = view(dec());
    if (!fresh.includes(">It is fair</button>") || !fresh.includes(">Not fair</button>") || !fresh.includes("Not decided yet.")) throw new Error("an undecided item lacks its two buttons");
    if (fresh.includes(">Mark the pull request ready</button>")) throw new Error("the ready button shows before every item is fair");
    const fair = view(dec({ items: [item({ decision: "fair", decided_by: "local", decided_at: "2026-12-09T10:00:00Z" })], all_fair: true }));
    if (!fair.includes("Decided fair by the owner of this Control Plane") || !fair.includes("2026-12-09 10:00 UTC")) throw new Error("who decided and when are not shown");
    if (!/<button type="button" class="lk-btn lk-main"[^>]*>Mark the pull request ready<\/button>/.test(fair)) throw new Error("no primary ready button when every item is fair");
    const stale = view(dec({ decisions: [{ id: 1, item_id: "a1b2c3d4e5f60718", item_kind: "k", item_file: null, decision: "fair", note: null, by: "local", at: "2026-12-08T09:00:00Z", receipt_sha256: "e".repeat(64), stale: true }] }));
    if (!stale.includes("Stale:") || !stale.includes("decide again")) throw new Error("a decision on an earlier receipt is not shown as stale");
    const nf = view(dec({ items: [item({ decision: "not_fair", decided_by: "local", decided_at: "2026-12-09T10:00:00Z" })] }), { retry: { a1b2c3d4e5f60718: { method: "POST", path: "/v1/runs/s/r/retry", headers: {}, body: {}, note: "", note_carried: false } } });
    // The retry route carries the decision's note to the new run as a direction (decisions.ts retryPayload, note_carried true), and the page says so.
    if (!nf.includes("Send back: restore the original test and rerun") || !nf.includes("the note on this decision goes to the new run as a direction")) throw new Error("Not fair does not offer Send back, or does not say the note goes to the new run");
    const words = view(dec({ no_send_back: "Finish it in the pull request.", items: [item({ decision: "not_fair", decided_by: "local", decided_at: "2026-12-09T10:00:00Z" })] }));
    if (words.includes("Send back") || !/<p[^>]*>Finish it in the pull request\.<\/p>/.test(words)) throw new Error("Send back is offered where a new start would open a second pull request, or the reason is not said");
    if (view(dec({ decidable: false, display_label: "NOT_PROVEN" })).includes(">It is fair</button>")) throw new Error("decide buttons on a run that cannot take decisions");
    const text = "only a finished run labelled TESTED with a sealed receipt can be marked ready";
    answer = () => json({ error: text, code: "not_ready_for_review" }, 409);
    let m = ""; await api.markReady("s", "r").catch((e: Error) => { m = e.message; });
    eq(m, `${text}. Reload the page to see where it stands.`, "the refusal message");
    if (!view(dec(), { msg: { t: m, bad: true } }).includes(text)) throw new Error("the refusal is not on the page");
    answer = () => json({ error: "the run has no GitHub pull request", code: "no_pull_request" }, 409);
    m = ""; await api.markReady("s", "r").catch((e: Error) => { m = e.message; });
    eq(m, "the run has no GitHub pull request. Reload the page to see where it stands.", "no pull request refusal");
  });
  await leg("hub wiring: the running view's steer box posts { text } to steer and {} to stop-after-step, shows the 2000 cap, and only what the server allows", async () => {
    sent = []; answer = (s) => json(s.method === "GET" ? { feed: [], can_steer: true, why_not: null, can_stop_after_step: true } : { ok: true, id: "x", rev: 1, status: "received", feed: "" }, s.method === "GET" ? 200 : 202);
    await api.getSteer("s", "r"); await api.postSteer("s", "r", "keep the API"); await api.stopAfterStep("s", "r");
    eq(sent.map((x) => [x.method, x.path, x.body, x.ct]), [["GET", "/v1/runs/s/r/steer", null, null], ["POST", "/v1/runs/s/r/steer", { text: "keep the API" }, "application/json"], ["POST", "/v1/runs/s/r/stop-after-step", {}, "application/json"]], "calls");
    const st = (o: Record<string, unknown>, text = "") => html(createElement(sv.SteerView, { st: { feed: [], can_steer: true, why_not: null, can_stop_after_step: true, ...o }, text, busy: false, msg: null, onText: () => {}, onSend: () => {}, onStopAfterStep: () => {} }));
    const open = st({}, "abc");
    if (!open.includes("3 of 2000 characters") || !open.includes(">Stop after this step</button>") || /<button[^>]*disabled[^>]*>Send</.test(open)) throw new Error("the open box lacks the count, Send or Stop after this step");
    if (!/<button[^>]*disabled="true"[^>]*>Send<\/button>/.test(st({}, "x".repeat(2001)))) throw new Error("Send is not disabled over 2000 characters");
    eq(api.steerLength("\u{1F600}a"), 2, "the cap counts characters as the server does");
    const pend = st({ can_steer: false, why_not: "direction_pending", can_stop_after_step: false, feed: [{ kind: "direction", id: "x", at: "2026-12-09T10:00:00Z", actor: "local", status: "received", line: "direction received", preview: "keep the API" }] });
    if (pend.includes("<textarea") || !pend.includes("Direction received.") || !pend.includes("direction received: &quot;keep the API&quot;")) throw new Error("a pending direction does not read direction received");
    if (pend.includes("Stop after this step</button>")) throw new Error("Stop after this step is drawn when the server says it cannot");
    const done = st({ can_steer: false, why_not: "run_not_running", can_stop_after_step: false, feed: [{ kind: "direction", id: "x", at: "2026-12-09T10:00:00Z", actor: "local", status: "not_applied", line: "direction not applied: the run ended before a plan or implement session read it" }] });
    if (!done.includes("direction not applied: the run ended")) throw new Error("not applied is not shown");
    answer = () => json({ error: "a direction is already waiting for this run; send the next one after the run has read it", code: "direction_pending" }, 409);
    let m = ""; await api.postSteer("s", "r", "again").catch((e: Error) => { m = e.message; });
    eq(m, "a direction is already waiting for this run; send the next one after the run has read it", "steer refusal");
  });

  const { Hono } = await import(join(ROOT, "packages/control-plane/node_modules/hono/dist/index.js"));
  const { openDb } = await import(join(ROOT, "packages/control-plane/src/db/migrate.ts"));
  const auth = await import(join(ROOT, "packages/control-plane/src/server/auth.ts"));
  const { mount: mountStart } = await import(join(ROOT, "packages/control-plane/src/server/routes/start.ts"));
  const CT = await import(join(ROOT, "packages/control-plane/src/server/routes/contract.ts"));
  const { db: cdb } = openDb(":memory:");
  const ch = new Hono(), cspawns: string[][] = [];
  let dryOut = { exit: 0 as number | null, stdout: "", stderr: "", timedOut: false };
  const cctx = { app: ch, act: ch, db: cdb, repoDir: ROOT, peerIsLoopback: auth.peerIsLoopback, startBin: "loki",
    local: (c: { req: { header: (n: string) => string | undefined } }) => auth.peerIsLoopback(c) && auth.isLoopbackHost(c.req.header("host")) && (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json"),
    spawnImpl: async (argv: string[], _cwd: string, onExit: () => void) => { cspawns.push(argv); onExit(); return { pid: 4343 }; } };
  mountStart(cctx);
  CT.registerContract(cctx, { runDryRun: async () => dryOut });
  const { mountRepos } = await import(join(ROOT, "packages/control-plane/src/server/repos.ts"));
  mountRepos(ch, cdb, auth.peerIsLoopback, ROOT, async () => ({ code: 1, stdout: "", stderr: "gh is not called here" }));
  const toRoute = async (s: Sent) => ch.fetch(new Request(`http://127.0.0.1${s.path}`, { method: s.method, headers: { host: "127.0.0.1", ...(s.ct ? { "content-type": s.ct } : {}) }, body: s.body === null ? undefined : JSON.stringify(s.body) }), { requestIP: () => ({ address: "127.0.0.1" }) });
  const contractJson = { ok: true, exit: 0, reason: null, acceptance: [{ line: "GET /health returns 200", source: "task" }], merges: { state: "yes", action: "keep", target: "origin/main", line: null }, estimate: { usd_low: 0.12, usd_high: 0.39, minutes: 4, source: "rough_prior" }, cannot: ["It cannot open a pull request: this checkout has no GitHub origin."] };
  await leg("hub wiring: See what it promises first sends { input, repo, options } the contract route accepts, and Start with this starts that plan", async () => {
    sent = []; answer = toRoute; dryOut = { exit: 0, stdout: `${JSON.stringify(contractJson)}\n`, stderr: "", timedOut: false };
    const base = ROOT.replace(/\/+$/, "").split("/").pop()!;
    const v = await api.previewContract("add a health route", base, { provider: "claude", budget: "5", roles: { plan: "opus" } });
    eq(sent[0]!.body, { input: "add a health route", repo: base, options: { provider: "claude", budget: "5", roles: { plan: "opus" } } }, "preview body");
    eq([v.acceptance.length, v.merges?.state, v.estimate?.usd_high, v.cannot.length, v.state], [1, "yes", 0.39, 1, "ready"], "the contract the route kept");
    const back = await (await toRoute({ method: "GET", path: `/v1/contract/${v.id}`, body: null, ct: null })).json();
    eq([back.id, back.command, back.state], [v.id, v.command, "ready"], "kept by the server under its id");
    const started = await api.startContract(v.id);
    eq([sent[1]!.method, sent[1]!.path, sent[1]!.body, started.pid, started.contract_id], ["POST", `/v1/contract/${v.id}/start`, {}, 4343, v.id], "start call");
    if (!cspawns.at(-1)!.includes("add a health route")) throw new Error("the started plan is not the previewed one");
    const card = html(createElement(nwc.ContractCard, { c: v, busy: false, onStart: () => {}, onChange: () => {} }));
    for (const t of ["GET /health returns 200", "The branch merges into origin/main", "$0.12 to $0.39, about 4 minutes", "It cannot open a pull request", ">Start with this</button>", ">Change something</button>"]) if (!card.includes(t)) throw new Error(`the contract card lacks: ${t}`);
    if (card.replace(/<details[\s\S]*?<\/details>/g, "").includes(v.id)) throw new Error("the contract id shows outside Details");
  });
  await leg("hub wiring: the preview shows the cost limit, a fact stated twice as disputed, a run shows its recorded agreement, and no approval before a start", async () => {
    sent = []; answer = toRoute; dryOut = { exit: 0, stdout: `${JSON.stringify(contractJson)}\n`, stderr: "", timedOut: false };
    const words = "add a health route\nOwner: asha\nOwner: ben";
    const v = await api.previewContract(words, undefined, { budget: "5" });
    const card = html(createElement(nwc.ContractCard, { c: v, busy: false, onStart: () => {}, onChange: () => {} }));
    for (const t of ["Cost limit: $5.00 for this start.", "Disputed facts. owner: the goal says &quot;asha&quot; and also &quot;ben&quot;.", "Not recorded yet: nothing has started"]) if (!card.includes(t)) throw new Error(`the contract card lacks: ${t}`);
    const none = await api.previewContract("add a health route\nOwner: asha\nOwner: asha", undefined, {});
    const plain = html(createElement(nwc.ContractCard, { c: none, busy: false, onStart: () => {}, onChange: () => {} }));
    if (plain.includes("Disputed") || !plain.includes("Cost limit: none set on this start.")) throw new Error("one value stated twice reads as disputed, or an unset limit is not said");
    const { runAgreement, GoalAgreement } = await import(join(ROOT, "packages/control-plane/ui/src/components/Agreement.tsx"));
    const kept = runAgreement([{ type: "run.started", data: { agreement: { ...v.agreement, limits: ["spend at most $5.00"] } } }, { type: "run.started", data: { agreement: { goal_sha256: "a".repeat(64) } } }]);
    if (!kept || !html(createElement(GoalAgreement, { agreement: kept, status: "recorded", now: Date.now() })).includes("spend at most $5.00")) throw new Error("a run's recorded agreement and limits are not shown");
    if (runAgreement([{ type: "run.started", data: { agreement: { goal_sha256: "a".repeat(64), approval: {} } } }])) throw new Error("a digest alone is drawn as an agreement");
    const { plainRefusal } = await import(join(ROOT, "packages/control-plane/ui/src/lib/issues.ts"));
    let m = ""; await api.startContract(`ctr_${"0".repeat(24)}`).catch((e: Error) => { m = e.message; });
    if (!plainRefusal(m).includes("That preview can no longer be started.")) throw new Error(`a preview the Hub no longer holds is told as: ${plainRefusal(m)}`);
  });
  await leg("hub wiring: a failed contract preview shows the server's plain reason", async () => {
    sent = []; answer = toRoute; dryOut = { exit: 1, stdout: `${JSON.stringify({ ...contractJson, ok: false, reason: "this folder is not a git repository" })}\n`, stderr: "", timedOut: false };
    let m = ""; await api.previewContract("add a health route", undefined, {}).catch((e: Error) => { m = e.message; });
    eq(m, "this folder is not a git repository", "reason");
    eq(sent[0]!.body, { input: "add a health route" }, "no empty repo or options keys");
  });
  await leg("hub wiring: New work's default repository, and the one Hand in work opens on, is a value both the start route and the contract route accept", async () => {
    const dw = await import(join(ui, "lib/data.ts")), { mkdtempSync, mkdirSync } = await import("node:fs"), apiDir = join(mkdtempSync(join((await import("node:os")).tmpdir(), "loki-choices-")), "api");
    mkdirSync(apiDir); Bun.spawnSync(["git", "init", "-q", apiDir]); // a checkout of its own: only those are listed (repos.ts repoNames)
    const nwm = await import(join(ui, "components/StartBox.tsx"));
    const sql = (cdb as unknown as { $client: { query: (q: string) => { run: (...a: unknown[]) => void } } }).$client;
    sql.query("insert or ignore into local_repos (source_id, realpath, name, discovered_at) values (?, ?, ?, ?)").run("0123456789abcdef", apiDir, "api", "2026-12-09T00:00:00Z");
    sent = []; answer = toRoute; dryOut = { exit: 0, stdout: `${JSON.stringify(contractJson)}\n`, stderr: "", timedOut: false };
    const was = process.env["LOKI_CONTROL_ALLOW_TMP"]; process.env["LOKI_CONTROL_ALLOW_TMP"] = "1"; // the made checkout lives in the temp folder
    const choices = dw.startChoices(await api.getRepos(), ["acme/api", "o/r"]);
    const base = ROOT.replace(/\/+$/, "").split("/").pop()!;
    eq(choices, [{ value: base, label: base }, { value: "api", label: "acme/api" }], "accepted values, origin names as labels, o/r (no checkout) left out");
    const picks = [nwm.initialRepo(choices, null), nwm.initialRepo(choices, "acme/api"), nwm.initialRepo(choices, "o/r")];
    eq(picks, [{ value: base, missing: null }, { value: "api", missing: null }, { value: base, missing: "o/r" }], "default, Hand in work on acme/api, Hand in work on a repository with no checkout");
    for (const p of picks) {
      const st = await toRoute({ method: "POST", path: "/v1/start", body: { target: "add a health route", repo: p.value }, ct: "application/json" });
      if (st.status !== 200) throw new Error(`start refused ${p.value}: ${st.status} ${await st.text()}`);
      await api.previewContract("add a health route", p.value, {});
    }
    const bad = await toRoute({ method: "POST", path: "/v1/start", body: { target: "add a health route", repo: "acme/api" }, ct: "application/json" });
    eq(bad.status, 400, "an origin name is refused, which is why it is never sent");
    if (was === undefined) delete process.env["LOKI_CONTROL_ALLOW_TMP"]; else process.env["LOKI_CONTROL_ALLOW_TMP"] = was;
  });
  await leg("hub wiring: Runners reads the registry's fields and Forget is a DELETE with a JSON content type, drawn only on a gone reported runner for the owner", async () => {
    sent = []; answer = () => json({ ok: true, forgotten: "rn_abcdefghijklmnop" });
    await api.forgetRunner("rn_abcdefghijklmnop");
    eq(sent.map((x) => [x.method, x.path, x.ct]), [["DELETE", "/v1/runners/rn_abcdefghijklmnop", "application/json"]], "forget call");
    const rn = (o: Record<string, unknown>) => ({ id: "rn_abcdefghijklmnop", name: "laptop", kind: "cli", version: "11.211.2", running: 0, capacity: null, holding: null, last_heard_at: "2026-12-09T10:00:00Z", state: "live", version_behind: false, identity: "reported", source: null, ...o });
    const rows = [rn({}), rn({ id: "rn_qqqqqqqqqqqqqqqq.queue", name: "pool", kind: "queue", running: 1, capacity: 4, holding: 1, version: "11.210.0", version_behind: true, state: "quiet" }), rn({ id: "rn_gggggggggggggggg", name: "old-ci", kind: "ci", state: "gone" }), rn({ id: "source:0123456789abcdef", name: "unnamed runner (older Loki)", kind: "unknown", identity: "none", state: "gone", version: null })];
    const d = { rows, thresholds: { live_s: 180, gone_s: 86400 }, err: null, missing: false, fleet: null };
    const page = html(createElement(rv.RunnersView, { d, origin: null, owner: true })), ok2 = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
    for (const t of [">Live<", ">Quiet<", ">Gone<", "behind"]) if (!page.includes(t)) throw new Error(`the runners page lacks: ${t}`);
    // the rest of a runner is in the panel its row opens (13.18.0)
    const panel = (id: string, owner = true): string => html(createElement(rv.RunnersView, { d, origin: null, owner, query: { open: id } }));
    for (const [id, t] of [["rn_abcdefghijklmnop", "a person&#x27;s CLI"], ["rn_qqqqqqqqqqqqqqqq.queue", "queue worker"], ["rn_qqqqqqqqqqqqqqqq.queue", "behind the newest"], ["rn_qqqqqqqqqqqqqqqq.queue", "Current activity is unknown"], ["rn_abcdefghijklmnop", "Live: heard in the last 3 minutes"]] as const) if (!panel(id).toLowerCase().includes(t.toLowerCase())) throw new Error(`the panel of ${id} lacks: ${t}`);
    eq(rows.map((r) => /Forget this runner<\/button>/.test(panel(r.id))), [false, false, true, false], "Forget only on the one gone reported runner");
    ok2(!rows.some((r) => /Forget this runner<\/button>/.test(panel(r.id, false))), "Forget for a non-owner");
    answer = () => json({ error: "this runner is live (last heard 2026-12-09T10:00:00Z); only a gone runner can be forgotten", code: "runner_not_gone", state: "live" }, 409);
    let m = ""; await api.forgetRunner("rn_abcdefghijklmnop").catch((e: Error) => { m = e.message; });
    if (!m.startsWith("this runner is live")) throw new Error(`refusal: ${m}`);
    answer = () => json({ error: "runner not found", code: "runner_not_found" }, 404);
    m = ""; await api.forgetRunner("rn_abcdefghijklmnop").catch((e: Error) => { m = e.message; });
    eq(m, "runner not found", "a coded 404 reads the server's sentence");
  });
  // RELEASE C (written 2026-12-10, not run). Planted defects, each turning this leg red: router.ts parse ignores "?" (the query reads undefined);
  // Runners.tsx groupRunners keys a runner by its first repository only (c/d lacks the runner); RunnersView drops the "Show gone" toggle (the page
  // lacks "Show gone (2)"); WorkDetail.tsx ranOn ignores started_by (by reads "not recorded").
  await leg("hub wiring: list filters live in the hash query, the Runners page groups by pool and repository with a Show gone count and the remote-name note, and a run shows where it ran and who started it", async () => {
    const router = await import(join(ui, "lib/router.ts")), wd = await import(join(ui, "components/WorkDetail.tsx"));
    eq([router.parse("#all?repo=a%2Fb&runner=rn_x").query, router.parse("#all").query, router.withQuery("#runners?x=1", { q: "rn_y", z: "" }), router.parse("#run/s/r/promised?x=1").run?.section], [{ repo: "a/b", runner: "rn_x" }, undefined, "#runners?q=rn_y", "promised"], "hash query");
    const rn = (o: Record<string, unknown>) => ({ id: "rn_abcdefghijklmnop", name: "laptop", kind: "cli", version: "11.218.0", running: 0, capacity: null, holding: null, last_heard_at: "2026-12-10T10:00:00Z", state: "live", version_behind: false, identity: "reported", source: null, where: "machine", pool: null, repos: [], runs_total: 0, last_run_at: null, ...o });
    const rows = [rn({ id: "rn_pppppppppppppppp", name: "pod-0", where: "pod", pool: "workers", repos: ["a/b", "c/d"] }), rn({ id: "rn_qqqqqqqqqqqqqqqq", name: "pod-1", where: "pod", pool: "workers", repos: ["a/b"] })];
    eq([rv.groupRunners(rows, "pool").map((g: { key: string; live: number }) => [g.key, g.live]), rv.groupRunners(rows, "repo").map((g: { key: string; rows: { name: string }[] }) => [g.key, g.rows.map((r) => r.name)])], [[["workers", 2]], [["a/b", ["pod-0", "pod-1"]], ["c/d", ["pod-0"]]]], "groups");
    const page = html(createElement(rv.RunnersView, { d: { rows, thresholds: { live_s: 180, gone_s: 86400 }, err: null, missing: false, fleet: null, hiddenGone: 2 }, origin: null, owner: true, query: { group: "pool" } }));
    const opened = html(createElement(rv.RunnersView, { d: { rows, thresholds: { live_s: 180, gone_s: 86400 }, err: null, missing: false, fleet: null, hiddenGone: 2 }, origin: null, owner: true, query: { open: "rn_pppppppppppppppp" } }));
    if (!opened.includes("a/b, c/d")) throw new Error("the panel does not name the repositories");
    if (!readFileSync(join(ui, "components/Runners.tsx"), "utf8").includes("A remote Hub never gets a user or host name by default")) throw new Error("Add a runner does not say what name a remote Hub gets");
    for (const t of ["workers", "2 live", "Show gone (2)", "pod-0"]) if (!page.includes(t)) throw new Error(`the runners page lacks: ${t}`);
    eq(wd.ranOn({ runner: { id: "rn_pppppppppppppppp", name: "pod-0", where: "pod", pool: "workers", version: "11.218.0" }, actor: "ana", started_by: "hub:local" }), { name: "pod-0", detail: "pod, pool workers, Loki 11.218.0", by: "the Hub (local), ana", href: "#runners?q=rn_pppppppppppppppp" }, "ran on");
    eq(wd.ranOn({ runner: null, actor: null, started_by: null }), null, "nothing recorded: no tile");
  });
  // HUB FILTERS R2 (written, not run). Defects: FilterBar.tsx choicesOf drops runners (the runner count reads 0); Admin.tsx auditSpecs drops the action groups (actions read 2); api.ts getAuditRecords drops action (the path lacks action=run.).
  await leg("hub wiring: the audit log offers the people and the actions, one by one and by group, and sends its filters", async () => {
    const org = await import(join(ui, "components/Admin.tsx")); // FilterBar.tsx went in 13.18.0, and with it the runner and model filters of Work: nothing there is left to check
    const [person, action] = org.auditFilters({ people: ["owner"], actions: ["run.start", "runner.seen"] }, {}, () => {});
    eq([person.options.map((x: { value: string }) => x.value), ["run.start", "runner.seen", "run.", "runner."].every((v) => action.options.some((x: { value: string }) => x.value === v))], [["owner"], true], "people, actions and groups");
    sent = []; answer = () => json({ records: [], next_cursor: null });
    await api.getAuditRecords({ person: "ana", action: "run.", run: "e10-1", since: "2026-12-01" });
    eq(sent.map((x) => x.path), ["/v1/audit/records?person=ana&run=e10-1&action=run.&since=2026-12-01"], "audit query");
  });
  // ---- Repository page: Open issues card (RepoIssues.tsx, lib/issues.ts) against GET /v1/repos/issues and POST /v1/repos/start-issues ----
  // Planted defects (Builder 4, 2026-12-10; each applied alone to a committed tree, run with a throwaway HOME, restored with git checkout):
  //   I1 lib/issues.ts startBody always sends checkout (null with managed): the "sends exactly the route's fields" leg turns red.
  //   I2 lib/issues.ts issueBlock ignores covered_by_pr: the "disabled rows say why" leg turns red.
  //   I3 lib/issues.ts startBar total ignores the count (cap only): the "selection bar maths" leg turns red.
  //   I4 api.ts startIssues throws on every 409: the "each result state" leg turns red.
  //   N3 (NOCAP, 2026-12-10, after commit 5736beda4) lib/issues.ts startBar requires a cap again ("Set a cost cap per run in USD." when empty):
  //   the "selection bar maths" and "sends exactly the route's fields" legs turn red; N4 startBody returns null without a cap: only the "sends
  //   exactly the route's fields" leg turns red.
  // Fixer legs (2026-12-10, review findings on 0b351cd34; each written first and seen red on that commit with a throwaway HOME):
  //   U1 "repo change": the card was not keyed by repository, so a start in flight filled the next repository's page with the old one's issues.
  //   U2 "list state": no starting mark, no can_start, no truncated note, Select all past 20, the start bar live under a failed list.
  //   U3 "folders and cost": folder choices from every run's source id ("Folder 3fa9c2d1"), a per-run promise the engine did not keep, How many at
  //   once shown for one issue and above the count.
  //   U4 "plain answers": raw run ids and UTC times in results, "Nothing was started." when every issue was only covered, the browser's
  //   "Failed to fetch" on a lost start.
  {
    const ri = await import(join(ui, "components/RepoIssues.tsx"));
    const rp = await import(join(ui, "components/Repo.tsx"));
    const li = await import(join(ui, "lib/issues.ts"));
    const { checkMany } = await import(join(ROOT, "packages/control-plane/src/server/spawn.ts"));
    const NOW = Date.parse("2026-12-10T12:00:00Z");
    const iss = (n: number, o: Record<string, unknown> = {}) => ({ number: n, title: `Issue ${n}`, url: `https://github.com/acme/api/issues/${n}`, labels: [], updated_at: "2026-12-08T12:00:00Z", covered_by_pr: false, live: false, starting: false, leased_by: null, last_run: null, ...o });
    const data = { repo: "acme/api", key: "github.com/acme/api", prs_checked: true, truncated: false, can_start: true, cannot_start_why: null, checkouts: [] as unknown[], issues: [
      iss(11, { title: "Login fails on Safari", labels: ["bug", "p1"], updated_at: "2026-12-10T09:00:00Z" }), iss(12, { title: "Add CSV export", labels: ["feature"] }),
      iss(13, { covered_by_pr: true, title: "Fix typo in README" }), iss(14, { live: true, leased_by: { run_id: "e10-run14", host_id: "h1", expires_at: "2026-12-10T12:10:00Z" }, title: "Slow search" }),
      iss(15, { title: "Dark mode", updated_at: null, last_run: "e10-old15" })] };
    const form = (o: Record<string, unknown> = {}) => ({ selected: [], cap: "", parallel: 3, where: "managed", checkout: null, ...o });
    const noop = () => {};
    const props = (o: Record<string, unknown> = {}) => ({ repo: "acme/api", st: { data, err: null, loading: false }, form: form(), busy: false, outcome: null, now: NOW, onToggle: noop, onClear: noop, onForm: noop, onStart: noop, onRefresh: noop, ...o });
    const view = (o: Record<string, unknown> = {}) => html(createElement(ri.IssuesView, props(o)));
    const page = (issues: unknown) => html(createElement(rp.RepoView, { name: "acme/api", tab: "issues", d: { work: [], workErr: null, know: null, knowErr: null }, onShowWork: noop, issues }));
    const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };
    const startBtnOff = (h: string, label: string) => new RegExp(`<button type="button" class="lk-btn lk-main"[^>]*disabled="[^>]*>${label}</button>`).test(h);

    await leg("repo issues: only one exact scoped reference can open the worker's run", () => {
      const issue = { number: 11, status: "queued", reason: null, code: null, item_id: "q-a" };
      const ref = { number: 11, state: "exact", source_id: "worker-a", run_id: "run-a" };
      const shown = (references: unknown[]) => view({ outcome: { ok: true, text: "Queued", issues: [issue], references } });
      ok(shown([ref]).includes("#run/worker-a/run-a"), "unique exact worker link");
      const conflict = shown([ref, { ...ref, source_id: "worker-b" }]);
      ok(conflict.includes("Multiple runs match") && !conflict.includes("#run/worker-a/run-a") && !conflict.includes("#run/worker-b/run-a"), "conflicts never choose the last worker");
      ok(!shown([{ ...ref, run_id: undefined }, { ...ref, number: 12 }]).includes("Open the run for issue 11"), "absent or foreign references have no action");
      ok(!shown([{ ...ref, source_id: "a..b" }]).includes("Open the run for issue 11"), "invalid route identity has no action");
      const other = { ...issue, number: 12, item_id: "q-b" };
      const shared = view({ outcome: { ok: true, text: "Queued", issues: [issue, other], references: [ref, { ...ref, number: 12 }] } });
      ok(!shared.includes("#run/worker-a/run-a") && shared.includes("Multiple runs match"), "one exact identity cannot be credited to two issues");
      ok(ri.issueAnswersMatch([11, 12], [other, issue]), "each original issue can be answered in any order");
      ok(!ri.issueAnswersMatch([11, 12], [issue, issue]) && !ri.issueAnswersMatch([11, 13], [issue, other]) && !ri.issueAnswersMatch([11, 12], [issue]), "duplicate, foreign and missing outcomes cannot bind the start");
    });

    await leg("repo issues: reopening an accepted batch reads only its original receipt and leaves other issues startable", async () => {
      const { createHash } = await import("node:crypto");
      const id = "12345678-1234-4321-9234-123456789abc", selection = createHash("sha256").update("[11]").digest("hex");
      const item = "q-ff8a65d0-5a55-4d3a-bf7e-af6d089521f6";
      const accepted = { state: "accepted", mode: "queued", issue_batch: {
        issues: [{ number: 11, status: "queued", reason: null, code: null, item_id: item }],
      } };
      sent = [];
      answer = () => json(accepted);
      const outcome = await ri.reopenAcceptedIssueBatch("acme/api", { id, selection });
      const h = view({ outcome, form: form({ selected: [12] }), onReadReferences: noop });
      ok(h.includes(item) && h.includes("Refresh run references") && !h.includes("Open the run for issue"), "accepted queue work waits for the exact worker run");
      ok(!startBtnOff(h, "Start 1 issue"), "an unrelated new selection is allowed");
      answer = () => json({ error: "No start receipt for this sign-in.", code: "start_receipt_missing" }, 404);
      let denied = false;
      await ri.reopenAcceptedIssueBatch("acme/api", { id, selection }).catch(() => { denied = true; });
      const held = view({ outcome: null, referenceError: "The last accepted issue batch could not be reopened." });
      ok(denied && held.includes("could not be reopened") && !held.includes(item) && !held.includes("Refresh run references"), "denied read has no actionable references");
      answer = () => json({ ...accepted, issue_batch: { issues: [{ ...accepted.issue_batch.issues[0], number: 12 }] } });
      let mismatch = false;
      await ri.reopenAcceptedIssueBatch("acme/api", { id, selection }).catch(() => { mismatch = true; });
      ok(mismatch, "another valid issue cannot replace the saved selection");
      eq(sent.map(s => [s.method, s.path, s.body]), Array.from({ length: 3 }, () => ["GET", `/v1/start-receipts/${id}?issues=acme%2Fapi`, null]),
        "reopen, denial and mismatch never issue another start request");
    });

    await leg("repo issues: a retained local run survives a lost process watch and malformed references stay held", async () => {
      const { createHash } = await import("node:crypto");
      const id = "12345678-1234-4321-9234-123456789abc", selection = createHash("sha256").update("[11]").digest("hex");
      const batch = { state: "accepted" as const, mode: "local" as const, issue_batch: {
        issues: [{ number: 11, status: "started" as const, reason: null, code: null }], poll: "/v1/start-requests/old-watch",
      } };
      const run = { number: 11, state: "exact" as const, source_id: "original-source", run_id: "original-run" };
      sent = [];
      answer = () => json({ ...batch, issue_runs: [run] });
      const reopened = await ri.reopenAcceptedIssueBatch("acme/api", { id, selection });
      eq([reopened.references, reopened.poll], [[run], undefined], "the authoritative receipt replaces the stale process watch");
      ok(view({ outcome: reopened }).includes("#run/original-source/original-run"), "the exact original run is discoverable after reload");
      for (const issue_runs of [[{ ...run, number: 12 }], [run, run], [{ ...run, source_id: "../foreign" }], [{ ...run, extra: true }]]) {
        const held = await ri.originalIssueBatch({ ...batch, issue_runs }, selection);
        eq([held.references, held.referencesHeld, held.poll], [[], true, undefined], "malformed receipts never fall back to the watch");
        ok(!view({ outcome: held }).includes("Open the run for issue"), "held receipt has no run action");
      }
      const empty = await ri.originalIssueBatch({ ...batch, issue_runs: [] }, selection);
      eq([empty.references, empty.referencesHeld, empty.poll], [[], undefined, undefined], "authoritative empty result stays pending without a fallback");
      const legacy = await ri.originalIssueBatch(batch, selection);
      eq(legacy.poll, "/v1/start-requests/old-watch", "an older receipt can still read its original live watch");
      eq(sent.map(s => [s.method, s.path]), [["GET", `/v1/start-receipts/${id}?issues=acme%2Fapi`]],
        "the exact restart path performs only an authenticated receipt read");
    });

    // Plants (each turned its leg red, then restored): the button for the next rows is gone (R1); the setup card above the totals again (R1); the sidebar lists every repository (R2).
    await leg("R1 a repository page has three tabs, one sentence and no tiles", () => {
      const w = (n: number) => ({ id: `w${n}`, change_id: `c${n}`, title: `Piece ${n}`, issue_ref: `acme/api#${n}`, label: "VERIFIED", attempts: 1, cost_usd_total: 1, latest: { source_id: "s", run_id: `r${n}`, started_at: "2026-12-09T00:00:00Z", cost_usd: 1, pr_url: null } });
      const view = (o: Record<string, unknown> = {}) => html(createElement(rp.RepoView, { name: "acme/api", d: { work: Array.from({ length: 25 }, (_, i) => w(i + 1)), workErr: null, know: null, knowErr: null }, onShowWork: noop, issues: createElement(ri.IssuesView, props()), ...o })), many = view();
      eq(rp.REPO_TABS.map((t: string[]) => t[1]), ["Work", "Issues", "About", "Move"], "tab words");
      ok(!many.includes(">Move<") && !many.includes("Merged in 30 days") && !many.includes('data-testid="tile"') && many.includes('data-testid="list-row"') && many.includes("Piece 1<"), "tiles, the Move tab or no row");
      ok(!many.includes("Login fails on Safari") && view({ tab: "issues" }).includes("Login fails on Safari"), "the issues are a tab");
      const checks = view({ tab: "about", part: "checks" }); ok(!many.includes("Loki verify on pull requests") && checks.split("Loki verify on pull requests").length > 1 && !checks.includes("Piece 1<"), "the setup is only under About, Safety checks");
      ok((checks.match(/data-testid="verify-setup"/g) ?? []).length === 1, "the setup is drawn twice");
      ok(view({ hasMove: true }).includes(">Move<"), "Move shows while a move exists");
    });
    await leg("R2 a repository spelled two ways has one row on the Repositories page, with its counts", async () => {
      const { countRepos } = await import(join(ui, "components/Repos.tsx"));
      const c = { repo: "Acme/Api", waiting: 0, ready: 0, running: 1, all: 2, proven: 0, last: null };
      eq(countRepos([c], ["acme/api"]), [c], "one row");
    });
    // the side bar's list of ten went in 13.6.0: the Repositories page lists them all, and the search finds any by name
    await leg("R2 past ten repositories every one is listed on the Repositories page with a link, and the search has a row for each", async () => {
      const { Repos } = await import(join(ui, "components/Repos.tsx")), { paletteActions } = await import(join(ui, "components/Palette.tsx")), rs = Array.from({ length: 13 }, (_, i) => `acme/r${String(i).padStart(2, "0")}`), { countRepos } = await import(join(ui, "components/Repos.tsx"));
      void Repos; eq(countRepos([], rs).map((x: { repo: string }) => x.repo), rs, "all thirteen"); // the rows of the page; it draws them once the work is read (13.18.0)
      eq((paletteActions({ repos: rs, onNew: noop, onToggleTheme: noop }) as { group: string; label: string }[]).filter((a) => a.group === "Repositories").map((a) => a.label), rs, "in the search");
    });
    await leg("repo issues: the repository page lists open issues with a check box, labels and when each changed; covered and leased rows are disabled and say why", () => {
      const h = page(createElement(ri.IssuesView, props()));
      for (const t of ['aria-label="Open issues"', "#11 Login fails on Safari", ">bug</span>", ">p1</span>", ">3h ago</time>", ">2d ago</time>", "Loki has run on it before", "Another run is working on it now", "An open Loki pull request already covers it", 'aria-label="Select all rows"'])
        if (!h.includes(t)) throw new Error(`the page lacks: ${t}`);
      for (const raw of ["e10-run14", "e10-old15", "2026-12-10T12:10:00Z"]) if (h.includes(raw)) throw new Error(`a raw id or time is shown: ${raw}`);
      const boxed = [...h.matchAll(/<tr data-row="(\d+)"[\s\S]*?<\/tr>/g)].filter((m) => m[0].includes('type="checkbox"')).map((m) => m[1]);
      eq(boxed, ["11", "12", "15"], "covered and leased rows have no check box"); // a row that cannot start has none since 13.18.0, and its Can start cell says why
      eq(li.selectable(data.issues), [11, 12, 15], "select all picks only the rows that can start");
      eq(li.keepSelected([11, 13, 99, 15], data.issues), [11, 15], "a refresh drops rows that are gone or can no longer start");
      if (h.includes("How to start them")) throw new Error("the start bar shows with nothing selected");
    });
    await leg("repo issues: empty, loading and error read in plain words; unread pull requests turn Start off", () => {
      if (!view({ st: { data: null, err: null, loading: true } }).includes("lk-delay")) throw new Error("loading");
      if (!view({ st: { data: { ...data, issues: [] }, err: null, loading: false } }).includes("acme/api has no open issues on GitHub.")) throw new Error("empty");
      const plain = "Loki needs the GitHub CLI (gh) to list issues. Install it, then run gh auth login.";
      if (!view({ st: { data: null, err: plain, loading: false } }).includes(plain)) throw new Error("the server's plain gh sentence is not shown");
      const unread = view({ st: { data: { ...data, prs_checked: false }, err: null, loading: false }, form: form({ selected: [11], cap: "5" }) });
      if (!unread.includes("could not read the open pull requests of acme/api") || !startBtnOff(unread, "Start 1 issue")) throw new Error("unread pull requests do not turn Start off");
    });
    await leg("repo issues: the selection bar maths and the reason Start is off", () => {
      const b = (o: Record<string, unknown>, prs = true) => li.startBar(form(o), prs);
      const three = b({ selected: [11, 12, 15], cap: "5.50" });
      eq([three.count, three.cap, three.total, three.canStart, three.why], [3, 5.5, 16.5, true, null], "three at 5.50");
      eq(b({ selected: [11], cap: "$2" }).total, 2, "one at $2");
      eq(b({ selected: [], cap: "5" }).why, "Select at least one issue.", "nothing selected");
      const nc = b({ selected: [11, 12], cap: "" });
      eq([nc.canStart, nc.why, nc.cap, nc.total], [true, null, null, null], "no cap: Start is on (NOCAP: the cap is optional)");
      for (const bad of ["0", "abc", "5.555", "-1"]) if (b({ selected: [11], cap: bad }).canStart) throw new Error(`cap ${bad} was accepted`);
      eq(b({ selected: Array.from({ length: 21 }, (_, k) => k + 1), cap: "5" }).why, "Select 20 issues or fewer; this is the most Loki starts at once.", "over 20");
      eq(b({ selected: Array.from({ length: 20 }, (_, k) => k + 1), cap: "5" }).canStart, true, "20 is allowed");
      eq(b({ selected: [11], cap: "5", where: "checkout", checkout: null }).why, "Choose the folder to run in.", "checkout with no folder");
      if (b({ selected: [11], cap: "5" }, false).canStart) throw new Error("Start is on while pull requests are unread");
      const h = view({ form: form({ selected: [11, 12, 15], cap: "5" }) });
      for (const t of ["How to start them", "In Loki&#x27;s own copy of the repository on this machine", "Cost cap per run in USD (optional)", "Leave empty and each run continues until it is done.", "How many at once", ">Start 3 issues</button>"])
        if (!h.includes(t)) throw new Error(`the bar lacks: ${t}`);
      if (/disabled="[^>]*>Start 3 issues/.test(h)) throw new Error("Start is disabled with a cap and three selected");
      const nocap = view({ form: form({ selected: [11, 12, 15] }) });
      if (/disabled="[^>]*>Start 3 issues/.test(nocap) || nocap.includes("iss-why")) throw new Error("NOCAP: Start is disabled or gives a reason with no cap typed");
      if (!nocap.includes("3 runs, no cost cap: each run continues until it is done.")) throw new Error("NOCAP: the cost line does not say there is no cost cap");
      const badcap = view({ form: form({ selected: [11, 12, 15], cap: "abc" }) });
      if (badcap.includes("no cost cap") || !badcap.includes("Write a number, such as 5 or 2.50.") || !badcap.includes("the cost cap is not a USD amount") || !/disabled="[^>]*>Start 3 issues/.test(badcap)) throw new Error("NOCAP: an invalid cap reads as no cap, or Start is on");
      if (!view({ form: form({ selected: [11], cap: "5" }) }).includes("No folder on this machine has run Loki")) throw new Error("the folder choice with no folder does not say why");
    });
    await leg("repo issues: Start sends exactly the route's fields, checkout only with a chosen folder, and the server's own check accepts it", async () => {
      const m = li.startBody("acme/api", form({ selected: [11, 15], cap: "5", parallel: 2 }));
      eq(m, { repo: "acme/api", numbers: [11, 15], where: "managed", per_run_usd: 5, parallel: 2 }, "managed body");
      const c = li.startBody("acme/api", form({ selected: [12], cap: "2.50", where: "checkout", checkout: "0123456789abcdef" }));
      eq(c, { repo: "acme/api", numbers: [12], where: "checkout", per_run_usd: 2.5, parallel: 1, checkout: "0123456789abcdef" }, "checkout body (one issue runs one at once)");
      const nb = li.startBody("acme/api", form({ selected: [11, 12] }));
      eq(nb, { repo: "acme/api", numbers: [11, 12], where: "managed", parallel: 2 }, "NOCAP: no cap typed sends no per_run_usd");
      const nr = checkMany(nb); if (!nr.ok || nr.b.per_run_usd !== null) throw new Error(`NOCAP: the server does not take the UI's capless body as no cap: ${JSON.stringify(nr)}`);
      eq(li.startBody("acme/api", form({ selected: [11], cap: "abc" })), null, "no body with an invalid cap");
      eq(li.startBody("acme/api", form({ selected: [11, 12], cap: "5" }), true, "The issue list did not load"), null, "no body while the list blocks it");
      for (const x of [m, c]) { const r = checkMany(x); if (!r.ok) throw new Error(`the server refuses the UI's body: ${r.error}`); }
      sent = []; answer = (s) => json(s.method === "GET" ? data : { ok: true, pid: 4242, command: "start acme/api#11 acme/api#15 --parallel 2 --max-cost 10", batch: "hub-1", issues: [{ number: 11, status: "started", reason: null, code: null }, { number: 15, status: "started", reason: null, code: null }] });
      // The page asks who is signed in once per sign-in and keeps the answer, so this leg signs in with one of its own: which leg ran before it changes nothing.
      const g = globalThis as { localStorage?: unknown }, kept = g.localStorage;
      g.localStorage = { getItem: () => "repo-issues-sign-in" };
      try {
        await api.getRepoIssues("Acme/API");
        await api.startIssues(m);
        eq(sent.map((x) => [x.method, x.path, x.body, x.ct]), [["GET", "/v1/whoami", null, null], ["GET", "/v1/repos/issues?repo=Acme%2FAPI", null, null], ["POST", "/v1/repos/start-issues", m, "application/json"]], "calls");
      } finally { g.localStorage = kept; }
    });
    await leg("repo issues: each result state reads in plain words: started, skipped with its reason, refused with its reason, nothing started, and a refusal", async () => {
      const mixed = [{ number: 11, status: "started", reason: null, code: null }, { number: 13, status: "skipped", reason: "an open Loki pull request already covers this issue", code: "covered_by_pr" }, { number: 14, status: "refused", reason: "run e10-run14 holds this issue (until 2026-12-10T12:10:00Z)", code: "leased", run_id: "e10-run14", until: "2026-12-10T12:10:00Z" }];
      answer = () => json({ ok: true, pid: 1, command: "x", batch: null, issues: mixed });
      const ok = await api.startIssues({ repo: "acme/api", numbers: [11, 13, 14], where: "managed", per_run_usd: 5, parallel: 3 });
      eq([ok.ok, ok.issues.length], [true, 3], "200 answer");
      const h = view({ outcome: { ok: true, text: li.outcomeText(true, mixed), issues: mixed } });
      for (const t of ["1 issue accepted by the Hub. 0 of 1 linked to a recorded run.", "<b>#11</b> Accepted by the Hub.", "<b>#13</b> Skipped: an open Loki pull request already covers it", "<b>#14</b> Refused: another run is working on this issue now"])
        if (!h.includes(t)) throw new Error(`the result lacks: ${t}`);
      answer = () => json({ ok: false, error: "nothing was started", issues: [mixed[1], mixed[2]] }, 409);
      const none = await api.startIssues({ repo: "acme/api", numbers: [13, 14], where: "managed", per_run_usd: 5, parallel: 3 });
      eq([none.ok, none.issues.map((a: { status: string }) => a.status)], [false, ["skipped", "refused"]], "a 409 with issues is an answer, not a throw");
      eq(li.outcomeText(false, none.issues, (none as { error: string }).error), "Nothing was started.", "nothing started");
      const u2 = (n: number) => `$${n.toFixed(2)}`;
      eq([li.outcomeText(true, mixed, undefined, li.capWords(undefined, 3, u2)), li.outcomeText(true, mixed, undefined, li.capWords(5, 1, u2)), li.capWords(5.55, 3, u2)],
        ["Started 1 run, no cost cap. They show under All work as they begin.", "Started 1 run, cost cap $5.00. They show under All work as they begin.", "one shared cost cap of $16.65"], "NOCAP: the answer says no cost cap, one run's cap, or the shared total (as the cost line does)");
      answer = () => json({ error: "per_run_usd must be a positive USD amount per run such as 5 or 5.50, or left empty for no cost cap" }, 400);
      let m = ""; await api.startIssues({ repo: "acme/api", numbers: [11], where: "managed", per_run_usd: 0, parallel: 3 }).catch((e: Error) => { m = e.message; });
      eq(m, "per_run_usd must be a positive USD amount per run such as 5 or 5.50, or left empty for no cost cap", "a 400 throws the server's sentence");
      answer = () => json({ error: "a run is already starting" }, 409);
      m = ""; await api.startIssues({ repo: "acme/api", numbers: [11], where: "managed", per_run_usd: 5, parallel: 3 }).catch((e: Error) => { m = e.message; });
      eq(m, "a run is already starting. Reload the page to see where it stands.", "a 409 without issues throws");
      eq(li.answerText({ number: 1, status: "skipped", reason: null, code: "covered_by_pr" }), "Skipped: an open Loki pull request already covers it", "a reason from the code when none is sent");
    });
    await leg("repo issues U1 (repo change): the card is keyed by its repository, so another repository's page is a new card", () => {
      const a = rp.issuesCard?.("acme/api"), b = rp.issuesCard?.("acme/web");
      eq([a?.key, b?.key, a?.props?.repo, rp.issuesCard?.("") ?? null], ["acme/api", "acme/web", "acme/api", null], "issuesCard keys");
    });
    await leg("repo issues U2 (list state): starting now, a repository this machine cannot start, a cut list, and no start bar under a failed list", () => {
      const st = view({ st: { data: { ...data, issues: [iss(21, { starting: true }), iss(22)] }, err: null, loading: false } });
      ok(st.includes("Starting now from this Hub") && !/<tr data-row="21"[^>]*>(?:(?!<\/tr>)[\s\S])*type="checkbox"/.test(st), "an issue starting from this Hub is disabled with its reason");
      const why = "Loki has not run on acme/api on this machine yet, so it has no copy to start from. Run loki start once in a clone of it, then come back.";
      const no = view({ st: { data: { ...data, can_start: false, cannot_start_why: why }, err: null, loading: false }, form: form({ selected: [11], cap: "5" }) });
      ok(no.includes(why) && startBtnOff(no, "Start 1 issue") && !/aria-label="Select a row of/.test(no), "can_start false: reason shown, every box and Start off");
      const many = { ...data, truncated: true, issues: Array.from({ length: 30 }, (_, k) => iss(100 + k)) };
      const cut = view({ st: { data: many, err: null, loading: false } });
      ok(cut.includes("Showing the 30 newest open issues."), "a cut list says so");
      const failed = view({ st: { data: null, err: "GitHub took too long to answer. Try again in a moment.", loading: false }, form: form({ selected: [11, 12], cap: "5" }) });
      ok(!failed.includes("How to start them") && !failed.includes("Start 2 issues"), "a failed list still draws the start bar");
      eq(ri.listBlock({ data: null, err: "x", loading: false }), "The issue list did not load, so Loki cannot tell which issues are free. Refresh first.", "the list's own reason");
    });
    await leg("repo issues: picking past 20 keeps the rows already picked and fills only the room left", () => {
      const hand = Array.from({ length: 20 }, (_, k) => 110 + k), ids = (ns: number[]) => new Set(ns.map(String)), all = Array.from({ length: 30 }, (_, k) => 100 + k);
      eq(ri.pickIssues(hand, ids([100, ...hand])), hand, "a 21st pick");
      eq(ri.pickIssues([125, 129], ids(all)), [125, 129, ...all.slice(0, 18)], "Select all with two picked by hand");
      eq(ri.pickIssues([125, 129], ids([129])), [129], "a row unticked");
    });
    await leg("a Select says its chosen value to a screen reader, beside its name", async () => {
      const { Select } = await import(join(ui, "components/Controls.tsx"));
      const h = html(createElement(Select, { label: "Where", value: "w", options: [{ value: "w", label: "web" }], onChange: noop }));
      const said = /<button[^>]*aria-describedby="([^"]+)"/.exec(h)?.[1];
      ok(h.includes('aria-label="Where"') && said && h.includes(`<span id="${said}" class="lk-cut">web</span>`), `the value is not said: ${h}`);
    });
    await leg("repo issues U3 (folders and cost): folders by name from the server, a shared total for several runs, How many at once only for two or more, never above the count", () => {
      const co = { ...data, checkouts: [{ id: "0123456789abcdef", name: "api-main", last_seen: "2026-12-10T10:00:00Z" }] };
      const h = view({ st: { data: co, err: null, loading: false }, form: form({ selected: [11, 12], cap: "5", where: "checkout", checkout: "0123456789abcdef" }) });
      ok(h.includes("api-main, Loki last ran there 2h ago<") && /each run works in its own copy of it/i.test(h) && !h.includes("Folder 0123"), "the folder choice");
      ok(h.includes("2 runs share one cost cap of $10.00 ($5.00 times 2). Loki stops them when together they reach it, so one run may use more than $5.00."), "the cost line promises the shared total only");
      ok(!h.includes("at most $5.00 each"), "a per-run promise the engine does not keep");
      ok(h.includes("How many at once"), "at once for two issues");
      const one = view({ form: form({ selected: [11], cap: "5" }) });
      ok(!one.includes("How many at once") && one.includes("1 run, stopped when it reaches $5.00."), "one issue: no at-once field, its own cap");
      eq(li.parallelFor({ parallel: 3, selected: [1, 2] }), 2, "parallel never above the count");
    });
    await leg("repo issues U4 (plain answers): all covered says nothing new to start; a lost start or list says the service could not be reached and runs may have started", async () => {
      eq(li.outcomeText(false, [{ number: 13, status: "skipped", reason: "x", code: "covered_by_pr" }], "nothing was started"), "Nothing new to start: open Loki pull requests already cover these issues.", "all covered");
      answer = () => { throw new TypeError("Failed to fetch"); };
      let m = ""; await api.startIssues({ repo: "acme/api", numbers: [11], where: "managed", per_run_usd: 5, parallel: 1 }).catch((e: Error) => { m = e.message; });
      eq(m, "Could not reach the Loki service. Check that it is running (loki dashboard). Runs may have started: refresh to see.", "a lost start");
      m = ""; await api.getRepoIssues("acme/api").catch((e: Error) => { m = e.message; });
      eq(m, "Could not reach the Loki service. Check that it is running (loki dashboard). Then refresh.", "a lost list");
    });
  }
  globalThis.fetch = realFetch;
}

// ---- HUB work page (model level; the work route's legs are in control-hub.ts) ----
const hubRouter = await import(join(ui, "lib/router.ts"));
const must = (c: unknown, w: string) => { if (!c) throw new Error(w); };
await leg("HUB work page: #work/<id> parses and round-trips; #run keeps working", () => {
  eq(hubRouter.parse("#work/chg-1").work, { id: "chg-1", section: "overview" }, "work route");
  eq(hubRouter.parse("#work/chg-1/open").work.section, "open", "work section");
  eq(hubRouter.parse(hubRouter.href.work("a b/c", "cost")).work, { id: "a b/c", section: "cost" }, "round trip");
  eq(hubRouter.parse("#run/s/r").run, { source: "s", run: "r", section: "overview" }, "pinned run page unchanged");
  eq(model.workHref({ change_id: "c 1", latest: { source_id: "s", run_id: "r" } }), "#work/c%201", "a row with a change id opens the work page");
  eq(model.workHref({ latest: { source_id: "s", run_id: "r" } }), "#run/s/r", "an older server's row opens the run page");
});
await leg("HUB canDo: a control that cannot succeed is disabled with a plain reason; no caps draws everything as before", () => {
  const on = { act: true, queue: false, repo_local: true };
  eq(model.canDo("fix", null).ok, true, "no caps");
  eq(model.canDo("fix", on, { running: true }).ok, false, "running");
  must(/Cannot do this because this Hub/.test(model.canDo("stop", { ...on, act: false }).why), "no act routes says why");
  eq(model.canDo("fix", { ...on, repo_local: false }, { issue: true }).ok, true, "an issue retries in Loki's own copy without the folder");
  eq(model.canDo("again", { ...on, repo_local: false }, { issue: false }).ok, false, "a brief needs its folder");
  eq([model.canDo("stop", { ...on, repo_local: false }).ok, model.canDo("publish", { ...on, repo_local: false }).ok], [false, false], "stop and publish need the folder");
  eq([model.canDo("start", { act: false, queue: true, repo_local: null }).ok, model.canDo("start", { act: false, queue: false, repo_local: null }).ok], [true, false], "start: act or queue");
});
await leg("HUB item groups: Loki can fix, Needs your decision (review question included), Notes; class first, kind as fallback", () => {
  const g = model.itemGroups([
    { kind: "review open", plain: "a" }, { kind: "check not run", plain: "b" }, { kind: "weakened test", plain: "c" }, { kind: "review question", plain: "d", class: "work" },
    { kind: "x", class: "disclosure", plain: "e" }, { kind: "config in commit", class: "decision", plain: "f" }, { kind: "app boot", class: "proof", plain: "g" },
  ]);
  eq([g.fix.map((i: any) => i.plain), g.decide.map((i: any) => i.plain), g.notes.map((i: any) => i.plain)], [["a", "b", "g"], ["c", "d", "f"], ["e"]], "groups");
});
await leg("HUB fix note follows the real pull request state", () => {
  const b = { can: true, whyNot: null, prUrl: "https://github.com/o/r/pull/1", prDraft: true, prState: "open", issue: true, n: 2 };
  must(model.fixNote(b).startsWith("This continues the draft pull request with these 2 items"), "draft open continues");
  must(/starts fresh from the issue, because the pull request is merged/.test(model.fixNote({ ...b, prState: "merged" })), "merged starts fresh");
  must(model.fixNote({ ...b, issue: false, prDraft: false }).startsWith("This goes on with the open pull request with these 2 items"), "work from words goes on with its open pull request");
  must(/there is no draft pull request/.test(model.fixNote({ ...b, prUrl: null })), "no pull request starts fresh");
  eq(model.fixNote({ ...b, can: false, whyNot: "Cannot do this because x." }), "Cannot do this because x.", "cannot start says why");
});
await leg("HUB start view: only a run that began reads as running; a refusal or an early exit never reads as started", () => {
  eq(model.startView({ state: "starting" }).phase, "starting", "starting");
  eq(model.startView({ state: "running", run_id: "r2", source_id: "s" }).run, { source_id: "s", run_id: "r2" }, "running names the run");
  eq(model.startView({ state: "refused", reason: "issue is leased" }), { phase: "refused", text: "issue is leased", run: null }, "refused");
  eq(model.startView({ state: "exited", run_id: null, tail: ["", "no such issue"] }).text, "The start ended before a run began: no such issue", "exited before a run");
  eq(model.startView(null, "The CLI said no.").phase, "refused", "a thrown 409 is a refusal");
});
await leg("HUB continued attempt: the intake's continued_from.continues replaces an empty 0 of Y", () => {
  const evs = [{ type: "stage.completed", stage: "intake", data: { continued_from: { pr_url: "u", continues: { run_id: "r-1", lines_met: 3, lines_total: 5, findings: 2, fix_run: null } } } }];
  eq(model.continuesLine(model.continuesOf(evs)), "Continues attempt r-1: 2 findings to fix; 3 of 5 lines were met there and are checked again at the end.", "line");
  eq(model.continuesOf([{ type: "stage.completed", stage: "intake", data: { continued_from: { pr_url: "u" } } }]), null, "an older continue carries none");
  eq(model.continuesOf([{ type: "stage.completed", stage: "intake", data: { continued_from: { continues: { run_id: "r", lines_met: "3" } } } }]), null, "a malformed one is ignored");
});
// loki answer on a NOT PROVEN run's review question: --accept writes the Hub's own "It is fair" row (run_decisions, the item id holdItemId gives) into an
// existing Hub database once, and never creates one; --accept needs the run id and never mixes with another answer. Plant: recordFair skips the
// idempotency read (the second call writes a second row). TRIAGE: --accept applies the Hub decision route's rule (only a run labelled TESTED takes
// decisions), read with the Hub's own display label; a run whose only held item is the review question reads TESTED and is accepted. Plant: answerReview
// skips the label check: the run with a failing check besides the question is accepted (rc 0) and the leg goes red.
await leg("loki answer --accept writes the Hub's fair decision once, only into an existing Hub database that holds the finished run, and only on a TESTED run", async () => {
  const { mkdtempSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const ba = await import(join(ROOT, "loki-ts/src/features/blocked_answer.ts"));
  const { holdItemId } = await import(join(ROOT, "loki-ts/src/engine10/hold_labels.ts"));
  const { holdItemId: hubId } = await import(join(ROOT, "packages/control-plane/src/server/runs.ts"));
  const { openDb } = await import(join(ROOT, "packages/control-plane/src/db/migrate.ts"));
  const dir = mkdtempSync(join(tmpdir(), "ans-")), dbPath = join(dir, "control.db"), raw = "reviewer finding still open: QUESTION: does the issue ask for rounding?";
  try {
    eq(hubId(raw), holdItemId(raw), "one item id for the Hub and the CLI");
    const rv = { runId: "e10-20261210T000000Z-rq01", runDir: dir, receipt: "f".repeat(64), items: [{ id: holdItemId(raw), kind: "review question", file: null, raw, what: "w" }] };
    const none = await ba.recordFair(join(dir, "absent.db"), ROOT, rv); eq([typeof none, existsSync(join(dir, "absent.db"))], ["string", false], "no database is created");
    const { sqlite } = openDb(dbPath); sqlite.query("insert into runs (source_id, run_id, ended_at, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values (?, ?, ?, 0, 0, 0, 0, 0, 0, 0)").run("src1", rv.runId, "2026-12-10T00:01:00Z"); sqlite.close();
    const a = await ba.recordFair(dbPath, ROOT, rv), b = await ba.recordFair(dbPath, ROOT, rv);
    const { Database } = await import("bun:sqlite"); const db = new Database(dbPath), rows = db.query("select source_id, item_id, decision, actor, receipt_sha256 from run_decisions").all(); db.close();
    eq([a, b, rows], [{ written: 1, existing: 0 }, { written: 0, existing: 1 }, [{ source_id: "src1", item_id: holdItemId(raw), decision: "fair", actor: "local", receipt_sha256: "f".repeat(64) }]], "one fair row");
    const errs: string[] = [], d = { repoDir: dir, env: {}, answerDir: dir, resume: async () => { throw new Error("resumed"); }, out: () => {}, err: (l: string) => errs.push(l) };
    eq([await ba.runAnswer(["--accept"], d), await ba.runAnswer([rv.runId, "--accept", "--decide"], d)], [2, 2], "usage");
    eq([errs[0]?.includes("--accept needs the run id"), errs[1]?.includes("--accept")], [true, true], `messages: ${JSON.stringify(errs)}`);
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { displayFor } = await import(join(ROOT, "packages/control-plane/src/server/runs.ts"));
    const q = "reviewer finding still open after the fix: QUESTION: does the issue ask for rounding?", runEvs = (id: string, np: string[]) => [
      { type: "stage.completed", stage: "seal", data: { issue_acceptance: [{ status: "met", line: "adds multiply" }], not_proven: np } },
      { type: "receipt.sealed", stage: null, data: { receipt_sha256: "a".repeat(64), verdict: "NOT_PROVEN", not_proven: np } }, { type: "run.completed", stage: null, data: { verdict: "NOT_PROVEN" } },
    ].map((e, i) => ({ v: 1, seq: i + 1, ts: "2026-12-10T00:00:00Z", run: id, ...e }));
    const ready = "e10-20261210T000000Z-rq02", held = "e10-20261210T000000Z-rq03", got: Record<string, unknown> = {};
    for (const [id, np] of [[ready, [q]], [held, [q, "a check fails: calc.test.ts"]]] as const) {
      const rd = join(dir, ".loki", "runs", id), evs = runEvs(id, [...np]); mkdirSync(rd, { recursive: true }); writeFileSync(join(rd, "events.jsonl"), evs.map((e) => JSON.stringify(e)).join("\n") + "\n");
      const e2: string[] = [], rc = await ba.runAnswer([id, "--accept"], { ...d, err: (l: string) => e2.push(l), recordFair: async () => ({ written: 1, existing: 0 }) });
      got[id] = [displayFor(null, "src1", id, "NOT_PROVEN", evs).display_label, rc, e2.join(" ")];
    }
    eq(got, { [ready]: ["TESTED", 0, ""], [held]: ["NOT_PROVEN", 2, `loki answer: run ${held} reads NOT PROVEN (1 left to finish, 1 to check), not TESTED, so --accept cannot decide it; finish or answer what else holds it first.`] }, "the Hub's label decides --accept");
  } finally { rmSync(dir, { recursive: true, force: true }); } // #802: the ans- folder goes with the leg, as the kn- and q746- legs do
});
await leg("JUDGE advice on Hub items: items[].advice {next, can_another_run_help, why} from the display label, absent when there is none", async () => {
  const { holdingItems } = await import(join(ROOT, "packages/control-plane/src/server/runs.ts"));
  const a = { next: "Rename the field and rerun the check.", can_another_run_help: false, why: "the issue names the field" };
  const items = holdingItems([{ kind: "work", plain: "p", raw: "r1", holds: "yes" }], [{ kind: "work", class: "work", what: "w", file: "f.ts", todo: a.next, raw: "r1", advice: a }, { kind: "work", class: "work", what: "w2", file: null, todo: "t", raw: "r2" }]);
  eq(items.map((i: any) => i.advice ?? null), [a, null], "advice carried by raw line");
});
// Hub gaps after 11.215.0 (gap-hub): the TESTED decisions list in the three groups, Start wired to canDo with the queue's words, the model's
// advice per item, the header's one status sentence, and the continued attempt line read from the run detail when the intake event is not on screen.
{
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
  const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const ci = await import(join(ui, "components/CheckItems.tsx"));
  const ri = await import(join(ui, "components/RepoIssues.tsx"));
  const li = await import(join(ui, "lib/issues.ts"));
  const nwc = await import(join(ui, "components/StartBox.tsx"));
  const { continuedFrom } = await import(join(ROOT, "packages/control-plane/src/server/runs.ts"));
  const text = (h: string): string => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const finding = (o: Record<string, unknown> = {}) => ({ id: "f1", kind: "reviewer finding", class: "work", plain: "x", file: null, raw: "reviewer finding still open after the fix: DEFECT: the total is off by one.", holds: true, diff: null, ...o });
  const question = (o: Record<string, unknown> = {}) => ({ id: "q1", kind: "weakened or changed tests", plain: "An existing test was changed.", file: "src/x.test.ts", raw: "weakened test: src/x.test.ts", holds: true, diff: null, ...o });
  const note = (o: Record<string, unknown> = {}) => ({ id: "n1", kind: "disclosure", class: "disclosure", plain: "A note.", file: null, raw: "disclosure: a note", holds: true, diff: null, ...o });

  await leg("GAP advice: read defensively; only a literal false withholds the fix; the next step replaces the fixed sentence", () => {
    eq(model.adviceOf({ advice: { next: " Run the migration first. ", can_another_run_help: false, why: "it needs a secret." } }), { next: "Run the migration first.", canHelp: false, why: "it needs a secret." }, "full advice");
    eq([model.adviceOf({}), model.adviceOf({ advice: "x" }), model.adviceOf({ advice: [] }), model.adviceOf({ advice: { next: 3, can_another_run_help: "no" } })], [null, null, null, null], "malformed advice is none");
    eq([model.noRunHelps({ advice: { can_another_run_help: false } }), model.noRunHelps({ advice: { can_another_run_help: "false" } }), model.noRunHelps({})], [true, false, false], "only false withholds");
    eq(model.noRunLine({ advice: { can_another_run_help: false, why: "the API key is missing." } }), "Another run cannot fix this: the API key is missing. It needs your decision.", "the line says why");
    eq(model.noRunLine({ advice: { can_another_run_help: false } }), "Another run cannot fix this. It needs your decision.", "no reason given");
    eq(model.fixableItems([finding(), finding({ id: "f2", advice: { can_another_run_help: false } }), question()]).map((i: { id: string }) => i.id), ["f1"], "fixable items");
    eq(ci.nextStep(finding({ advice: { next: "Recount the rows." } })), "Recount the rows.", "advice next");
    if (!ci.nextStep(finding()).startsWith("The reviewer says")) throw new Error("no advice must fall back to the fixed sentence");
  });
  await leg("GAP groups: an item another run cannot help is a question, notes are apart", () => {
    const g = model.advisedGroups([finding(), finding({ id: "f2", advice: { can_another_run_help: false } }), question(), note()]);
    eq([g.fix.map((i: { id: string }) => i.id), g.decide.map((i: { id: string }) => i.id), g.notes.length], [["f1"], ["q1", "f2"], 1], "the groups");
  });
  await leg("GAP TESTED: the decisions list draws the three groups, every item keeps its posting buttons, and the fix button counts only helpable items", () => {
    const dec = { source_id: "s", run_id: "r", display_label: "TESTED", decidable: true, receipt_sha256: "f".repeat(64), pr_url: null, all_fair: false, decisions: [], ready: null,
      items: [finding(), finding({ id: "f2", raw: "reviewer finding still open after the fix: DEFECT: needs a secret.", advice: { next: "Add the key.", can_another_run_help: false, why: "it needs a secret" } }), question(), note()].map((c) => ({ id: c.id, kind: c.kind, plain: c.plain, file: c.file, raw: c.raw, decision: null, decided_by: null, decided_at: null, note: null, ...("advice" in c && c.advice ? { advice: c.advice } : {}) })) };
    const checks = [finding(), finding({ id: "f2", raw: dec.items[1]!.raw }), question(), note()];
    const fix = { can: true, whyNot: null, busy: false, onFix: () => {}, note: "This continues the draft." };
    const h = renderToStaticMarkup(createElement(ci.DecisionsView, { dec, checks, busy: false, msg: null, onDecide: () => {}, onReady: () => {}, onSendBack: () => {}, fix }));
    const t = text(h), a = t.indexOf("Loki can fix 1"), b = t.indexOf("Needs your decision 2"), c = t.indexOf("Notes: 1, 1 not decided yet");
    if (!(a >= 0 && b > a && c > b)) throw new Error("the three groups are not drawn in order with the unhelpable finding under Needs your decision");
    if (t.indexOf("Add the key.") < b) throw new Error("the finding another run cannot help is not under Needs your decision");
    eq((h.match(/>It is fair<\/button>/g) ?? []).length, 4, "every item keeps its decision buttons");
    if (!h.includes(">Have Loki fix this</button>")) throw new Error("the fix button does not count only the one helpable finding");
    if (!t.includes("Add the key.") || !t.includes("Another run cannot fix this: it needs a secret. It needs your decision.")) throw new Error("the advice is not shown under its item");
    if (!/<details[^>]* open=""><summary[^>]*>Notes: 1, 1 not decided yet/.test(h)) throw new Error("undecided notes are hidden");
    const none = renderToStaticMarkup(createElement(ci.DecisionsView, { dec, checks, busy: false, msg: null, onDecide: () => {}, onReady: () => {}, onSendBack: () => {} }));
    if (none.includes("Have Loki fix")) throw new Error("a fix button without a fix action");
  });
  await leg("GAP Start: canDo turns Start off with the plain reason, the queue says a runner will pick it up, and a queued answer reads queued", () => {
    eq(model.canDo("start", { act: false, queue: false, repo_local: null }).ok, false, "no act and no queue");
    eq([model.canDo("start", { act: false, queue: true, repo_local: null }).ok, model.canDo("start", null).ok], [true, true], "queue or an older server");
    eq([model.startQueueLine({ act: false, queue: true, repo_local: null }), model.startQueueLine({ act: true, queue: false, repo_local: null }), model.startQueueLine(null)], ["A runner will pick this up.", null, null], "queue line");
    eq(model.startView({ state: "queued", queued: true, run_id: null }), { phase: "queued", text: "Queued. A runner will pick this up.", run: null }, "a queued start");
    eq(model.startView({ state: "queued", item: { worker_wait: "No workers are currently authorized in east." } }).text,
      "No workers are currently authorized in east.", "a queued start surfaces the worker diagnostic");
    eq(model.startView({ state: "running", run_id: "r", source_id: "s" }).phase, "running", "a started run is unchanged");
    eq([nwc.ackLine({ state: "queued", queued: true, item_id: "q-1" }), nwc.ackLine({ command: "start o/r#1", pid: 7 })], ["queued as q-1", "loki start o/r#1 (pid 7)"], "the Details line");
    const st = { data: { repo: "o/r", issues: [], prs_checked: true, truncated: false, can_start: true, checkouts: [] }, err: null, loading: false };
    if (!String(ri.listBlock(st, { act: false, queue: false, repo_local: null })).startsWith("Cannot start because")) throw new Error("the issue list does not take canDo's reason");
    eq([ri.listBlock(st, null), ri.listBlock(st, { act: false, queue: true, repo_local: null })], [null, null], "a start or a queue is allowed");
    eq(li.answerText({ number: 3, status: "queued", reason: null, code: null }), "Queued: a runner will pick this up", "a queued issue");
    eq(li.outcomeText(true, [{ number: 3, status: "queued", reason: null, code: null }, { number: 4, status: "queued", reason: null, code: null }]), "Queued 2 issues. A runner will pick them up, and they show under All work as they begin.", "queued outcome");
  });
  await leg("GAP continued attempt: the run detail's continued_from is read when the intake event is not on screen; a checked line stays measured", () => {
    const cf = continuedFrom({ continued_from: { pr_url: "u", continues: { run_id: "r-1", lines_met: 3, lines_total: 5, findings: 2, fix_run: null, proof_reused: true, extra: "x" } } });
    eq(cf, { continues: { run_id: "r-1", lines_met: 3, lines_total: 5, findings: 2, fix_run: null, proof_reused: true } }, "the server passes the continues object");
    eq([continuedFrom({}), continuedFrom({ continued_from: { pr_url: "u" } }), continuedFrom(null)], [null, null, null], "no continues");
    const heartbeats = [{ type: "heartbeat", stage: null, data: {} }];
    eq(model.continuesLine(model.continuesOf(heartbeats, { continued_from: cf })), "Continues attempt r-1: 2 findings to fix; 3 of 5 lines were met there and are checked again at the end.", "from the detail");
    eq(model.continuesOf(heartbeats, null), null, "neither has it");
  });
}

// ---- The frame (release 11.250.0, items 5 and 6): sidebar, empty Hub, unknown repository, one table rule, one chip set, Settings words, accessibility ----
// D1 to D13 below. The browser legs open the build control-ui.sh made (LOKI_UI_DIST) in the machine's own Chromium, from fixed answers or from a real
// empty createApp; with no build or no browser they print SKIP and why, never PASS. LOKI_UI_SHOTS=<folder> also writes pictures (docs/dev/ui-rule.md).
// Plants run 2026-12-19, each turned its leg red and was restored: App.tsx lists the server's folders again when no run names a repository (D1);
// D9b (Connections): drop put_back from the buttons in PartRow, or draw Remove on a default row (ignore r.actions), or word a stand-in mark as "passed on the real system"; each run once red, then restored.
// App.tsx draws the repository page for an unknown name (D2); a second table breakpoint in Settings.tsx (D3); labelTables not called (D3b); labelClass
// forgets NOT PROVEN (D4); OverviewView draws its tiles for an empty period (D5); the checks link loses its current mark (D6); the palette row is gone
// (D7); --fg3 back to its old grey (D8); the process ids above Details (D9). The side bar and its drawer went in 13.6.0, and with them D10 and the drawer in D8 and D11.
// Plants run 2026-12-22, each turned its leg red and was restored: a plain effect closes the search, so the focus is lost (D11); a link in a sentence with no
// line under it, a chart drawn as one picture and a card heading that skips a level (D8).
// Plants of the review fixes, the same day, each turned its leg red and was restored: workspace.ts names no folder (D12, D2c); data.ts drops the recorded
// repositories (D1, D2c); a chip in a stacked cell keeps one line, and .note keeps a long word whole (D3b); WorkList.tsx marks its row with aria-selected,
// and the tile text is back at opacity .78 (D8); the cmd words drawn with their backticks (D9); j starts from the first marked row again (D13).
{
  const { existsSync, readdirSync, readFileSync, mkdirSync } = await import("node:fs");
  const { userInfo } = await import("node:os");
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
  const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const draw = (c: unknown, p: Record<string, unknown>): string => renderToStaticMarkup(createElement(c, p));
  const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
  const data = await import(join(ui, "lib/data.ts")), pages = await import(join(ui, "lib/pages.ts")), router = await import(join(ui, "lib/router.ts")), api = await import(join(ui, "api.ts"));
  const sh = await import(join(ui, "components/Shell.tsx")), se = await import(join(ui, "components/Settings.tsx")), pal = await import(join(ui, "components/Palette.tsx"));
  const shell = (o: Record<string, unknown> = {}): string => draw(sh.Shell, { menu: "home", title: "Home", needs: 0, open: false, onStart: () => {}, onToggleTheme: () => {}, theme: null, children: null, ...o });
  const tags = (h: string, re: RegExp): string[] => [...h.matchAll(re)].map((m) => m[1]!);

  (globalThis as Record<string, unknown>).location ??= { hash: "", origin: "http://127.0.0.1", hostname: "127.0.0.1", reload: () => undefined }; // the pages read their address since 13.18.0
  await leg("frame D1: only a repository a run names is listed; the menu is three pages, and Spend and Why runs fail are not among them: Montrics holds both", () => {
    eq(data.repoList([]), [], "no run");
    eq(data.repoList([row({}), row({ origin_repo: null }), row({ origin_repo: null, issue_ref: "a/b#3" })]), ["a/b", "o/r"], "named by runs");
    eq(data.repoList([row({}), data.inFolder(row({ origin_repo: null }), "s", { s: "plain" }), data.inFolder(row({}), "s", { s: "other" })], ["O/R", "a/recorded"]), ["a/recorded", "o/r", "plain"], "a folder with no remote, and a recorded repository, once each");
    eq(tags(shell(), /<a href="(#[^"]+)"/g), ["#home", "#work", "#repos"], "links in order");
  });
  await leg("frame D2: an unknown repository reads in plain words with a next step and no error; the sentence the server sends for one is recognised, no other failure is", async () => {
    const h = draw(sh.RepoUnknown, { onHandIn: () => {} });
    ok(h.includes("This Hub has no work under this repository name.") && !/has not worked/.test(h) && h.includes(">New work</button>"), "sentence or next step missing");
    ok(!/class="[^"]*\b(err|bad)\b/.test(h), "drawn as an error");
    const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true, ghImpl: async () => ({ code: 1, stdout: "", stderr: "stub" }) });
    const r = await t.app.request("http://127.0.0.1/v1/repos/issues?repo=no-such-repository", { headers: { host: "127.0.0.1" } }, peer);
    eq([r.status, data.isUnknownRepo(new api.HttpError(r.status, (await r.json()).error))], [400, true], "the server's own answer");
    eq([data.isUnknownRepo(new api.HttpError(502, "GitHub took too long to answer.")), data.isUnknownRepo(new api.HttpError(400, "issue listing needs a GitHub repository; this one has no GitHub remote")), data.isUnknownRepo(new Error("x"))], [false, false, false], "other failures");
  });
  await leg("frame D3: the old style sheet is gone, and no component sets a table style for a width of its own", () => {
    ok(!existsSync(join(ui, "styles/old.css")), "old.css is back"); // a table that is narrow draws its rows as a list since 13.18.0 (Table.tsx summary), not by a rule
    for (const f of readdirSync(join(ui, "components"))) {
      if (["Controls.tsx", "Shell.tsx", "Table.tsx"].includes(f)) continue; // the shared parts own the width of the frame (13.18.0)
      const s = readFileSync(join(ui, "components", f), "utf8");
      ok(!/@media|innerWidth|(?:min|max)-width\s*:/.test(s), `${f} sets its own breakpoint`);
    }
  });
  await leg("frame D4: every check kind has a word, and the one table of words (Checks.tsx STATES) names it", async () => {
    const { STATES } = await import(join(ui, "components/Checks.tsx"));
    // the class of a chip went with the chips (13.18.0): a check says its state by a word
    const want: [string, string][] = [["VERIFIED", "Verified"], ["TESTED", "Tested"], ["FAILED", "A test fails"], ["NOT_PROVEN", "Not proven"], ["NO_PROOF", "Nothing to run"], ["BLOCKED", "Blocked"]];
    for (const [k, word] of want) { eq(STATES[k].word, word, k); }
    eq(new Set(want.map(([k]) => STATES[k].word)).size, want.length, "one word per kind");
  });
  await leg("frame D6: #checks is its own page under Repositories, the old #spend and #causes are marked under Montrics, and the menu marks one entry only", async () => {
    eq(router.parse("#checks").hub, "checks", "route");
    const nav = await import(join(ui, "lib/nav.ts")), cur = (h: string): string[] => tags(shell({ menu: nav.menuOf(router.parse(h)) }), /<a href="(#[^"]+)"[^>]*aria-current="page"/g);
    eq(["#checks", "#montrics", "#spend", "#causes", "#settings"].map(cur), [["#repos"], [], [], [], []], "current"); // Montrics and Settings are under More
    eq(["#montrics", "#spend", "#causes", "#settings", "#deploys"].map((h) => nav.menuOf(router.parse(h))), Array(5).fill("more"), "under More");
    const prior = location.hash;
    try {
      location.hash = "#checks";
      const page = shell({ menu: nav.menuOf(router.parse(location.hash)), title: "Pull request checks", canStart: false });
      eq(tags(page, /<h1[^>]*>([^<]*)<\/h1>/g), ["Pull request checks"], "one page heading on the checks route");
    } finally { location.hash = prior; }
  });
  await leg("frame D7: the palette opens Pull request checks, Get started and What is real today once each, Changes and Goals are not in it, and every row that goes somewhere opens a page of its own", async () => {
    const a = pal.paletteActions({ repos: [], org: false, onNew: () => {}, onToggleTheme: () => {} }) as { label: string; group?: string; go: () => void }[];
    eq(["Pull request checks", "Changes", "Changes overview", "Get started", "Deploy and connect", "What is real today", "Goals"].map((l) => a.filter((x) => x.label === l).length), [1, 0, 0, 0, 0, 1, 0], "rows");
    const g = globalThis as { location?: { hash: string } }, was = g.location, at: string[] = [];
    try { for (const x of a) if (x.group === "Go to") { g.location = { hash: "" }; x.go(); at.push(g.location.hash); } } finally { g.location = was; }
    eq([new Set(at).size === at.length, at.filter((h) => h !== "#home" && router.parse(h).view === "needs")], [true, []], "an address twice, or one that opens no page");
    const owner = pal.paletteActions({ repos: [], org: true, onNew: () => {}, onToggleTheme: () => {} }) as { label: string; go: () => void }[];
    const opens = (label: string): string => { const g2 = { hash: "" }, had = g.location; try { g.location = g2; owner.find((x) => x.label === label)?.go(); } finally { g.location = had; } return g2.hash; };
    eq([opens("Audit log"), opens("Access and endpoints")], ["#settings/audit", "#settings/access"], "each name opens the page it names");
    const real = await import(join(ui, "components/Real.tsx")), had = location.hash;
    try {
      location.hash = "#settings/about?q=no-such-part";
      const h = draw(real.Real, {});
      ok(/<h1[^>]*>What is real today<\/h1>/.test(h) && h.includes("No part matches"), "the page has another name, or its search is not read from the address");
    } finally { location.hash = had; }
    ok(["Keys"].every((g) => a.some((x) => x.group === g)) && a.filter((x) => x.group === "Keys").length >= 5, "the keys are listed in the palette");
    const st = readFileSync(join(ui, "components/Settings.tsx"), "utf8"); ok(st.includes("<Connect />") && st.includes("<Real />"), "Connections and What is real today are in Settings, not pages");
  });
  await leg("frame D9: Settings shows the process ids only under Details", () => {
    const info = { pid: 15974, keeper_pid: 4242, supervised: true, version: "unknown", installed_version: "unknown", latest_version: null, started_at: null, restarts: [], stopped: null, failed: null };
    const h = draw(se.ServiceFacts, { info }), out = h.replace(/<details[\s\S]*?<\/details>/g, "");
    ok(h.includes("15974") && !/pid|15974|4242/.test(out), "a process id outside Details"); ok(!/unknown/i.test(out), "a bare unknown");
  });
  await leg("frame D9 providers: a provider whose login this page cannot see is not said to be signed out; the service's sentences name one command, and the table says it is loading", () => {
    const t = draw(se.ProvidersTable, { rows: [{ id: "claude", installed: true, version: "2.0.0", auth_present: false, tiers: {} }] });
    const say = draw(sh.Say, { text: model.serviceText("unsupervised") });
    ok(/>loki dashboard<\/(code|span)>/.test(say) && !say.includes("`"), "a command drawn with backticks");
    ok(![model.SERVICE_HINT, model.SERVICE_DOWN, ...["back", "timeout", "unsupervised", "stopped", "error"].map((x) => model.serviceText(x))].some((x) => /dashboard/i.test(x.replace(/`[^`]*`/g, ""))), "a second name for this Hub");
    ok(/lk-delay/.test(draw(se.ProvidersTable, { rows: null })), "no loading row");
    ok(!/in env|not signed in/i.test(t), "a provider this page cannot see the login of reads as not signed in");
  });
  await leg("frame D9b: Connections lists every part by group with the server's titles, the mark in words, a stand-in said to be one, a removed row with Put back, no Remove on a default row, and the notice results", async () => {
    const cx = await import(join(ui, "components/Connect.tsx")), fx = await import("./hub-pages.ts");
    const text = (h: string): string => h.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
    const noop = () => {}, on = { test: noop, peek: noop, remove: noop, restore: noop, close: noop };
    // since 13.18.0 a row is a name, a state and one button; the rest of a part is in the panel its row opens
    const table = (data: unknown): string => draw(cx.ConnectionTable, { data, open: null, busy: false, find: "", kind: [], state: [], on }), part = (r: { id: string }, says: string | null = null): string => draw(cx.PartPanel, { r, says, busy: false, on });
    const row9 = (id: string): { id: string } => fx.CONNECTIONS.rows.find((r: { id: string }) => r.id === id)!;
    const h = table(fx.CONNECTIONS), all9 = fx.CONNECTIONS.rows.map((r: { id: string }) => part(r)).join(" "), t = text(h) + " " + text(all9);
    for (const w of ["Plain git", "GitHub", "Kubernetes", "Postgres", "A file of keys", "A webhook", "A model endpoint", "passed on a test copy", "not run", "the gh login on this machine", "It needs no key", "Not tested yet", "Last tested", "Tried before release"]) ok(t.includes(w), `missing "${w}"`);
    ok(t.includes("This is a test copy, not the real system.") && t.includes("a local folder standing in for the remote"), "a stand-in is not said to be one, or not what it ran against");
    ok(text(part({ ...row9("deploy/kubernetes"), mark: "stand-in", mark_words: "passed on a test copy" } as never)).includes("So far it was tried on a test copy, not on the real system."), "a real part that only passed on a test copy is not said to be so");
    ok(t.includes("Plain git is what Loki falls back to, so it cannot be removed.") && !all9.includes('aria-label="Remove Plain git"'), "a default row offers Remove, or does not say why not");
    ok(all9.includes('aria-label="Test Plain git"') && all9.includes('aria-label="Remove GitHub"') && all9.includes('aria-label="Put back Kubernetes"') && !all9.includes('aria-label="Remove Kubernetes"'), "buttons do not follow the row's actions");
    ok(t.includes("Removed") && t.includes("Failed") && !t.includes("Last answered"), "removed row or failed answer missing");
    ok(!/style=/.test(h), "a style of the page's own");
    const asked = cx.removeAsk(row9("code-host/github")); // the box the panel's Remove opens
    ok(asked.includes("What it does for you stops until you put it back: Reads the issue and opens a pull request for it."), "Remove does not ask once, saying what stops");
    ok(text(part(row9("code-host/github"), "GitHub answered.")).includes("GitHub answered."), "the answer sentence is not shown");
    const n = text(draw(cx.NoticeLines, { out: { none_set: false, results: [{ channel: "webhook", outcome: "delivered", note: "The webhook took it.", at: "x", stand_in: true }, { channel: "email", outcome: "failed", note: "No mail server answered.", at: "x", stand_in: false }, { channel: "slack", outcome: "unknown", note: "Slack sent no answer.", at: "x", stand_in: false }] } }));
    ok(n.includes("webhook : delivered. The webhook took it.") && n.includes("email : failed. No mail server answered.") && n.includes("slack : not known. Slack sent no answer."), n);
    const quiet = text(draw(cx.NoticeLines, { out: { none_set: true, results: [], silent: [{ channel: "slack", note: "it is set, and it was removed. Put it back" }] } }));
    ok(quiet.includes("slack : nothing sent. It is set, and it was removed. Put it back.".replace("It is", "it is")) && !quiet.includes(cx.NO_CHANNEL), `a channel that is set and removed reads as not set: ${quiet}`);
    ok(text(draw(cx.NoticeLines, { out: { none_set: false, results: [{ channel: "email", outcome: "failed", note: "the mail server stopped answering", at: "x", stand_in: true }] } })).includes("stopped answering. This was a test copy"), "two sentences run into each other");
    ok(text(draw(cx.NoticeLines, { out: { none_set: true, results: [] } })).includes(cx.NO_CHANNEL), "no channel set is not said");
    ok(se.settingsTabsOf(false, { kind: "owner", actor: "a" }).map((x: [string, string]) => x[1]).slice(0, 2).join() === "This Hub,Connections", "Connections is not the tab after This Hub");
    ok(!se.settingsTabsOf(false, { kind: "person", actor: "a", scopes: [] }).some((x: [string, string]) => x[0] === "connections"), "a person who may not change it sees the tab");
    ok(se.settingsTabsOf(false, null).some((x: [string, string]) => x[0] === "connections") && !se.settingsTabsOf(true, null).some((x: [string, string]) => x[0] === "connections"), "the owner of a Hub with no organisations does not see the tab, or a person the server did not name does");
    const away = text(draw(se.Settings, { tab: "connections", who: { kind: "person", actor: "a", scopes: [] }, tenancy: false })); ok(away.includes(cx.NOT_ALLOWED) && away.includes("Go to This Hub"), "the not allowed sentence or the way back is missing");
    eq(cx.NOT_ALLOWED, "An admin of the organisation, or the owner of this Hub, sets connections.", "words");
    eq([router.parse("#settings/connections").hub, router.parse("#settings/connections").tab], ["settings", "connections"], "address");
    ok(pal.paletteActions({ repos: [], org: false, onNew: noop, onToggleTheme: noop }).some((x: { label: string }) => x.label === "Connections"), "no palette entry");
    ok(["getConnections", "testConnection", "removeConnection", "restoreConnection", "testNotices"].every((f) => typeof api[f] === "function"), "api");
    ok(Array.isArray(cx.NETWORK_LINES) && typeof cx.NETWORK_NOTE === "string", "NETWORK_LINES and NETWORK_NOTE stay exported");
  });

  // ---- Release 13.12.0: four things drawn on the pages that exist (changes to look at, the app door with its plan, lines, tell me here), each from fixed data. Plants (written, not run):
  // Change draws an approve button (D15); triedLine words "not run" as a pass (D16); usd null drawn as $0.00 (D17); the person's order is sorted by name (D18). ----
  {
    const ne = await import(join(ui, "components/NeedsYou.tsx")), ad = await import(join(ui, "components/AppDoor.tsx")), ln = await import(join(ui, "components/Lines.tsx")), cx = await import(join(ui, "components/Connect.tsx"));
    const noop = () => {};
    const plain = (h: string): string => h.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
    const act = (id: string, o: Record<string, unknown> = {}) => ({ id, label: id, primary: false, method: "POST", path: `/v1/x/${id}`, body: null, ask: [], confirm: null, instead: null, ...o });
    const risk = (o: Record<string, unknown> = {}) => ({ tier: "high", reading: "look", reasons: ["It changes how sign-in works."], look: [{ path: "src/auth.ts", line: 12, why: "The check on the token moved.", href: "https://github.com/acme/api/pull/7/files" }, { path: "src/db.ts", line: null, why: "A query was added.", href: null }], not_checked: ["The migration was not run."], kind: "api", record: { kind: "api", calls: 9, wrong: 2 }, mine: null, wrong_call: act("wrong_call", { label: "Loki read the risk wrong", path: "/v1/needs/wrong-call" }), ...o });
    const need = (id: string, r: unknown) => ({ id, kind: "approval", title: `Change ${id}`, repo: "acme/api", why: "w", at: "2026-12-20T10:00:00Z", link: `#run/s/${id}`, run: { source_id: "s", run_id: id }, question: null, items: [], pr_url: null, goal: null, steps: [], app: null, risk: r });
    // since 13.18.0 Needs you is one table in the server's groups, and what a row waits for is in the panel it opens (#needs?open=<id>)
    const needs = (a: unknown, open = "", told: unknown = null): string => { const loc = (globalThis as unknown as { location: { hash: string } }).location; loc.hash = open ? `#needs?open=${encodeURIComponent(open)}` : ""; try { return draw(ne.NeedsView, { a, error: null, loading: false, onRetry: noop, onDone: noop, told }); } finally { loc.hash = ""; } };
    const panel = (h: string): string => h.slice(h.indexOf('class="lk-panel'));
    const answer = (changes: unknown[]) => ({ changes, items: [], total: changes.length, next_cursor: null, can: { answer: true }, others: 0 });
    await leg("merge queue reviews show the owner, rule and host link without an override", () => {
      const id = "merge-queue:one", card = { ...need(id, null), run: null, group: "review", kind: "hold",
        owner: "alice", why: "Branch rules require review. Request the required review on GitHub.",
        pr_url: "https://github.com/acme/api/pull/7", actions: [] };
      const h = panel(needs({ ...answer([]), queue: [card] }, id)), t = plain(h);
      ok(t.includes("alice") && t.includes(card.why) && h.includes('href="https://github.com/acme/api/pull/7"') &&
        !/Pass anyway|Approve|Merge it/.test(t), "missing review guidance or override");
    });
    await leg("frame D15: Ready to review is one group of what waits on a person; a change says its tier, why, where to look first, what was not looked at, the record of its kind and a way to say Loki read it wrong, and keeps the buttons of its need; a routine one says so; nothing offers approve or merge", () => {
      const low = need("b", risk({ tier: "low", reading: "routine", not_checked: [], wrong_call: act("wrong_call", { instead: "A person says whether Loki read this change wrongly." }) })), a = answer([need("a", risk()), low]);
      const list = plain(needs(a)), h = panel(needs(a, "a")), t = plain(h);
      ok(/Ready to review 2/.test(list), `the group is missing: ${list.slice(0, 300)}`);
      ok(t.includes("High risk") && t.includes("It changes how sign-in works.") && t.includes("Look here first") && t.includes("Not looked at") && t.includes("The migration was not run."), `a part of the reading is missing: ${t.slice(0, 400)}`);
      ok(t.includes("People said Loki read 9 changes of this kind wrongly."), "the record of the kind");
      ok(/<a [^>]*href="https:\/\/github.com\/acme\/api\/pull\/7\/files"/.test(h) && t.includes("src/db.ts A query was added."), "a place links only when the server gave an address");
      ok(/<details><summary[^>]*>Details<\/summary>.*Loki read the risk wrong.*<\/details>/s.test(h) && !/Approve|Merge/i.test(t), "the way to say it is wrong is under Details, and nothing approves or merges");
      const b = plain(panel(needs(a, "b")));
      ok(b.includes("Loki read this as a routine change.") && !b.includes("Not looked at") && b.includes("A person says whether Loki read this change wrongly.") && !b.includes("Loki read the risk wrong"), `a routine change, or an agent who sees a button: ${b.slice(0, 400)}`);
      ok(plain(panel(needs(answer([{ ...need("d", risk()), actions: [act("start_again", { label: "Start it again" })] }]), "d"))).includes("Start it again"), "a button of the need stays with it");
      ok(!plain(panel(needs(answer([need("n", null)]), "n"))).includes("How closely to read it"), "a need with no stored reading draws a reading");
    });
    await leg("frame D15: single and grouped merge offers require the reviewed head, receipt and destination", () => {
      const label = "Merge it when the rules pass";
      const offer = (id: string, override: object = {}) => ({ ...need(id, risk()), actions: [act("merge_one", {
        label, path: "/v1/ship/delivery/merge", confirm: "Merge after checks?",
        body: { repo: "acme/api", change: id, head: "a".repeat(40), receipt: "b".repeat(64), target: "release/v1", target_sha: "c".repeat(40), ...override },
      })] });
      const single = (o: object) => plain(panel(needs(answer([offer("a", o)]), "a"))).includes(label);
      const group = (o: object) => plain(needs(answer([offer("a"), offer("b", o)]))).includes("Merge these 2 when the rules pass");
      ok(single({}) && group({}), "complete offers are actionable");
      for (const o of [{ receipt: undefined }, { receipt: "a".repeat(63) }, { head: "bad" }, { target_sha: "" }, { target: null }]) {
        ok(!single(o) && !group(o), "an incomplete offer is omitted in both places: " + Object.keys(o)[0]);
      }
    });
    await leg("frame D15a: what waits on a person comes first, a question at the top; a routine change whose run failed or that asks something is not folded away", () => {
      const q = { ...need("q", null), kind: "question", title: "Which currency", link: "#run/s/q" }, hold = { ...need("h", null), kind: "hold", title: "The payments hold" };
      const failed = { ...need("f", risk({ reading: "routine" })), lines: { label: "FAILED", asked: "a", done: "b", left: "c", left_items: [] } }, asks = { ...need("k", risk({ reading: "routine" })), kind: "question", title: "Change k asks" };
      const h = needs({ ...answer([need("a", risk()), failed, asks]), items: [hold, q], total: 5 }), t = plain(h);
      const at = ["Which currency", "The payments hold", "Ready to review", "Change f"].map((x) => t.indexOf(x));
      ok(at.every((x, i) => x >= 0 && (i === 0 || x > at[i - 1]!)), `order: ${at.join()} ${t.slice(0, 400)}`);
      ok(t.includes("Change k asks") && t.indexOf("Change k asks") < t.indexOf("The payments hold") && h.includes('data-proof="Failed"'), "a failed run and one that asks are shown as what they are");
      ok(h.includes('data-testid="list-row"') && panel(needs({ ...answer([]), items: [q], total: 1 }, "q")).length > 1, "a row has an address that opens it");
    });
    await leg("frame D15c: the card of old schedules names each with its own Turn on and Leave it off, one button for all, and what was left out with why", () => {
      const j = (name: string, note: string | null) => ({ id: name, name, repo: "github.com/acme/api", when: "every day at 02:00", what: "Fix the flaky test", note, actions: [act("on", { label: "Turn on", primary: true }), act("off", { label: "Leave it off" })] });
      const card = { ...need("jobs:moved", null), kind: "hold", run: null, title: "Your old schedules are recurring jobs now", why: "They are off. Turn on what should start by itself again.", link: "#work?view=jobs", jobs: [j("nightly", null), j("weekly", "It was turned off before, too.")], left_out: [{ repo: "github.com/acme/api", name: "report", why: "it printed a report and started no work" }], actions: [act("on", { label: "Turn them all on", primary: true })] };
      const h = panel(needs({ ...answer([]), items: [card], total: 1 }, "jobs:moved")), t = plain(h);
      ok(t.includes("nightly") && t.includes("weekly") && (h.match(/>Turn on</g) ?? []).length === 2 && t.includes("Turn them all on") && t.includes("It was turned off before, too."), t);
      ok(t.includes("report : it printed a report and started no work.") || t.includes("report: it printed a report and started no work."), `left out: ${t}`);
      ok(!/\blines?\b/i.test(t), "no word line");
    });
    await leg("frame D15b: an old question address says what became of it above the list, and opens as it always did", () => {
      eq([router.questionOf(router.parse("#needs/answer?run=src-api%2Fe10-1")), router.questionOf(router.parse("#needs/answer")), router.parse("#needs/answer").hub], [{ source: "src-api", run: "e10-1" }, null, "home"], "address");
      const t = plain(needs(answer([]), "", { state: "answered", by: "ana", at: "2026-12-20", say: "This question was answered by ana on 2026-12-20." }));
      ok(t.includes("This question was answered by ana on 2026-12-20.") && t.includes("Nothing needs you."), t);
    });
    await leg("frame D16: the door shows Open your app and a put button only when the server listed it; the plan says one line per change and how it was tried; not run is never a pass", async () => {
      const api = await import(join(ui, "api.ts")), original = globalThis.fetch;
      const expected_deploy = "ship-20261222T100000Z-aabbcc", sent: unknown[] = [];
      globalThis.fetch = Object.assign(async (_path: unknown, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, say: "Recorded" });
      }, original);
      try {
        for (const kind of ["accept", "rollback"]) {
          const body = { repo: "github.com/acme/api", target: "web", environment: "staging" };
          const offered = (pin?: string) => ({ ...act(kind === "accept" ? "accept" : "roll_back"),
            path: "/v1/ship/" + kind, body: { ...body, expected_deploy: pin } });
          const before = sent.length;
          const gitops = offered(expected_deploy);
          for (const [action, asked] of [[offered(), {}], [offered("wrong"), {}], [offered(expected_deploy), { expected_deploy }],
            [offered(expected_deploy), { reason: "Reviewed this build" }],
            [{ ...gitops, body: { ...gitops.body, gitops_move: expected_deploy } }, {}]]) {
            const why = await api.doAction(action, asked).catch((e: Error) => e.message);
            ok(why.includes("Open Live") && sent.length === before, "only Live can send a deployment decision, including an exact offer");
          }
        }
        await api.doAction(act("take_back", { path: "/v1/ship/delivery/undo", body: { repo: "github.com/acme/api", change: "change-a", step: 1 } }), {});
        eq(sent, [{ repo: "github.com/acme/api", change: "change-a", step: 1 }], "the separate change-level undo still works");
      } finally { globalThis.fetch = original; }
      const repo = "github.com/acme/api", takeBack = (environment: string, label: string, extra = {}) =>
        act("take_back", { label, path: "/v1/ship/rollback", body: { repo, target: "web", environment, expected_deploy, ...extra } });
      const door = { target: "web", open: { environment: "staging", url: "https://stg.example.com" }, actions: [act("put_staging", { label: "Put it in staging" }), act("put_live", { label: "Put it live", ask: [{ name: "confirm", label: "Type production to confirm", required: true }] }), takeBack("staging", "Take back staging"), takeBack("production", "Take back live")] };
      const link = draw(ad.DoorActions, { repo, door: { ...door, actions: [takeBack("staging", "Take back staging", { gitops_move: expected_deploy })] } });
      ok(link.includes('href="#live?') && link.includes("at=staging") && link.includes("expected_deploy=" + expected_deploy) && plain(link).includes("Review GitOps in Live for staging") &&
        !link.includes("Take back staging"), "generic GitOps requests open the original review in Live");
      const t = plain(draw(ad.AppDoor, { repo: "github.com/acme/api", door }));
      ok(t.includes("Open your app") && t.includes("Put it in staging") && t.includes("Put it live") && t.includes("Review in Live for staging") && t.includes("Review in Live for production") && !t.includes(ad.NOT_THIS), t);
      ok(plain(draw(ad.AppDoor, { repo: "r", door, notThis: true })).includes("not this change"), "on the page of a run it says the app is not this change");
      const no = plain(draw(ad.AppDoor, { repo: "r", door: { target: "web", open: null, actions: [act("put_live", { instead: "The person who runs this Hub decides this." })] } }));
      ok(!no.includes("Open your app") && !no.includes("Put live") && no.includes("The person who runs this Hub decides this."), no);
      const p = (tried: unknown, more: object = {}) => plain(draw(ad.PlanText, { plans: [{ target: "web", environment: "staging", provider: "x", commit: "abc1234def56789", keys_from: "env", ok: true, ...more, changes: ["Replace build abc with def", "Run the migration"], note: "Takes about a minute.", tried }] }));
      const standIn = p({ adapter: "deploy/x", mark: "stand-in", words: "passed on a stand-in", against: "local-sim", checked_at: "2026-12-20T09:00:00Z" });
      ok(standIn.includes("Replace build abc with def") && standIn.includes("Run the migration") && standIn.includes("Tried against: passed on a stand-in (local-sim), 2026-12-20"), standIn);
      const notRun = p({ adapter: "deploy/x", mark: "not run", words: "passed", against: null, checked_at: null }); ok(notRun.includes("Tried against: not run") && !notRun.includes("passed"), notRun);
      ok(standIn.includes("Build abc1234def56"), "the build the yes is for is shown");
      const tried = { adapter: "deploy/x", mark: "real", words: "passed", against: null, checked_at: null }, stuck = p(tried, { blocked: ["this build is not on preview yet"], next: "preview" }); ok(stuck.includes("This build is not on preview yet."), `what is missing is said: ${stuck}`);
      ok(p(tried, { there: true, changes: [] }).includes("This build is already there"), "a build that is there already");
    });
    await leg("frame D17: recurring jobs show when, what, where, leave, owner and stand-in in sentences, how it is doing with the reason, a cost that was not measured as that, bad files and a Hub that stopped looking above the rows, and the empty state gives the command", () => {
      const job = (o: Record<string, unknown> = {}) => ({ id: "1a2b3c4d5e6f7a8b", name: "nightly", repo: "acme/api", file: "loki/jobs/nightly.json", sha256: "0", when: "Every day at 02:00", what: "Fix the flaky test", where: "acme/api", leave: "nothing beyond a draft", owner: "ana", stand_in: "bo", off: false, off_by: null, off_at: null, next_due: "2026-12-23T02:00:00Z", waits: null, on_by: "ana", lamp: "red", lamp_word: "Needs a look", lamp_why: "It was due at 02:00 and did not start.", runs: [{ firing: "f1", due_at: "2026-12-21T02:00:00Z", fired_at: "2026-12-21T02:00:05Z", cause: "schedule", late: false, state: "fired", note: null, by: null, run: { source_id: "s", run_id: "r1" }, label: "VERIFIED", usd: null }], runs_total: 1, usd_total: null, usd_runs: 0, call: null, pace_usd_week: null, pace_say: "not measured", moved_from: "schedules.json:old", trace_id: null, actions: [act("run_once", { label: "Run once now" })], ...o });
      const a = { jobs: [job(), job({ id: "2", name: "weekly", lamp: "off", lamp_word: "Off", off: true, lamp_why: "It is off.", owner: "Nobody owns this job yet. Name an owner and a stand-in in its file.", call: "http://127.0.0.1:1/v1/jobs/2/fire", usd_total: 3, usd_runs: 2, moved_from: null, runs: [], runs_total: 5, actions: [act("on", { label: "On" })] })], bad: [{ repo: "acme/api", file: "loki/jobs/bad.json", why: "when is missing" }], read_at: "x", keeper: { alive: false, last_tick_at: null } };
      // since 13.18.0 the jobs are a table on Work and the rest of a job is in the panel its row opens (Lines.tsx Jobs)
      const jobs = (a0: unknown, openId: string | null = null, error: unknown = null, canAdd = true): string => plain(draw(ln.Jobs, { jobs: { a: a0, error, load: noop }, openId, onOpen: noop, onClose: noop, canAdd, adding: false, setAdding: noop, me: "ana" }));
      const t = jobs(a), one = jobs(a, "1a2b3c4d5e6f7a8b"), two = jobs(a, "2");
      ok(one.includes("It was due at 02:00 and did not start.") && one.includes("Run once now") && one.includes("Not measured.") && !one.includes("$0.00"), one);
      ok(one.includes("Every day at 02:00") && one.includes("Fix the flaky test") && one.includes("nothing beyond a draft") && !one.includes("schedules.json:"), "sentences are missing, or a raw name is shown");
      ok(two.includes("Nobody owns this job yet. Name an owner and a stand-in in its file.") && t.includes("loki/jobs/bad.json in acme/api could not be read, so it starts nothing: when is missing.") && t.includes("nothing starts by itself until it does"), "owner, bad file or keeper not said");
      ok(!/\blines?\b/i.test(t), "no word line"); ok(t.indexOf("nothing starts by itself until it does") < t.indexOf("nightly"), "bad files and the keeper are said above the rows");
      ok(jobs({ ...a, jobs: [], bad: [], keeper: { alive: true, last_tick_at: "x" } }).includes("Add a recurring job"), "the empty state gives the way to add one");
      ok(!/No recurring job yet|starts nothing/.test(jobs(null)), `loading reads as empty: ${jobs(null)}`);
      ok(jobs(null, null, { status: 403, message: "x" }).includes(ln.JOBS_NOT_ALLOWED), "not allowed");
      ok(two.includes("$3.00"), `a job with a known cost does not say it: ${/Cost .{0,90}/.exec(two.slice(two.indexOf("It may")))?.[0]}`);
    });
    await leg("frame D18: Where you are told lists the set channels in the person's order, with Save and Test, and the record under Details names a stand-in", () => {
      const c = { person: "ana", say: null, channels: ["slack", "email"], available: [{ channel: "email", set: true, off: false, where: "ana@example.com", stand_in: false }, { channel: "slack", set: true, off: false, where: "a channel", stand_in: true }, { channel: "teams", set: false, off: false, where: "", stand_in: false }], record: [{ question_key: "q", channel: "slack", outcome: "delivered", note: "Slack took it.", stand_in: true, at: "2026-12-20T10:00:00Z", run: null }] };
      const on = { reorder: noop, up: noop, down: noop, use: noop, leave: noop, save: noop, test: noop, retry: noop };
      const h = draw(cx.TellHereView, { c, order: c.channels, error: null, busy: false, said: null, notice: null, on }), t = plain(h);
      ok(t.includes("Where you are told") && t.indexOf("slack") < t.indexOf("email") && t.includes("Save") && t.includes("Send a test notice"), t);
      ok(!t.includes("teams is set"), "a channel that is not set is not offered");
      // the record is under a fold that is drawn once opened: its sentence is read in the source
      ok(readFileSync(join(ui, "components/Connect.tsx"), "utf8").includes('{r.stand_in ? " This was a test copy, not the real service." : ""}'), "a row from a test copy is named as one");
      ok(plain(draw(cx.TellHereView, { c: { ...c, channels: [] }, order: [], error: null, busy: false, said: null, notice: null, on })).includes(cx.TELL_NOWHERE), "an empty order says nowhere");
      ok(plain(draw(cx.TellHereView, { c: { ...c, available: [] }, order: [], error: null, busy: false, said: null, notice: null, on })).includes(cx.NO_SET_CHANNEL), "no channel set");
      ok(!t.includes("a channel") && t.includes("Where each is set, and what was sent to you"), "the name of a setting is under a fold");
      ok(plain(draw(cx.TellHereView, { c: { ...c, channels: [], say: "The channels of this Hub belong to the organisation that runs it." }, order: [], error: null, busy: false, said: null, notice: null, on })).includes("belong to the organisation that runs it"), "a person of another organisation is told why");
    });
  }

  // ---- Release 12.0.0: goals in the frame (H1 to H7). Plants run 2026-12-19, each turned its leg red and was restored: programs.ts goalBucket lists a finished goal under Needs you (H1);
  // goalIdOf links every change (H2); readGoals drops its one-minute wait (H7). ----
  const gid = "1a2b3c4d5e6f7a8b", goal = (o: Record<string, unknown> = {}) => ({ program_id: gid, goal: "Add an invoice export. It should write a CSV and a PDF.", state: "waiting", waiting_for: { reason: "an answer", resets_at: null },
    questions: [{ part: "p1", run_id: "e10-1", question: "Which columns?", answer_with: 'loki answer e10-1 --text "<your answer>"' }], repo: "acme/api", change_id: `program-${gid}`,
    record: ".loki/milestones/x.json", wave: 1, parts: [{ id: "p1", wave: 1, title: "Write the CSV", state: "held", run_id: "e10-1", receipt: null, note: null }], acceptance: { proven: 0, total: 1, open: 1, dropped: [], lines: [{ id: "L1", text: "The export writes a CSV", state: "open", proven_by: null, reason: null }] },
    answers: 0, usd_so_far: null, cost_measured: 0, cost_runs: 1, elapsed_s: 60, opened_by: { host: "h", pid: 1, this_host: true, alive: true }, next: "Answer the open question.", pull_request: null, ...o });
  // The lists below are the server's own (routes/work.ts listWork, programs.ts goalBucket): the browser draws what they answer. How a goal stands for its parts is in control-hub.ts (JOIN goals).
  const { goalBucket } = await import(join(ROOT, "packages/control-plane/src/server/routes/programs.ts")), placed = (g: Record<string, unknown>) => ({ origin: null, ...g, bucket: goalBucket(g) });
  await leg("goals H1: each goal is one row on its list (Needs you while it waits on a person, Running, Delivered once finished, History once stopped); its row opens its page", async () => {
    const fin = goal({ program_id: "f".repeat(16), state: "finished", waiting_for: null, questions: [] }), stop = goal({ program_id: "e".repeat(16), state: "stopped", waiting_for: null, wanted: "stopped", stop_reason: "stopped by you in the Loki Hub", questions: [] }), lim = goal({ program_id: "d".repeat(16), questions: [], waiting_for: { reason: "usage_limit", resets_at: null } });
    const login = goal({ program_id: "c".repeat(16), questions: [], waiting_for: { reason: "login", resets_at: null } });
    eq([goal(), fin, stop, lim, login].map(goalBucket), ["needs", "delivered", "history", "running", "needs"], "the lists");
    // since 13.18.0 a goal is a row of the one Work table (its place and its link are read in a browser, H1d and H2b); what it waits for is model.goalLine
    const h = [goal(), login].map((g) => model.goalLine(placed(g) as never)).join(" | "), rest = [fin, stop, lim].map((g) => model.goalLine(placed(g) as never)).join(" | ");
    ok(!h.includes("It should write") && h.includes("Waiting for you: 1 question.") && h.includes("Waiting for you: sign in to your AI provider again."), `words: ${h}`);
    ok(rest.includes("Finished.") && rest.includes("Stopped.") && rest.includes("Waiting for your AI provider's usage limit to reset."), `the other lists' words: ${rest}`); ok(!/%|sample/i.test(h), "a percent or sample word");
  });
  await leg("goals H1c: a goal waits on a person whether or not its process is alive: wanted and the open question decide, not state", () => {
    const dead = (o: Record<string, unknown>) => goal({ state: "stopped", waiting_for: null, ...o }), on = (...g: Record<string, unknown>[]): string[] => g.map((x) => goalBucket(x));
    eq(on(dead({ wanted: "held", questions: [] }), dead({ wanted: "running" }), dead({ wanted: "stopped" }), goal({ state: "finished", wanted: "stopped", waiting_for: null }), dead({ wanted: "held", stop_reason: "usage cap", questions: [] }), dead({ wanted: "running", questions: [] })), ["needs", "needs", "history", "delivered", "needs", "history"], "held and dead, a question and dead, stopped, finished, the spending cap, dead with nothing asked");
    eq(on(goal({ questions: [], waiting_for: { reason: "usage_limit", resets_at: null }, wanted: "running" }), goal({ state: "running", waiting_for: null, questions: [], wanted: "running" })), ["running", "running"], "the provider's wait and a goal that works");
    eq(model.goalWaitLine(dead({ wanted: "held", questions: [] }) as never), "Waiting for you: it is on hold.", "a hold in words");
    eq([model.workSub(2, 2, "x", 1), model.workSub(0, 0, "x", 1)], ["1 long goal and 2 pieces of work.", "1 long goal."], "the line above the list");
  });
  await leg("goals H9: goals that cannot be read are said above the rows: a failed read with Try again, each folder that was skipped, another machine; nothing when all was read", async () => {
    const wl = await import(join(ui, "components/WorkList.tsx")), st = (o: Record<string, unknown>) => ({ data: null, error: null, loading: false, served: true, here: true, ...o });
    const show = (o: Record<string, unknown> | undefined): string => draw(wl.GoalsNotes, { g: o === undefined ? undefined : st(o) });
    const failed = show({ error: "the status command took too long" }), skipped = show({ data: { read_at: "t", programs: [], skipped: [{ repo: "shop", why: "`loki status` did not answer within 25 seconds." }] } });
    ok(failed.includes("Could not read the long goals: the status command took too long") && failed.includes(">Try again</button>"), "a failed read is not said");
    ok(skipped.includes("Could not read the goals in shop.") && skipped.includes("did not answer within 25 seconds"), "a skipped folder is not named");
    ok(show({ here: false }).includes("Goals are read from the folders on the machine that serves the Hub"), "another machine is not said");
    eq([show({ data: { read_at: "t", programs: [], skipped: [] } }), show({ served: false, error: "x" }), show(undefined)], ["", "", ""], "all read, an older server, not read yet: nothing");
  });
  await leg("goals H2: only a change whose id is program-<16 hex> is part of a long goal; its run page and its change page link the goal, a change list row says it", async () => {
    eq(["program-" + gid, "program-1a2b", "chg-one", "xprogram-" + gid, null, undefined].map((x) => model.goalIdOf(x as string)), [gid, null, null, null, null, null], "ids");
    ok(draw(sh.PartOfGoal, { changeId: `program-${gid}` }).includes(`href="#goal/${gid}"`) && draw(sh.PartOfGoal, { changeId: `program-${gid}`, link: false }).includes("Part of a long goal") && !draw(sh.PartOfGoal, { changeId: `program-${gid}`, link: false }).includes("href"), "the link");
    eq(draw(sh.PartOfGoal, { changeId: "chg-one" }) + draw(sh.PartOfGoal, { changeId: null }), "", "any other change");
    const wd = await import(join(ui, "components/WorkDetail.tsx")), run = (id: string): string => { const d = { ...row({ verdict: "VERIFIED", status: "completed", title: "Part one", change_id: id }), stages: [], stages_completed: [], receipt: null, acceptance: [], not_proven: [], not_proven_plain: [] }; return draw(wd.RunPage, { r: d, d, err: null, section: "overview", back: null, bucket: "delivered", onDismiss: () => {}, onGone: () => {} }); };
    ok(run(`program-${gid}`).includes(`href="#goal/${gid}"`) && !run("chg-one").includes("Part of a long goal"), "run page");
    eq(draw(sh.PartOfGoal, { changeId: `program-${gid}`, whole: true }), draw(sh.PartOfGoal, { changeId: `program-${gid}` }), "one wording: a part of a long goal");
  });
  await leg("goals H3: #goal/<id> is the route of one goal and marks no sidebar entry; #goals is no page, and Goals is no sidebar entry", () => {
    eq([router.parse("#goals").hub ?? null, router.parse("#goals").view, router.parse(`#goal/${gid}`).hub, router.parse(`#goal/${gid}`).goal, router.href.goal(gid)], ["home", "needs", "goals", gid, `#goal/${gid}`], "routes");
    ok(!shell({}).includes("#goals"), "a Goals entry in the sidebar");
  });
  await leg("palette: the keys are text to read, not rows to choose, and a search that did not answer says so instead of saying nothing matches", async () => {
    const acts = pal.paletteActions({ repos: [], org: false, onNew: () => {}, onToggleTheme: () => {} }), up = (search: unknown, extra: Record<string, unknown> = {}) => draw(pal.PaletteDialog, { onClose: () => {}, actions: acts, search, ...extra });
    const fine = up(() => ({ hits: [], failed: false })), down = up(() => ({ hits: [], failed: true }));
    // the keys left the search for a dialog of their own in 13.18.0 (App.tsx "Keys"), drawn from the same list
    ok(!fine.includes("Move down and up the list") && acts.some((x: { group: string; label: string; cli?: string }) => x.group === "Keys" && x.label === "New work" && x.cli === "n"), "a key is a row to choose, or the list of keys is gone");
    ok(/<Dialog title="Keyboard shortcuts".*<FactList items=\{actions\.filter\(\(a\) => a\.group === "Keys"\)/.test(readFileSync(join(ui, "App.tsx"), "utf8")), "the keys are not drawn as text");
    ok(down.includes("Work search unavailable.") && !down.includes(">No matches<") && !down.includes("Try fewer words"), "a failed search is not said");
    ok(up(() => ({ hits: [], failed: true, retry: () => {} })).includes("Retry search"), "a failed search offers no retry");
    eq(await pal.findWork("x", (async () => { throw new Error("500"); }) as never), { hits: [], failed: true }, "a search that threw reads as no match");
    eq((await pal.findWork("x", (async () => ({ work: [{ title: "Work r1", issue_ref: null, attempts: 1, change_id: "c1", latest: { source_id: "s", run_id: "r" } }] })) as never)).failed, false, "an answer is not a failure");
  });
  await leg("set-up page: a folder with no GitHub name offers the form that takes owner/name, not a sentence about typing an address", async () => {
    const vs = await import(join(ui, "components/VerifySetup.tsx")), page = (repo: string) => draw(vs.VerifySetupView, { repo, st: { data: null, err: null, loading: false }, noAction: false, onNoAction: () => {}, onRefresh: () => {} });
    const bare = page("my-folder");
    ok(bare.includes("Repository on GitHub, as owner/name") && bare.includes(">Set it up</button>") && !bare.includes("#repo/owner/name"), "the form is not there");
    ok(!page("acme/api").includes("Repository on GitHub, as owner/name"), "the form is on a page that knows its repository");
    const enterprise = "ghe.example:8443/acme/api", held = page(enterprise);
    eq(vs.ownerName(enterprise), null, "a qualified enterprise repository cannot become a public slug");
    eq(vs.setupLocation("https://ghe.example/acme/api/pull/8"), null, "an enterprise PR cannot open a public checks page");
    eq(vs.ownerName("github.com/acme/api"), "acme/api", "explicit public repository remains supported");
    ok(held.includes("reads github.com") && held.includes("full pull request URL") && !held.includes(">Refresh</button>") && !held.includes(">Set it up</button>"), "enterprise setup remains read-only with a host-specific next step");
  });
  await leg("goals H4: the palette has no Goals page to open: a goal is found by its row", () => {
    const a = pal.paletteActions({ repos: [], org: false, onNew: () => {}, onToggleTheme: () => {} }) as { label: string; go?: unknown }[];
    eq(a.filter((x) => x.label === "Goals").length, 0, "rows");
  });
  await leg("goals H5: What is real today lists the goal page and its actions, each code only under Experimental, until a real run of a long goal is recorded", async () => {
    const { FEATURES } = await import(join(ROOT, "loki-ts/src/cli/registry.ts"));
    const rows = FEATURES.filter((f: { part: string }) => /^(Goals:|Start a long goal)/.test(f.part));
    eq(rows.map((f: { evidence: { cls: string }; surface: string; state: string }) => [f.surface, f.state, f.evidence.cls]), [["hub", "live", "code-only"], ["hub", "live", "code-only"]], "the two rows");
    ok(rows.every((f: { evidence: { basis: string } }) => /no long goal/i.test(f.evidence.basis) && !/program|stand-in/i.test(f.evidence.basis)), "the basis says what was not shown");
    const real = await import(join(ui, "lib/real.ts")), g = real.realGroups(real.REAL), mine = (x: { part: string }[]) => x.filter((r) => /^(Goals:|Start a long goal)/.test(r.part)).length;
    eq([mine(g.experimental), mine(g.proven), mine(g.notBuilt)], [2, 0, 0], "grouped");
  });
  await leg("goals H7: goals are read at most once a minute, one read at a time, never waited on; an older server, another machine and a failed read are told apart and keep the last answer", async () => {
    data.resetGoals(); let calls = 0, at = 1_000_000, next: () => Promise<unknown> = async () => ({ read_at: "t", programs: [goal()], skipped: [] });
    const get = (async () => { calls++; return next(); }) as never, now = () => at, settle = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
    data.readGoals(false, get, now); data.readGoals(false, get, now); eq(calls, 1, "two asks while one is being read"); await settle();
    eq([data.goalsSnapshot().data?.programs.length, data.goalsSnapshot().loading], [1, false], "read");
    at += 30_000; data.readGoals(false, get, now); eq(calls, 1, "30 s later"); at += 31_000; next = async () => { throw new api.HttpError(502, "the status command took too long"); }; data.readGoals(false, get, now); await settle();
    eq([calls, data.goalsSnapshot().data?.programs.length, data.goalsSnapshot().error], [2, 1, "the status command took too long"], "a failed read keeps the last answer and says why");
    at += 61_000; next = async () => { throw new api.HttpError(403, "not this machine"); }; data.readGoals(false, get, now); await settle();
    eq([data.goalsSnapshot().here, data.goalsSnapshot().served], [false, true], "another machine"); at += 61_000; data.readGoals(true, get, now); eq(calls, 3, "not read again once the server said it is another machine");
    data.resetGoals(); calls = 0; next = async () => { throw new api.HttpError(404, "not found"); }; data.readGoals(false, get, now); await settle();
    eq([data.goalsSnapshot().served, data.goalsSnapshot().error], [false, null], "an older server"); at += 61_000; data.readGoals(false, get, now); eq(calls, 1, "and it is not asked again");
    data.resetGoals();
  });

  // The Hub's own server with work in it: a folder with no remote, a repository, four pieces of work of which three share one change, and a repository
  // known only from its record. HOME is a folder of this fixture's own, so no real record is read or written.
  closeHubs();
  const { mkdtempSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
  const { sourceId } = await import(join(ROOT, "packages/control-plane/src/shipper/ship.ts"));
  const box = realpathSync(mkdtempSync(join((await import("node:os")).tmpdir(), "loki-d-"))), plain = join(box, "plain-folder"), was = { home: process.env.HOME, tmp: process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES };
  mkdirSync(plain); process.env.HOME = join(box, "home"); process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1"; // the box is under the temp folder
  const rec = join(box, "home/.loki/repos/github.com/acme/recorded"); mkdirSync(rec, { recursive: true });
  writeFileSync(join(rec, "record.json"), JSON.stringify({ v: 1, id: "github.com/acme/recorded", remote: null, display: "Acme/Recorded", node_id: null, upstream: null, aliases: [], created_at: "2026-12-01T00:00:00Z", legacy: {} }));
  const worked = createApp({ dbPath: ":memory:", uiDir: existsSync(join(process.env.LOKI_UI_DIST ?? "", "index.html")) ? process.env.LOKI_UI_DIST : undefined, repoDir: plain, loopbackOnly: true, ghImpl: async () => ({ code: 1, stdout: "", stderr: "stub" }) });
  const ask = async (path: string): Promise<any> => (await worked.app.request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1" } }, peer)).json();
  const { changeIdFor } = await import(join(ROOT, "loki-ts/src/engine10/events.ts")), issueChange = (issueRef: string): string => changeIdFor({ env: {}, issueRef, runId: "x" });
  const folderSource = sourceId(plain);
  const work = async (source: string, run: string, hoursAgo: number, start: Record<string, unknown>, title: string, verdict: string): Promise<void> => {
    const at = new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), line = "The total is rounded to two decimals";
    const evs = [["run.started", null, { task_source: start.issue_ref ? "issue" : "text", provider: "claude", model: "a-model", ...start }], ["stage.completed", "intake", { title, task: title, issue_acceptance: [line] }],
      ["stage.completed", "seal", { issue_acceptance: [{ line, status: verdict === "VERIFIED" ? "met" : "unmet", checks: 1 }] }], ["receipt.sealed", null, { receipt_sha256: "a".repeat(64), signed: false, verdict, not_proven: verdict === "VERIFIED" ? [] : ["a check fails: total.test.ts"] }],
      ["run.completed", null, { verdict, not_proven: verdict === "VERIFIED" ? [] : ["a check fails: total.test.ts"] }]].map(([type, stage, d], seq) => ({ v: 1, seq, ts: at, run, type, stage, data: d }));
    const a = await worked.app.request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify({ source, run_id: run, events: evs }) }, peer);
    if (a.status !== 200) throw new Error(`seed ${run}: ${a.status} ${await a.text()}`);
  };
  await leg("frame D12: GET /v1/workspace names the folder of every run that names no repository, and the repositories this machine has a record of; a folder with no run is in neither", async () => {
    eq([(await ask("/v1/workspace")).folders, (await ask("/v1/workspace")).recorded], [{}, ["Acme/Recorded"]], "before any run");
    await work(folderSource, "r-plain", 1, { origin_repo: null, issue_ref: null }, "Round the totals on the invoice page", "NOT_PROVEN");
    await work("src-api", "r-a1", 2, { origin_repo: "acme/api", issue_ref: "acme/api#1", change_id: "chg-one" }, "First part of one change", "VERIFIED");
    await work("src-api", "r-a2", 3, { origin_repo: "acme/api", issue_ref: "acme/api#2", change_id: "chg-one" }, "Second part of one change", "NOT_PROVEN");
    await work("src-api", "r-b", 4, { origin_repo: "acme/api", issue_ref: "acme/api#3" }, "Another piece of work", "VERIFIED");
    await work("src-api", "r-a3", 5, { origin_repo: "acme/api", issue_ref: "acme/api#4", change_id: "chg-one" }, "Third part of one change", "VERIFIED");
    await work("src-api", "r-c", 6, { origin_repo: "acme/api", issue_ref: "acme/api#5" }, "The last piece of work", "FAILED");
    for (const [n, v] of [[30, "NOT_PROVEN"], [50, "FAILED"], [70, "SPEC_CONFLICT"]] as const) await work("src-api", `e10-20261209T19331${n}Z-3a49`, n, { origin_repo: "acme/api", issue_ref: "acme/api#1", change_id: "chg-one" }, "First part of one change", v); // earlier attempts, folded into the first piece of work
    const w = await ask("/v1/workspace"); eq([w.folders, JSON.stringify(w).includes(box)], [{ [folderSource]: "plain-folder" }, false], "folder name, never its path");
  });

  await leg("needs: ?repo=owner/name keeps the cards stored as github.com/owner/name", async () => {
    const t = createApp({ dbPath: ":memory:", repoDir: plain, loopbackOnly: true, ghImpl: async () => ({ code: 1, stdout: "", stderr: "stub" }) });
    try {
    const call = async (path: string, body?: unknown) => (await t.app.request(`http://127.0.0.1${path}`, { method: body ? "POST" : "GET", headers: { host: "127.0.0.1", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }, peer)).json();
    const ev = (seq: number, type: string, d: Record<string, unknown>) => ({ v: 1, seq, ts: new Date().toISOString(), run: "w1", type, stage: null, data: d });
    await call("/v1/ingest", { source: "s1", run_id: "w1", events: [ev(0, "run.started", { provider: "claude", model: "haiku", task_source: "text", origin_repo: "github.com/acme/shop" }), ev(1, "watch.paused", { why: "it read a key" })] });
    const cards = async (q: string) => ((await call(`/v1/needs${q}`)) as { items: { id: string }[] }).items.filter((i) => i.id.startsWith("watch:")).length;
    eq([await cards(""), await cards("?repo=github.com%2Facme%2Fshop"), await cards("?repo=acme%2Fshop"), await cards("?repo=ACME%2FShop"), await cards("?repo=shop"), await cards("?repo=other%2Fshop")], [1, 1, 1, 1, 1, 0], "both forms of the repository's name");
    } finally { t.close(); }
  });
  await leg("frame D12b: the repository filter of the work index finds work in a folder with no git remote by the folder's name, only for a reader who may see it", async () => {
    const total = async (repo: string): Promise<number> => { const a = await ask(`/v1/work?state=all&repo=${repo}`); if (typeof a.total !== "number") throw new Error(`no list: ${JSON.stringify(a).slice(0, 200)}`); return a.total; };
    eq([await total("plain-folder"), await total("PLAIN-FOLDER"), await total("no-such-folder")], [1, 1, 0], "by the folder's name, any case");
    const { queryIndex, waitingRows } = await import(join(ROOT, "packages/control-plane/src/server/work_index.ts")), db = worked.db;
    const org = queryIndex(db, { repo: "plain-folder" }).rows[0]!.orgId;
    eq(queryIndex(db, { repo: "plain-folder", view: { orgs: [org], repos: ["acme/api"] } }).total, 0, "a reader limited to named repositories");
    eq(queryIndex(db, { repo: "plain-folder", view: { orgs: [`${org}-other`], repos: null } }).total, 0, "another organisation");
    eq(waitingRows(db, { repo: "plain-folder", view: { orgs: [org], repos: null } }).length, waitingRows(db, { view: { orgs: [org], repos: null } }).filter((x: { originRepo: string | null }) => !x.originRepo).length, "what waits there");
  });

  // Which rows of local_repos are repositories to list (repos.ts listedRepos), and what syncLocalRepos removes. Its own store and folders; LOKI_CONTROL_ALLOW_TMP is
  // passed as env only where the folders (under the temp folder) are meant to count.
  await leg("repositories: only a checkout of its own, or a folder whose runs name no origin, is listed; a sync drops only rows without runs", async () => {
    const { openDb } = await import(join(ROOT, "packages/control-plane/src/db/migrate.ts")), { localRepos } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
    const { repoNames, syncLocalRepos } = await import(join(ROOT, "packages/control-plane/src/server/repos.ts"));
    const { mkdirSync: mk, writeFileSync: wr, rmSync: rm } = await import("node:fs");
    const g = realpathSync(mkdtempSync(join((await import("node:os")).tmpdir(), "loki-listed-"))), env = { HOME: join(g, "home"), LOKI_CONTROL_ALLOW_TMP: "1" } as NodeJS.ProcessEnv;
    try {
      const real = join(g, "real"), idle = join(g, "idle"), gone = join(g, "gone-noorigin"), goneO = join(g, "gone-origin"), main = join(g, "main"), wt = join(g, "linked"), orphan = join(g, "orphan-wt");
      for (const d of [real, idle, main, env.HOME!]) mk(join(d, ".git"), { recursive: true });
      mk(join(real, "tests/fixture-repo"), { recursive: true }); // a fixture folder inside a checkout: no .git of its own
      mk(join(main, ".git/worktrees/linked"), { recursive: true }); mk(wt, { recursive: true }); wr(join(wt, ".git"), `gitdir: ${join(main, ".git/worktrees/linked")}\n`);
      mk(orphan, { recursive: true }); wr(join(orphan, ".git"), `gitdir: ${join(g, "no-main/.git/worktrees/orphan")}\n`); // main folder not here: its own
      const { db, sqlite: sq } = openDb(":memory:") as any, at = new Date().toISOString();
      const put = (id: string, dir: string, name: string): void => { db.insert(localRepos).values({ sourceId: id, realpath: dir, name, discoveredAt: at }).run(); };
      const run = (src: string, id: string, origin: string | null): void => { sq.query("insert into runs (source_id, run_id, origin_repo, partial_usd, measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered) values (?, ?, ?, 0, 0, 0, 0, 0, 0, 0)").run(src, id, origin); };
      put(sourceId(real), real, "real"); put("s-idle", idle, "idle"); put("s-fixture", join(real, "tests/fixture-repo"), "fixture-repo"); put("s-home", env.HOME!, "home"); put("s-linked", wt, "linked");
      put("s-main", main, "main"); put("s-orphan", orphan, "orphan-wt"); put("s-gone", join(g, "deleted"), "deleted"); put("s-gone-no", gone, "gone-noorigin"); put("s-gone-o", goneO, "gone-origin");
      run("s-gone-no", "r1", null); run("s-gone-o", "r2", "acme/gone-origin"); run("s-fixture", "r3", "acme/fixture-repo");
      eq(repoNames(db, env), ["gone-noorigin", "idle", "main", "orphan-wt", "real"], "checkouts of their own, a deleted folder whose runs name no origin; not the fixture folder, the home folder, a linked worktree, a deleted folder, nor a deleted folder with an origin (listed by it)");
      eq(repoNames(db, { ...env, LOKI_CONTROL_ALLOW_TMP: "" }), [], "under the temp folder nothing is listed without LOKI_CONTROL_ALLOW_TMP=1, even a folder whose runs name no origin");
      syncLocalRepos(db, real, env);
      eq((sq.query("select name n from local_repos order by 1").all() as { n: string }[]).map((x) => x.n), ["fixture-repo", "gone-noorigin", "gone-origin", "home", "idle", "linked", "main", "orphan-wt", "real"], "removed: the deleted folder without runs; kept: every folder that is here, so a run finds it, and every row that has a run");
      eq((sq.query("select count(*) n from runs").get() as { n: number }).n, 3, "no run removed");
      rm(idle, { recursive: true, force: true }); syncLocalRepos(db, real, env);
      eq((sq.query("select count(*) n from local_repos where source_id = 's-idle'").get() as { n: number }).n, 0, "a folder deleted since is dropped by the next sync");
      mk(join(idle, ".git"), { recursive: true }); put("s-idle", idle, "idle"); eq(repoNames(db, env).includes("idle"), true, "a folder that came back is listed again");
    } finally { rm(g, { recursive: true, force: true }); }
  });

  // ---- in a real browser engine ----
  const dist = process.env.LOKI_UI_DIST ?? "", shots = process.env.LOKI_UI_SHOTS ?? "";
  const newest = (dir: string, want: RegExp): string | null => { // <dir>/chromium*-<n>/<platform>/<binary>, the highest number first
    let found: [number, string][] = [];
    try { found = readdirSync(dir).flatMap((d) => { const m = /^chromium(?:_headless_shell)?-(\d+)$/.exec(d); return m ? readdirSync(join(dir, d)).flatMap((p) => { try { return readdirSync(join(dir, d, p)).filter((f) => want.test(f)).map((f): [number, string] => [Number(m[1]), join(dir, d, p, f)]); } catch { return []; } }) : []; }); } catch { /* no such cache */ }
    return found.sort((a, b) => b[0] - a[0])[0]?.[1] ?? null;
  };
  const home = userInfo().homedir; // the suite's HOME is a throwaway one; a browser is found in the person's own cache
  const browser = [process.env.LOKI_UI_BROWSER ?? "", ...[join(home, "Library/Caches/ms-playwright"), join(home, ".cache/ms-playwright"), process.env.PLAYWRIGHT_BROWSERS_PATH ?? ""].map((d) => (d ? newest(d, /^(chrome-)?headless[-_]shell$|^chrome$/) ?? "" : "")),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => p && existsSync(p)) ?? null;
  if (!existsSync(join(dist, "index.html")) || !browser) out.push(`SKIP the frame's browser legs (D1b, D2b, D2c, D3b, D3c, D8, D11, D13): ${browser ? "LOKI_UI_DIST names no build" : "no Chromium or Chrome found; set LOKI_UI_BROWSER"}`);
  else {
    const { chromium } = await import(join(ROOT, "packages/control-plane/node_modules/playwright-core/index.mjs"));
    const axe = readFileSync(join(ROOT, "packages/control-plane/node_modules/axe-core/axe.min.js"), "utf8");
    // Fixed answers: two repositories, three runs, one red check. Anything not named here is a 404, as an older server would answer.
    const ago = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();
    const runs = [row({ run_id: "r1", origin_repo: "acme/api", issue_ref: "acme/api#12", title: "Round invoice totals to two decimals", verdict: "VERIFIED", status: "completed", cost_usd: 1.25, started_at: ago(3) }),
      row({ run_id: "r2", origin_repo: "acme/web", issue_ref: "acme/web#7", title: "Keep the search text after a reload", verdict: "NOT_PROVEN", status: "completed", cost_usd: 2.5, started_at: ago(30) }),
      row({ run_id: "r3", origin_repo: "acme/web", issue_ref: "acme/web#9", title: "Show a message when the upload is too large", verdict: "VERIFIED", status: "completed", started_at: ago(50) })];
    const chg = (id: string, o: Record<string, unknown>) => ({ change_id: id, request_ref: "acme/api#12", repo: "acme/api", status: "completed", pr_url: null, pr_state: null, verdict: "VERIFIED", last_run: null, run_count: 1, tampered: false, cost_usd: 1.25, partial_usd: 0, measured_sessions: 1, total_sessions: 1, decision_count: 0, approval_count: 0, deploy: null, first_seen: ago(3), last_seen: ago(3), ...o });
    const pid = "1a2b3c4d5e6f7a8b", pchg = chg(`program-${pid}`, { request_ref: null, repo: "acme/api", last_seen: ago(1) });
    const changes = { changes: [chg("chg-1", {}), chg("chg-2", { request_ref: "acme/web#7", repo: "acme/web", verdict: "NOT_PROVEN", cost_usd: 2.5 }), pchg], total: 3, next_cursor: null };
    // One goal waits on an answer, one finished: GET /v1/programs (lane B's route) as the contract fixes it.
    const programs = { read_at: ago(0), skipped: [], programs: [goal({ repo: "acme/api" }), goal({ program_id: "9f8e7d6c5b4a3921", goal: "Move the settings page to the new layout.", state: "finished", waiting_for: null, questions: [], change_id: "program-9f8e7d6c5b4a3921" })].map(placed) }; // the real route always says which list a goal is on (programs.ts)
    const { need } = await import("./hub-pages.ts");
    const answers: Record<string, unknown> = {
      "/health": { version: "11.250.0", installed_version: "11.250.0", pid: 1 }, "/v1/workspace": { repos: ["api", "web", "some-folder"] }, "/v1/runs": { runs, total: 3, next_cursor: null },
      "/v1/changes": changes, [`/v1/changes/program-${pid}`]: { ...pchg, runs: [], runs_truncated: false, unsigned_decision_count: 0, unsigned_approval_count: 0, unsigned_deploy_count: 0, unsigned_link_count: 0, policy_decisions: [], approvals: [], deploys: [], links: [] },
      "/v1/programs": programs, "/v1/needs": { total: 2, next_cursor: null, can: { answer: true }, others: 0, items: [
        need("g", "question", "Add an invoice export.", "It needs a decision from you.", { run: null, repo: "acme/api", link: `#goal/${pid}`, goal: { program_id: pid, repo: "acme/api", run_id: "e10-g2", lines: [] }, question: { summary: "Which file type?", choices: ["CSV", "PDF"], decidable: true, details: "Which file type?" } }),
        need("w", "hold", "Keep the search text after a reload", "Loki could not prove it.", { repo: "acme/web", link: "#run/s/r2", run: { source_id: "s", run_id: "r2" } })] }, "/v1/stats": { since: null, runs_total: 3, runs_finished: 3, runs_running: 0, blocked_waiting: 0, verified_rate: 0.67, breakdown: { verified: 2, failed: 1, already_satisfied: 0, other: 0 }, verified_unchecked: 0, cost: { measured_usd: 3.75, measured_runs: 2, partial_usd: 0, partial_runs: 0, label: "partial" } },
      "/v1/stats/outcomes": { cost_per_verified_usd: { value: 1.25, n: 1, label: "x", spend_usd: 1.25, priced_runs: 1, unpriced_runs: 0, verified_runs: 1 } },
      "/v1/work": { work: [["r1", "acme/api#12", "Round invoice totals to two decimals", "VERIFIED (signature not checked)", "delivered"], ["r2", "acme/web#7", "Keep the search text after a reload", "NOT_PROVEN", "needs"]].map(([id, ref, title, label, bucket]) => ({ id: `issue:scope-${id}`, change_id: `chg-${id}`, issue_ref: ref, title, origin_repo: ref!.split("#")[0], label, reason: null, holds: null, bucket, attempts: 1, cost_usd_total: 1.25,
        latest: { source_id: "s", run_id: id, status: "completed", current_stage: null, started_at: ago(3), ended_at: ago(2), cost_usd: 1.25, elapsed_s: 600, pr_url: null }, runs: [] })) },
      "/v1/repos/issues": { repo: "acme/api", key: "github.com/acme/api", issues: [], prs_checked: true, truncated: false, can_start: true, cannot_start_why: null, checkouts: [] },
      "/v1/pr-state": { states: {}, checking: false }, "/v1/service": { pid: 15974, keeper_pid: 4242, supervised: true, version: "11.250.0", installed_version: "11.250.0", latest_version: null, started_at: ago(5), restarts: [], stopped: null, failed: null },
      "/v1/ship/journeys": journeysFixed(), "/v1/ship/delivery": deliveryFixed(),
      "/v1/providers": { providers: [{ id: "claude", installed: true, version: "2.1.0", auth_present: false, tiers: { planning: "planning-model", development: "development-model", fast: "fast-model" } }, { id: "opencode", installed: false, version: null, auth_present: false, tiers: {} }], catalog_updated: null },
      "/v1/repo/knowledge": { repo: "acme/api", instructions: [{ path: "CLAUDE.md", bytes: 900, truncated: false, text: "x" }], notes: [] },
    };
    const vp = await import(join(ROOT, "loki-ts/src/commands/verify_pr.ts"));
    const pull = (number: number, title: string, h: number, kind: string | null, conclusion: string, said: string, summary: string) => ({ number, title, url: `https://github.com/acme/web/pull/${number}`, author: "dev", head_sha: "a".repeat(40), updated_at: ago(h), check: kind ? { kind, conclusion, title: said, summary, url: "https://github.com/acme/web/runs/1", completed_at: ago(h) } : null });
    const checked = [pull(5, "Show the total with tax", 4, "VERIFIED", "success", "Verified: the linked issue's check fails on the base commit and passes here", "**VERIFIED**\n\n**What ran**\n\n- `npx vitest run tests/total.test.ts`"),
      pull(3, "Round invoice totals", 2, "FAILED", "failure", "Not proven: a test fails on this pull request", "**NOT PROVEN**\n\n**Why**\n\n- 1 test(s) fail on the pull request and not on the base commit\n\nThe first error the test runner printed (text from the pull request's own run):\n\n`expected 2.35 to be 2.4`\n\n**What ran**\n\n- `npm test --silent`"),
      pull(4, "Add a search filter", 6, "NOT_PROVEN", "neutral", "Not proven: the tests that ran do not show that the change works", "**NOT PROVEN**\n\n**Why**\n\n- the pull request's tests also pass on the base commit\n\n**How to make it provable**\n\nAdd this line to issue #2:\n\n```\nCheck: `npx vitest run tests/search.test.ts`\n```"),
      pull(6, "Update the readme", 9, null, "", "", "")];
    // GET /v1/work of the stand-in: its two pieces of work with what the server's own listWork answers for the goals, narrowed by list, label and search as that route does.
    const { listWork } = await import(join(ROOT, "packages/control-plane/src/server/routes/work.ts")), noRuns = (await import(join(ROOT, "packages/control-plane/src/db/migrate.ts"))).openDb(":memory:").db;
    const workAs = (u: URL, goals = programs.programs): unknown => {
      const q = Object.fromEntries(u.searchParams), g = listWork(noRuns, { ...q, goals: goals.map(placed) } as never) as any, all = (answers["/v1/work"] as { work: Record<string, any>[] }).work;
      const work = all.filter((i) => (!q.bucket || q.bucket === "all" || i.bucket === q.bucket) && (!q.label || (q.label === "work" && i.label === "NOT_PROVEN")) && (!q.q || `${i.title} ${i.issue_ref}`.toLowerCase().includes(q.q)));
      for (const i of all) { g.counts[i.bucket]++; g.counts.all++; }
      const listed = q.state && q.state !== "all" ? [] : work; // Home's two short lists: nothing runs and nothing was merged
      // the real route always says what this viewer may do, and New work is drawn only on that word
      return { ...g, caps: { act: true, queue: false, repo_local: false, start: true, start_who: null }, states: { queued: 0, running: 0, waiting: 1, ready: 1, merged: 0, closed: 0, all: 2 }, work: listed, total: listed.length, runs: work.length, results: { ...g.results, pieces: 2, ended: 2, verified: 0, unchecked: 1, spend_usd: 2.5, unpriced: 0 }, facets: q.state ? { repos: ["acme/api", "acme/web"].map((value) => ({ value, n: 1 })), people: [] } : { actors: one(), models: one("a-model"), runners: one(), repos: one("acme/api", "acme/web") } }; // asked by state it is the work index, whose facets are plain lists
    };
    const one = (...v: string[]) => ({ values: v.map((value) => ({ value, n: 1 })), more: false });
    const json = (x: unknown, status = 200): Response => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
    // Montrics from fixed data: six numbers, each with exactly as many rows as it counts. `montricsPlant` drops one delivered row so a number and its list differ.
    const MON: [string, string, number, string, string][] = [["delivered", "Delivered", 11, "11", "work"], ["kept", "Kept: reviewed or checked, and still standing", 2, "Not enough yet: 2 of 3 settled (10 are needed)", "work"], ["waiting", "Waiting now", 4, "4", "work"],
      ["not_delivered", "Not delivered", 7, "7", "work"], ["time_to_delivered", "Time to delivered", 11, "2h 10m", "work"], ["spent", "Spent", 3, "Not measured", "session"]];
    let montricsPlant = false;
    const monRows = (id: string): Record<string, unknown>[] => {
      const spec = MON.find((m) => m[0] === id), n = spec ? spec[2] - (montricsPlant && id === "delivered" ? 1 : 0) : 0;
      return Array.from({ length: n }, (_, i) => ({ kind: spec?.[4] ?? "work", id: `${id}-${i}`, piece_id: `p${i}`, title: `Piece ${i + 1}`, org: null, repo: "acme/api", result: id === "spent" ? "Ended" : "Delivered", tries: 1, n: 1, usd: id === "spent" ? null : 1.5, priced: id !== "spent", at: ago(i + 1), source_id: "src-api", run_id: `r${i}`, trace_id: null, pr_url: null, ms: null }));
    };
    const fig = (m: (typeof MON)[number]) => ({ id: m[0], name: m[1], value: m[0] === "spent" ? null : m[2], n: m[2], of: m[0] === "kept" ? 3 : null, text: m[3], note: "", change: null, rows: `/v1/montrics/rows?measure=${m[0]}`, unmeasured: m[0] === "spent" ? "Not measured: no price was recorded for these sessions." : null });
    const montricsAs = (u: URL): Response | null => {
      if (u.pathname === "/v1/montrics/rows") { const id = u.searchParams.get("measure") ?? "", rows = monRows(id), spec = MON.find((m) => m[0] === id); return json({ measure: id, name: spec?.[1] ?? id, say: "What this number counts.", total: rows.length, rows, next_cursor: null }); }
      if (/^\/v1\/runs\/[^/]+\/[^/]+\/trace$/.test(u.pathname)) {
        const sp = (id: string, kind: string, name: string, a: number, b: number, ok = true) => ({ id, parent: null, kind, name, start: ago(a), end: ago(b), ok, usd: null, model: null, agent: null, session: kind === "session" ? "s1" : null });
        return json({ trace_id: "0123456789abcdef0123456789abcdef", link: null, goal_id: "goal-1", work_id: "work-1", spans: [sp("a", "session", "Agent: build", 3, 2), sp("b", "model_call", "Model call", 2.9, 2.5), sp("c", "check", "Check: tests", 2.4, 2.2, false), sp("d", "act", "Outside: pull request", 2.1, 2)], missing: ["No model calls were recorded for this run."] });
      }
      if (u.pathname === "/v1/montrics/split") { const of = (i: number) => fig(MON[i]!); return json({ by: u.searchParams.get("by"), rows: ["acme/api", "acme/web"].map((key) => ({ key, delivered: of(0), not_delivered: of(3), waiting: of(2), spent: of(5), kept: of(1), per_delivered: "Not measured", time: "2h 10m" })), note: "" }); }
      if (u.pathname === "/v1/montrics/check") return json({ checked_at: ago(0.05), compared: 12, not_compared: 0, differences: [], say: "Everything agrees" });
      if (u.pathname === "/v1/montrics") {
        const six = MON.map(fig), week = (i: number) => ({ from: ago(24 * 7 * (13 - i)), to: ago(24 * 7 * (12 - i)), delivered: i % 4, not_delivered: i % 3, settled: i % 4, kept: i % 2, spent_usd: 0, so_far: i === 12 });
        return json({ period: { from: ago(720), to: ago(0) }, before: { from: ago(1440), to: ago(720) }, days: 30, scope: {}, tz: "UTC", read_at: { runs: ago(0), prs: ago(0) }, late: [], say: "11 pieces of work were delivered; 7 were not.", six, cost_per_delivered: "Not measured", cost_per_kept: "Not enough yet",
          activity: { sessions: fig(["sessions", "Sessions", 23, "23", "session"]), pieces: 18, running: fig(["running", "Running now", 1, "1", "session"]), lost: fig(["lost", "Lost", 0, "0", "session"]), repositories: 2, people: 3 }, weeks: Array.from({ length: 13 }, (_, i) => week(i)),
          causes: [{ cause: "A check failed", whose: "the change", n: 4, rows: "/v1/montrics/rows?measure=not_delivered&cause=check" }, { cause: "Not known", whose: "not known", n: 3, rows: "/v1/montrics/rows?measure=not_delivered&cause=unknown" }], waits: [{ on: "review", n: 4, oldest: ago(30), rows: "/v1/montrics/rows?measure=waiting&wait=review" }],
          deploys: { made: fig(["deploys", "Deploys", 0, "0", "deploy"]), taken_back: fig(["rollbacks", "Taken back", 0, "0", "deploy"]), held: fig(["deploys_held", "Held", 0, "0", "deploy"]) }, time_buckets: [{ label: "under 1 day", n: 8 }, { label: "1 to 3 days", n: 3 }], removed: null,
          check: { checked_at: ago(0.05), differences: 0, say: "Everything agrees" }, filters: { orgs: [], teams: [], repos: ["acme/api", "acme/web"], models: [] }, people_names: false, definitions: MON.map((m) => ({ id: m[0], name: m[1], say: "What this number counts.", rule: "", unmeasured: "" })) });
      }
      return null;
    };
    let learnReads = 0, learnRefuse = false; const learnPosts: string[] = [];
    const fixed = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (q) => {
      const u = new URL(q.url);
      const mon = montricsAs(u); if (mon) return mon;
      if (u.pathname === "/v1/learning") { learnReads++; return json(learnAnswer()); }
      if (u.pathname.startsWith("/v1/learning/") && q.method === "POST") { learnPosts.push(u.pathname); return u.pathname === "/v1/learning/alone/allow" && learnRefuse ? json({ error: "docs has 3 of the 10 settled changes that are needed.", code: "refused" }, 409) : json({ ok: true, say: `Done: ${u.pathname.split("/").pop()}.` }); }
      if (u.pathname === "/v1/verify-pr/checks") return json({ repo: u.searchParams.get("repo"), read_at: ago(0), truncated: false, prs: u.searchParams.get("repo") === "acme/web" ? checked : [] });
      if (u.pathname === "/v1/verify-pr/setup") return json({ repo: u.searchParams.get("repo"), default_branch: "main", installed: u.searchParams.get("repo") === "acme/web" ? { version: "11.249.0", no_action: false, runs_on: null, require_verified: false } : null, version: "11.250.0", file: vp.initWorkflow("11.250.0"), file_no_action: vp.initWorkflow("11.250.0", { runsOn: "ubuntu-latest" }), link: vp.newFileLink("github.com", "acme/api", "main", vp.initWorkflow("11.250.0")), fit: null });
      if (u.pathname === "/v1/stream") return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(": open\n\n")) }), { headers: { "content-type": "text/event-stream" } });
      if (u.pathname === "/v1/work") return json(workAs(u));
      return u.pathname in answers ? json(answers[u.pathname]) : newer.hubAsset(dist, u.pathname);
    } });
    // A separate, empty folder. Opening a real GitHub checkout here would create a machine record for it in the other Hub's repository list.
    const fresh = join(box, "fresh-checkout"); mkdirSync(fresh);
    const empty = createApp({ dbPath: ":memory:", uiDir: dist, repoDir: fresh, loopbackOnly: true, ghImpl: async () => ({ code: 1, stdout: "", stderr: "stub" }) });
    const real = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: empty.app.fetch });
    const busy = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: worked.app.fetch });
    // The same fixed answers, except that the goals read never answers: the rest of the Hub must draw without it.
    const slow = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (q) => { const u = new URL(q.url); return u.pathname === "/v1/programs" ? new Promise<Response>(() => {}) : u.pathname === "/v1/work" ? json(workAs(u, [])) : fixed.fetch(q); } });
    // Layout faults on the page as drawn, with every fold open: text over text, text outside its chip, card or button, text cut with no way to read it, sideways scroll.
    // The owner saw it first on real data (a chip squeezed into a 22 px icon column over the text beside it), so the pages below hold real-length words.
    const look = (): { kind: string; sig: string; text: string }[] => {
      const out: { kind: string; sig: string; text: string }[] = [];
      const sig = (el: Element | null): string => { const p: string[] = []; for (let x = el, i = 0; x && x !== document.body && i < 4; x = x.parentElement, i++) p.unshift(x.tagName.toLowerCase() + (typeof x.className === "string" && x.className ? "." + x.className.trim().split(/\s+/).slice(0, 2).join(".") : "")); return p.join(">"); };
      const layer = (el: Element): Element | null => { for (let x: Element | null = el; x; x = x.parentElement) { const p = getComputedStyle(x).position; if (p === "fixed" || p === "sticky") return x; } return null; };
      const T: { r: DOMRect; el: Element; t: string; l: Element | null }[] = [], w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const t = (n.textContent ?? "").trim(), el = n.parentElement!; if (!t || !el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) || el.closest("svg,script,style,option,.sr,.lk-sr,.skip")) continue;
        let clip: DOMRect | null = null; for (let x: Element | null = el; x && x !== document.documentElement; x = x.parentElement) { const c = getComputedStyle(x); if (c.overflowX !== "visible" || c.overflowY !== "visible") { const q = x.getBoundingClientRect(); clip = clip ? new DOMRect(Math.max(clip.x, q.x), Math.max(clip.y, q.y), Math.max(0, Math.min(clip.right, q.right) - Math.max(clip.x, q.x)), Math.max(0, Math.min(clip.bottom, q.bottom) - Math.max(clip.y, q.y))) : q; } }
        const rg = document.createRange(); rg.selectNodeContents(n);
        for (const r0 of rg.getClientRects()) { const x = clip ? Math.max(r0.x, clip.x) : r0.x, y = clip ? Math.max(r0.y, clip.y) : r0.y, r = clip ? Math.min(r0.right, clip.right) : r0.right, bt = clip ? Math.min(r0.bottom, clip.bottom) : r0.bottom; if (r - x > 1 && bt - y > 3) T.push({ r: new DOMRect(x, y, r - x, bt - y), el, t, l: layer(el) }); }
        // text that leaves the nearest box with a background of its own
        const box = el.closest(".lk-btn,.lk-tag,.lk-mark,.lk-count,.lk-note,.lk-code,button"); const scroller = (x: Element | null): boolean => { for (; x && x !== box; x = x.parentElement) if (getComputedStyle(x).overflowX !== "visible") return true; return false; }; if (box && !scroller(el)) { const q = box.getBoundingClientRect(), o = getComputedStyle(box); for (const r of rg.getClientRects()) if (r.width > 1 && o.overflowX === "visible" && (r.right > q.right + 1.5 || r.x < q.x - 1.5)) { out.push({ kind: "leaves its box", sig: sig(el), text: t.slice(0, 60) }); break; } }
      }
      T.sort((p, q) => p.r.y - q.r.y);
      for (let i = 0; i < T.length; i++) for (let k = i + 1; k < T.length && T[k]!.r.y < T[i]!.r.bottom; k++) { const p = T[i]!, q = T[k]!; if (p.el === q.el || p.l !== q.l) continue; const ox = Math.min(p.r.right, q.r.right) - Math.max(p.r.x, q.r.x), oy = Math.min(p.r.bottom, q.r.bottom) - Math.max(p.r.y, q.r.y); if (ox > 2 && oy > 5) out.push({ kind: "overlap", sig: `${sig(p.el)} / ${sig(q.el)}`, text: `${p.t.slice(0, 30)} / ${q.t.slice(0, 30)}` }); }
      for (const el of document.querySelectorAll<HTMLElement>("body *")) { if (!el.checkVisibility?.() || el.closest("svg,.sr,.lk-sr,.skip") || !el.textContent?.trim()) continue; const c = getComputedStyle(el); const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim());
        if (own && el.scrollWidth > el.clientWidth + 1 && c.overflowX === "hidden" && el.clientWidth > 0) out.push({ kind: c.textOverflow === "ellipsis" ? (el.title || el.closest("[title]") || el.closest("a,button") ? "" : "cut, no way to read it") : "cut without dots", sig: sig(el), text: el.textContent.trim().slice(0, 70) }); }
      if (document.documentElement.scrollWidth > innerWidth + 1) out.push({ kind: "page scrolls sideways", sig: "html", text: String(document.documentElement.scrollWidth - innerWidth) });
      for (const el of document.querySelectorAll<HTMLElement>(".lk-page,.lk-view,.lk-body,.lk-pbody,.lk-split,.lk-scroll")) if (el.checkVisibility?.() && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== "visible") out.push({ kind: "section scrolls sideways", sig: sig(el), text: String(el.scrollWidth - el.clientWidth) });
      return out.filter((x) => x.kind);
    };
    const b = await chromium.launch({ executablePath: browser });
    const newer = await import("./hub-pages.ts"), standIn = newer.serveHub(dist, row, montricsAs); // the pages of 13.0 and every text field
    // the one badge of the menu: its number, without the words a screen reader gets
    const badge = (p: { evaluate: (f: () => unknown) => Promise<unknown> }): Promise<number> => p.evaluate(() => parseInt(document.querySelector('.nav a[href="#home"] .n')?.textContent ?? "0", 10)) as Promise<number>;
    const F = `http://127.0.0.1:${fixed.port}/`, E = `http://127.0.0.1:${real.port}/`, W = `http://127.0.0.1:${busy.port}/`, S = `http://127.0.0.1:${slow.port}/`;
    const open = async (url: string, width: number, colorScheme: "light" | "dark", ready: string) => {
      const p = await b.newPage({ viewport: { width, height: width < 620 ? 812 : 900 }, colorScheme, reducedMotion: "reduce" });
      p.setDefaultTimeout(10_000); await p.goto(url); await p.waitForSelector(ready); return p;
    };
    const snap = async (p: { screenshot: (o: unknown) => Promise<unknown> }, name: string): Promise<void> => { if (shots) { mkdirSync(shots, { recursive: true }); await p.screenshot({ path: join(shots, `${name}.png`) }); } };
    try {
      for (const indexed of [false, true]) await leg(`unconfirmed start is shared across composers and tabs (${indexed ? "IndexedDB" : "Web Locks"})`, async () => {
        const context = await b.newContext({ viewport: { width: 1280, height: 900 } });
        if (indexed) await context.addInitScript(() => { Object.defineProperty(navigator, "locks", { value: undefined }); });
        let requestId = "", writes = 0, accepted = false;
        try {
          await context.route("**/v1/start", async route => {
            if (route.request().method() !== "POST") return route.fallback();
            writes++; requestId = route.request().postDataJSON().request_id;
            await route.fulfill({ status: 503, json: { error: "Response lost" } });
          });
          await context.route("**/v1/start-receipts/*", async route => {
            const matches = new URL(route.request().url()).pathname.endsWith("/" + requestId);
            await route.fulfill({ json: accepted && matches ? { state: "accepted", mode: "local", source_id: "s", run_id: "rounds" } : { state: "unconfirmed" } });
          });
          const first = await context.newPage(), other = await context.newPage();
          const composer = async (p: typeof first) => {
            await p.goto(standIn.url + "#home");
            await p.getByRole("button", { name: "New work", exact: true }).click();
            return p.locator("dialog[open]");
          };
          const a = await composer(first), b = await composer(other);
          await a.locator("textarea").fill("Restore the original order.");
          await a.locator('button[type="submit"]', { hasText: /^Start$/ }) /* the dialog's Start tab has the same word */.click();
          const check = b.getByRole("button", { name: "Check request status", exact: true });
          await check.waitFor();
          await check.click();
          await b.getByText("The Hub has not confirmed the outcome.", { exact: false }).waitFor();
          eq(writes, 1, "uncertain status did not start a second request");
          ok(await b.getByRole("button", { name: "I checked. Review a new request" }).count() === 0, "no client-only bypass clears the shared fence");
          accepted = true;
          await check.click();
          await b.getByText("The Hub confirmed acceptance of the earlier request.", { exact: false }).waitFor();
          await a.getByRole("button", { name: "Check request status", exact: true }).waitFor({ state: "hidden" });
          eq(writes, 1, "reopen cleared both composers without resubmitting");
        } finally { await context.close(); }
      });
      await leg("an unconfirmed issue start is claimed in one tab and reopened from shared storage by exact receipt", async () => {
        const context = await b.newContext({ viewport: { width: 1280, height: 900 } });
        const page = await context.newPage(), other = await context.newPage();
        const repo = "acme/api";
        let request = "", writes = 0, reads = 0, known = false, denied = false;
        try {
          await context.route(/\/v1\/repos\/issues\?/, route => route.fulfill({ json: { repo, key: `github.com/${repo}`, prs_checked: true, can_start: true,
            issues: [{ number: 11, title: "Replay-safe issue", url: "https://github.com/acme/api/issues/11", labels: [], updated_at: null, covered_by_pr: false, live: false, leased_by: null, last_run: null }] } }));
          await context.route("**/v1/repos/start-issues", async route => {
            writes++;
            request = route.request().postDataJSON().request_id;
            return route.abort();
          });
          await context.route(/\/v1\/start-receipts\//, route => {
            reads++;
            const u = new URL(route.request().url());
            eq([u.pathname, u.searchParams.get("issues")], [`/v1/start-receipts/${request}`, repo], "the original receipt and exact repository");
            eq(route.request().method(), "GET", "issue recovery is read only");
            if (denied) return route.fulfill({ status: 404, json: { code: "start_receipt_missing" } });
            return route.fulfill({ json: known ? { state: "accepted", mode: "local",
              issue_batch: { issues: [{ number: 11, status: "started", reason: null, code: null }] },
              issue_runs: [{ number: 11, state: "exact", source_id: "original-source", run_id: "original-run" }] } : { state: "unconfirmed" } });
          });
          const url = standIn.url + "#repo/acme%2Fapi/issues";
          const start = (p: any) => p.getByRole("button", { name: "Start 1 issue", exact: true });
          await Promise.all([page, other].map(async p => {
            await p.goto(url);
            await p.locator('[data-testid="issues"] tr[data-row="11"] input[type="checkbox"]').check();
            await p.waitForFunction(() => [...document.querySelectorAll("button")].some(button => button.textContent?.trim() === "Start 1 issue" && !button.disabled));
          }));
          await Promise.all([page, other].map(p => start(p).evaluate((button: HTMLButtonElement) => button.click())));
          await page.getByRole("button", { name: "Check original issue start" }).waitFor();
          ok(/^[a-f0-9-]{36}$/.test(request), "the original start names its request before send");
          await page.close();
          const reopened = await context.newPage();
          await reopened.goto(url);
          const read = reopened.getByRole("button", { name: "Check original issue start" });
          await read.waitFor();
          eq([writes, reads], [1, 0], "a reopened tab reads browser storage only and simultaneous starts dispatch once");
          await read.click();
          await reopened.getByText("The Hub has no conclusive result", { exact: false }).waitFor();
          eq(writes, 1, "unknown readback never starts another batch");
          known = true;
          await read.click();
          const run = reopened.getByRole("link", { name: "Open the run for issue 11" });
          await run.waitFor();
          eq(await run.getAttribute("href"), "#run/original-source/original-run", "late retained evidence opens only the original run");
          await read.waitFor({ state: "detached" });
          await other.bringToFront();
          await other.getByRole("button", { name: "Check original issue start" }).waitFor({ state: "detached" });
          await other.getByRole("link", { name: "Open the run for issue 11" }).waitFor();
          ok(writes === 1 && reads >= 3, "the second tab reopens the exact accepted receipt without dispatch");
          denied = true;
          await reopened.reload();
          await reopened.getByText("The last accepted issue batch could not be reopened", { exact: false }).waitFor();
          eq([writes, await run.count()], [1, 0], "denied read after reload reveals no stale run or second start");
        } finally { await context.close(); }
      });
      await leg("a reopened repository import keeps the earlier Add anyway choice when another is made, and when a finished one is reviewed again", async () => {
        const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
        const id = "km-333333333333", place = "https://github.com/fixture-org", at = "2026-12-10T12:00:00.000Z", sent: unknown[] = [];
        let done = false;
        const row = (name: string, state: string, why: string | null) => ({ name, address: null, state, folder: null, archived: false, fork: true, empty: false, size_kb: 10, why });
        try {
          await page.route("**/v1/knowledge/connect**", async route => {
            if (route.request().method() === "POST") { sent.push(route.request().postDataJSON()?.add_anyway); return route.fulfill({ status: 400, json: {} }); }
            if (new URL(route.request().url()).pathname.endsWith("/connect")) return route.fulfill({ json: { open: [{ id, place, listed: 2, counts: {}, done_at: null, running: false }], new: [], looked_at: at } });
            return route.fulfill({ json: { schema: 1, id, place, kind: "owner", org: "fixture-org", by: "owner", at, listed: 2,
              rows: [row("fixture-org/a", done ? "failed" : "to_add", null), row("fixture-org/b", "skipped", "a fork"), ...(done ? [row("fixture-org/c", "failed", "connected, but not read: no reason given")] : [])], need_kb: 20, free_kb: 100, said: null, done_at: done ? at : null, running: false } });
          });
          const imports = page.getByRole("dialog", { name: "Add many repositories" });
          const open = async () => {
            await page.goto(standIn.url + "#repos");
            await page.reload();
            await page.getByRole("button", { name: "Add a repository", exact: true }).click();
            await page.getByRole("button", { name: "Add many at once", exact: true }).click();
            await imports.getByLabel("Select an import to review").selectOption(id);
            await imports.getByRole("button", { name: "Open selected import", exact: true }).click();
          };
          const next = () => page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/v1/knowledge/connect"));
          await open();
          const posted = next();
          await imports.getByRole("button", { name: "Add fixture-org/b anyway", exact: true }).click();
          await posted;
          eq(sent, [["fixture-org/a", "fixture-org/b"]], "both choices are sent with the new listing");
          done = true;
          await open();
          const again = next();
          await imports.getByRole("button", { name: "Review repositories", exact: true }).click();
          await again;
          eq(sent[1], ["fixture-org/a"], "a finished list is listed again with the choice it holds, and not with a row that was already connected");
        } finally { await page.close(); }
      });
      await leg("pending repository import reopens its original ID even after falling out of the pending list", async () => {
        const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
        const first = "km-111111111111", second = "km-222222222222", reads: string[] = [];
        let finished = false, writes = 0;
        const place = "https://github.com/fixture-org";
        const pending = [first, second].map((id) => ({ id, place, listed: 1, counts: {}, done_at: null, running: false }));
        const at = "2026-12-10T12:00:00.000Z";
        try {
          await page.route("**/v1/knowledge/connect**", async route => {
            const p = new URL(route.request().url()).pathname;
            if (route.request().method() === "POST") { writes++; return route.fulfill({ status: 400, json: {} }); }
            if (p.endsWith("/connect")) return route.fulfill({ json: { open: finished ? pending.slice(1) : pending, new: [], looked_at: at } });
            const id = p.split("/").pop()!;
            reads.push(id);
            return route.fulfill({ json: { schema: 1, id, place, kind: "owner", org: "fixture-org", by: "owner",
              at, listed: 1, rows: [{ name: id === first ? "fixture-org/repo" : "fixture-org/second", address: null, state: finished && id === first ? "added" : "to_add",
                folder: null, archived: false, fork: false, empty: false, size_kb: 10, why: null }],
              need_kb: 20, free_kb: 100, said: null, done_at: finished && id === first ? at : null, running: false } });
          });
          await page.goto(standIn.url + "#repos");
          const panel = async () => {
            await page.getByRole("button", { name: "Add a repository", exact: true }).click();
            await page.getByRole("button", { name: "Add many at once", exact: true }).click();
            return page.getByRole("dialog", { name: "Add many repositories" });
          };
          const imports = await panel();
          const selected = imports.getByLabel("Select an import to review");
          await selected.selectOption(first);
          await imports.getByRole("button", { name: "Open selected import", exact: true }).click();
          await imports.getByText("fixture-org/repo", { exact: true }).waitFor();
          await page.waitForFunction((id: string) => Object.keys(sessionStorage).some(key =>
            key.startsWith("loki.repository-imports.") && sessionStorage.getItem(key)?.includes(id)), first);
          finished = true;
          await page.reload();
          const reopened = await panel();
          await reopened.getByText(`Previously selected import (${first})`, { exact: true }).waitFor({ state: "attached" });
          eq(await reopened.getByLabel("Select an import to review").inputValue(), first, "reload preserves the original import selection");
          await reopened.getByRole("button", { name: "Open selected import", exact: true }).click();
          await reopened.getByRole("link", { name: "Open fixture-org/repo" }).waitFor();
          ok(reads.length >= 2 && reads.every(id => id === first), "readback never switches to the other pending entry");
          const selector = reopened.getByLabel("Select an import to review");
          await selector.selectOption("");
          await reopened.getByRole("link", { name: "Open fixture-org/repo" }).waitFor({ state: "detached" });
          await selector.selectOption(second);
          await reopened.getByRole("button", { name: "Open selected import", exact: true }).click();
          await reopened.getByText("fixture-org/second", { exact: true }).waitFor();
          eq(reads.at(-1), second, "the new view opens only the deliberately selected entry");
          eq(writes, 0, "opening and refreshing an import does not start it");
        } finally { await page.close(); }
      });
      await leg("knowledge: the repository, including a phone reload, only asks for its own facts and separates ambiguous trace evidence", async () => {
        const p = await b.newPage({ viewport: { width: 1280, height: 900 }, hasTouch: true, reducedMotion: "reduce" });
        p.setDefaultTimeout(10_000);
        const reads: string[] = [];
        const sources = ["other/api", "acme/api"].map((name) => ({ name, id: name, kind: "code", synced_at: null, commit: "abc", items: { current: 1, stale: 0, retired: 0 }, behind: false, note: null }));
        const risk = { from: "acme/cart", to: "acme/api", kind: "unresolved", name: "Ambiguous trace service name", path: "checkout.json", line: 4 };
        try {
          await p.route("**/v1/knowledge", (r: any) => r.fulfill({ json: { sources, edges: [], unresolved: [risk] } }));
          await p.route("**/v1/knowledge/facts*", (r: any) => {
            const source = new URL(r.request().url()).searchParams.get("source") ?? "all";
            reads.push(source);
            const title = source === "acme/api" ? "Reservations expire after 15 minutes" : "Price discounts include VAT";
            return r.fulfill({ json: { facts: [{ id: "a", state: "current", kind: "decision", source, title, text: title, date: "2026-01-01", commit: null, url: null, path: null }], total: 1, measured: null, next_cursor: null } });
          });
          for (const width of [1280, 375]) {
            if (width === 1280) await p.goto(`${F}#repo/acme%2Fapi/knowledge`);
            else { await p.setViewportSize({ width, height: 812 }); await p.reload(); }
            await p.getByText("Reservations expire after 15 minutes", { exact: true }).first().waitFor();
            await p.getByRole("button", { name: /Service dependencies/ }).first().click();
            await p.getByText(/checkout\.json:4/).first().waitFor();
            await p.getByText("Needs review", { exact: true }).first().evaluate((e: HTMLElement) => e.scrollIntoView({ block: "center" }));
            ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `service map fits ${width}`);
            await snap(p, `service-map-${width}`);
          }
          // No warning between adjacent controls. A larger touch target for the second used to cover the center of the first.
          await p.route("**/v1/knowledge", (r: any) => r.fulfill({ json: { sources, edges: [], unresolved: [] } }));
          await p.reload();
          await p.getByText("Reservations expire after 15 minutes", { exact: true }).first().waitFor();
          const dependencies = p.getByRole("button", { name: /Service dependencies/ }).first();
          const sourcesButton = p.getByRole("button", { name: /Where it comes from/ }).first();
          await dependencies.tap();
          eq(await dependencies.getAttribute("aria-expanded"), "true", "touch opens the dependency map");
          eq(await sourcesButton.getAttribute("aria-expanded"), "false", "the source list stays closed");
          await dependencies.tap();
          await sourcesButton.tap();
          eq(await sourcesButton.getAttribute("aria-expanded"), "true", "the source list opens separately");
          eq(reads, ["acme/api", "acme/api", "acme/api"], "never asks for every source or a different owner");
        } finally { await p.close(); }
      });
      await leg("journeys: the phone sends the displayed review, drops stale controls and takes the next review only after a successful read", async () => {
        const page = await open(`${F}#repo/acme%2Fapi/checks`, 375, "light", "[data-testid=journey]");
        const section = page.locator("[data-testid=journeys]"), sent: unknown[] = [];
        const press = (name: string) => section.getByRole("button", { name, exact: true }).click();
        const next = journeysFixed() as any;
        const body = "x".repeat(4096);
        next.journeys[0].review = "c".repeat(64);
        const coverage = next.journeys[0].coverage;
        coverage.cases[0].body = body;
        coverage.range = { kind: "threshold", min: 10, max: 12 };
        coverage.cases.push({ ...coverage.cases[1], value: 12 });
        let unavailable = true;
        try {
          await page.route(/\/v1\/ship\/journeys[?/]/, (r: any) => {
            const req = r.request();
            if (req.method() === "GET") return r.fulfill(unavailable ? { status: 503, json: { error: "Read failed." } } : { json: next });
            sent.push([new URL(req.url()).pathname, req.postDataJSON()]);
            return r.fulfill({ json: { ok: true, say: "Done." } });
          });
          await press("Confirm");
          await section.getByRole("button", { name: "Try again" }).waitFor();
          eq(await section.locator("[data-testid=journey]").count(), 0, "a failed refresh hides the old review");
          unavailable = false;
          await press("Try again");
          const table = section.getByRole("table", { name: "Expected responses" });
          await table.waitFor();
          eq(await table.locator("tbody tr").count(), 3, "review includes the generated input");
          eq(await table.locator("tbody code").first().textContent(), body, "the complete response");
          ok0(await table.evaluate((t: HTMLTableElement) => t.rows[0]!.cells[2]!.clientWidth >= t.clientWidth / 2), "responses get at least half the phone table");
          eq(await table.locator("tbody tr").last().allTextContents(), ["12422Too many invoices"], "review shows the last value and its exact expected refusal");
          eq(await section.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth), true, "the review fits a phone");
          await press("Remove");
          await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
          await section.getByText("Done.", { exact: false }).first().waitFor();
          eq(sent, ["confirm", "remove"].map((verb, i) => ["/v1/ship/journeys/" + verb, { repo: "acme/api", id: "export", review: (i ? "c" : "b").repeat(64) }]), "the exact review for each action");
        } finally { await page.close(); }
      });
      await leg("delivery review: show the affected pull request, keep stop available, suppress stale approval and recover on refresh", async () => {
        const p = await b.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
        const view = deliveryFixed(["off"]) as any, errors: string[] = [];
        const pr = view.changes[0].pr_url;
        Object.assign(view.state, { on: true, targets: ["web"] });
        Object.assign(view.changes[0], { head: "1".repeat(40), armed_head: "2".repeat(40) });
        view.say = "Delivery is on.";
        view.hold = { kind: "cancellation", change: "7", say: "The code host has not confirmed cancellation. Check the pull request for a merge or an active auto-merge request." };
        view.batches = [{ target: "web", commit: "3".repeat(40), changes: ["8"], say: "Stale approval" }];
        p.setDefaultTimeout(5000);
        p.on("pageerror", (e: Error) => errors.push(e.message));
        try {
          await p.route("**/*", (r: any) => {
            const u = new URL(r.request().url());
            if (u.origin !== new URL(F).origin || !["GET", "HEAD"].includes(r.request().method())) { errors.push(u.pathname); return r.abort(); }
            if (u.pathname === "/v1/ship/delivery" && u.searchParams.get("repo") === "acme/api") return r.fulfill({ json: view });
            return r.continue();
          });
          await p.goto(F + "#repo/acme%2Fapi/delivery");
          const review = p.getByRole("region", { name: "Delivery review" });
          await review.getByText("Confirm merge cancellation").waitFor();
          eq(await review.getByRole("link", { name: "#7" }).getAttribute("href"), pr, "correct pull request");
          const info = await review.innerText();
          ok0(info.includes("1111111") && info.includes("2222222") && info.includes(view.hold.say), info);
          ok0(await p.getByRole("switch", { name: "Deliver the changes of this repository" }).isEnabled(), "delivery can be stopped");
          eq(await p.getByText("Stale approval").count(), 0, "a hold hides stale batches");
          await p.evaluate(axe);
          for (const [width, colorScheme] of [[320, "light"], [768, "dark"], [1024, "light"], [1440, "dark"]] as const) {
            await p.emulateMedia({ colorScheme });
            await p.setViewportSize({ width, height: 900 });
            await review.evaluate((el: HTMLElement) => el.scrollIntoView({ block: "center", behavior: "instant" }));
            eq(await review.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1), true, "review width " + width);
            eq(await p.evaluate(async () => (await (globalThis as any).axe.run('[aria-label="Delivery review"]')).violations.map((x: any) => x.id)), [], "review accessibility " + width);
            await snap(p, "delivery-review-" + width);
          }
          const refresh = review.getByRole("button", { name: "Refresh delivery" });
          delete view.hold;
          view.changes = []; view.unreadable = 1;
          await refresh.focus(); await p.keyboard.press("Enter");
          await review.getByText("Delivery history needs review").waitFor();
          eq(await review.getByRole("link", { name: "#7" }).count(), 0, "no stale PR");
          view.unreadable = 0; view.batches = [];
          await refresh.click();
          await p.getByText("No change is being delivered now").waitFor();
          eq([await review.count(), errors], [0, []], "review cleared, no external requests or writes");
          view.repo = "code.test/acme/api";
          await p.reload();
          const delivery = p.getByTestId("delivery");
          await delivery.getByText("Delivery could not be read").waitFor();
          eq(await delivery.getByRole("switch").count(), 0, "a suffix alone never grants controls");
          view.requested_repo = "acme/api";
          await delivery.getByRole("button", { name: "Try again" }).click();
          await delivery.getByText("No change is being delivered now").waitFor();
          eq(errors, [], "resolved host, no writes");
        } finally { await p.close(); }
      });
      await leg("delivery review: automatic local rehearsal requires a fresh review and can be disabled during a hold without changing delivery", async () => {
        const p = await b.newPage({ viewport: { width: 320, height: 900 }, reducedMotion: "reduce" });
        const view = deliveryFixed(["off"]) as any, sent: unknown[] = [], errors: string[] = [];
        const repo = "acme/api", route = "/v1/ship/delivery", stale = "The target changed. Review the new settings.";
        const control = { target: "web", target_sha256: "a".repeat(64), enabled: false, review: "b".repeat(64) };
        Object.assign(view, { repo: "code.test/acme/api", requested_repo: repo, say: "Delivery is on.", rehearsal_control: control });
        Object.assign(view.state, { on: true, targets: ["web"] });
        p.setDefaultTimeout(5000);
        p.on("pageerror", (e: Error) => errors.push(e.message));
        try {
          await p.route("**/*", (r: any) => {
            const req = r.request(), u = new URL(req.url());
            if (u.origin !== new URL(F).origin) { errors.push(u.pathname); return r.abort(); }
            if (req.method() === "GET" && u.pathname === route && u.searchParams.get("repo") === repo) return r.fulfill({ json: view });
            if (["GET", "HEAD"].includes(req.method())) return r.continue();
            if (req.method() !== "POST" || u.pathname !== route + "/rehearsal") { errors.push(u.pathname); return r.abort(); }
            sent.push(req.postDataJSON());
            if (sent.length === 1) {
              control.review = "c".repeat(64);
              control.target_sha256 = view.available_targets[0].target_sha256 = "d".repeat(64);
              return r.fulfill({ status: 409, json: { error: stale, code: "rehearsal_changed" } });
            }
            control.enabled = sent.length === 2;
            control.review = "e".repeat(64);
            view.hold = { kind: "cancellation", change: "7", say: control.enabled ? "Waiting for the code host." : "Delivery is still on hold." };
            return r.fulfill({ json: { ok: true, say: control.enabled ? "Rehearsal enabled." : "Rehearsal disabled." } });
          });
          await p.goto(F + "#repo/acme%2Fapi/delivery");
          const delivery = p.getByTestId("delivery"), panel = delivery.getByRole("region", { name: "Automatic local rehearsal" });
          const summary = panel.locator("summary"), enable = panel.getByRole("button", { name: "Enable automatic rehearsal" });
          await summary.focus(); await p.keyboard.press("Enter");
          await enable.waitFor();
          const text = await panel.innerText();
          for (const s of [view.repo, control.target_sha256, "one eligible change", "merge rules stay the same", "no permission to deploy to production"])
            ok0(text.includes(s), "review missing " + s);
          await p.evaluate(axe);
          for (const [width, colorScheme] of [[320, "light"], [1280, "dark"]] as const) {
            await p.emulateMedia({ colorScheme });
            await p.setViewportSize({ width, height: 900 });
            await panel.evaluate((el: HTMLElement) => el.scrollIntoView({ block: "center", behavior: "instant" }));
            eq(await panel.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1), true, "rehearsal width " + width);
            eq(await p.evaluate(async () => (await (globalThis as any).axe.run('[aria-label="Automatic local rehearsal"]')).violations.map((x: any) => x.id)), [], "rehearsal accessibility " + width);
            await snap(p, "local-rehearsal-" + width);
          }
          eq(sent, [], "opening a review does nothing");
          await enable.click();
          await delivery.getByText(stale, { exact: false }).waitFor();
          await panel.locator("code").filter({ hasText: "d".repeat(64) }).waitFor({ state: "attached" });
          eq(await enable.isVisible(), false, "a new decision must be opened again");
          await summary.click(); await enable.click();
          await delivery.getByText("Confirm merge cancellation").waitFor();
          await panel.getByRole("button", { name: "Disable automatic rehearsal" }).click();
          await delivery.getByText("Rehearsal disabled.").waitFor();
          await delivery.getByText("Delivery is still on hold.").waitFor();
          eq(await panel.count(), 0, "a hold prevents re-enabling");
          eq(await delivery.getByRole("switch").getAttribute("aria-checked"), "true", "delivery is still on");
          eq(sent, ["b", "c", "e"].map((letter, i) => ({ repo, enabled: i !== 2, review: letter.repeat(64) })), "only the latest review travels with the decision");
          eq(errors, [], "no ordinary delivery writes, external requests or page errors");
        } finally { await p.close(); }
      });
      await leg("delivery: refreshing a receipt closes a single approval and cannot replace a reviewed group", async () => {
        const page = await b.newPage({ viewport:{width:1280,height:900}, reducedMotion:"reduce" });
        const sent: any[] = [], label = "Merge it when the rules pass", group = "Merge these 2 when the rules pass";
        let version = 1;
        const card = (id:string) => need(id, "approval", "Review invoice "+id, "The checks passed.", { repo:"acme/api", actions:[{
          id:"merge_one", label, primary:false, method:"POST", path:"/v1/ship/delivery/merge", ask:[], instead:null,
          confirm:"Merge into release/v"+version+"?", body:{repo:"acme/api", change:id, head:id.repeat(40),
            receipt:String(version).repeat(64), target:"release/v"+version, target_sha:"c".repeat(40)}
        }] });
        page.setDefaultTimeout(7000);
        try {
          await page.route("**/*",(route:any) => {
            const req = route.request(), u = new URL(req.url());
            if (u.origin !== new URL(standIn.url).origin) return route.abort();
            if (u.pathname === "/v1/needs") return route.fulfill({json:{total:2, count:2, items:[], queue:[card("a"),card("b")],next_cursor:null,can:{answer:true}}});
            if (req.method() !== "POST") return route.continue();
            if (!u.pathname.startsWith("/v1/ship/delivery/merge")) return route.abort();
            sent.push(req.postDataJSON());
            return route.fulfill({json:{ok:true,say:"Requested",merged:["a","b"],left:[]}});
          });
          const refresh = async () => {
            ++version;
            const read = page.waitForResponse((r:any) => new URL(r.url()).pathname === "/v1/needs");
            await page.evaluate(() => window.dispatchEvent(new Event("loki-hub-changed")));
            await read;
          };
          await page.goto(standIn.url+"#needs?open=a");
          const single = page.locator(".lk-panel").getByRole("button",{name:label,exact:true}).first();
          await single.click();
          await page.getByText("Merge into release/v1?",{exact:true}).waitFor();
          await refresh();
          await page.getByText("Merge into release/v1?",{exact:true}).waitFor({state:"hidden"});
          await single.click();
          await page.getByText("Merge into release/v2?",{exact:true}).waitFor();
          eq(sent.length,0,"neither opening nor updating the confirmation requests a merge");
          const post = (path:string) => page.waitForRequest((r:any) => new URL(r.url()).pathname === path);
          await Promise.all([post("/v1/ship/delivery/merge"), page.locator("form").getByRole("button",{name:label}).click()]);
          eq(sent[0]?.receipt,"2".repeat(64),"single approval uses the newly reviewed receipt");
          await page.goto(standIn.url+"#needs");
          await page.reload();
          await page.getByRole("button",{name:group,exact:true}).click();
          const dialog = page.getByRole("dialog");
          await dialog.getByText(/release\/v2/).first().waitFor();
          await refresh();
          await Promise.all([post("/v1/ship/delivery/merge-many"), dialog.getByRole("button",{name:group,exact:true}).click()]);
          eq(sent[1]?.items.map((x:any)=>[x.change,x.receipt]),["a","b"].map(id=>[id,"2".repeat(64)]),"group submits only the original offers");
        } finally { await page.close(); }
      });
      await leg("paired rehearsal learning holds stale, denied and inconsistent recovery evidence", async () => {
        const page = await b.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce", serviceWorkers: "block" });
        page.setDefaultTimeout(5_000);
        const repo = "acme/api", first = "q-11111111-1111-1111-1111-111111111111", second = "q-22222222-2222-2222-2222-222222222222";
        const origin = new URL(F).origin, routePath = "/v1/learning/rehearsals";
        const exactPath = (item: string) => `${origin}${routePath}?repo=${encodeURIComponent(repo)}&item=${item}`;
        const url = (item?: string) => `${F}#repo/${encodeURIComponent(repo)}/knowledge${item ? `?item=${item}` : ""}`;
        const order = "a".repeat(64), id = (n: number) => `ship-20261229T100000Z-${String(n).repeat(6)}`;
        const receipt = (item_id: string, actor: string) => ({ scope: "offline_simulation", repo, item_id,
          invocation_id: "req-88888888-8888-8888-8888-888888888888", trace_id: "b".repeat(32), evidence_sha256: "c".repeat(64),
          retained_failure_sha256: "d".repeat(64), measurement_sha256: "e".repeat(64), metric: "order_errors", before_errors: 1, after_errors: 0, window_seconds: 1,
          recovery: { hold: id(1), miss: id(2), repair: id(3), effect: id(4), action_sha256: "f".repeat(64),
            authority_id: "hub-recovery-8", authority_at: ago(1), actor, project: "checkout", move: `offline-order-${order.slice(0, 24)}`,
            release_sha256: "1".repeat(64), order_ref: order, boundary_sha256: "2".repeat(64), installation_sha256: "3".repeat(64), evidence_sha256: "4".repeat(64) } });
        const a = receipt(first, "first-reviewer"), z = receipt(second, "second-reviewer");
        const observed = (row: typeof z) => ({ state: "observed", observations: [row] });
        let response: { status: number; json: unknown } = { status: 200, json: observed(z) }, waitOnFirst = false;
        let releaseFirst = () => {};
        const delayedFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
        const requests: (string | null)[] = [], forbidden: string[] = [], errors: string[] = [];
        page.on("pageerror", (error: Error) => errors.push(error.message));
        try {
          await page.route("**/*", async r => {
            const q = r.request(), u = new URL(q.url());
            if (u.origin !== origin || !["GET", "HEAD"].includes(q.method())) { forbidden.push(q.method()); return r.abort(); }
            if (u.pathname !== routePath) return r.continue();
            if (u.searchParams.get("repo") !== repo) { forbidden.push("foreign repo"); return r.abort(); }
            const item = u.searchParams.get("item");
            requests.push(item);
            if (item === first && waitOnFirst) await delayedFirst;
            return r.fulfill(item === second ? response : { status: 200, json: observed(a) });
          });
          const card = page.getByRole("region", { name: "Offline rehearsal", exact: true });
          const heading = card.getByRole("heading", { name: "Simulated order recovery", exact: true });
          const refresh = card.getByRole("button", { name: "Check rehearsal evidence again", exact: true });
          await page.goto(url());
          await heading.waitFor();
          await card.getByText("Current customer recovery is unconfirmed here.", { exact: false }).waitFor();
          await card.getByText("This simulation grants no permission to promote a release.", { exact: true }).waitFor();
          eq(await card.locator("time[datetime]").count(), 1, "the Hub readback time is exposed without inventing an observation date");
          const exact = card.getByRole("link", { name: "Open this rehearsal item", exact: true });
          eq(await exact.getAttribute("href"), new URL(url(first)).hash, "repository history links to the same exact item");
          await Promise.all([page.waitForResponse(exactPath(first)), exact.press("Enter")]);
          await card.getByText("Use these signed records to reproduce the local regression.", { exact: true }).waitFor();
          waitOnFirst = true;
          await Promise.all([page.waitForRequest(exactPath(first)), refresh.press("Enter")]);
          await card.getByText("Checking the retained rehearsal evidence.", { exact: true }).waitFor();
          eq(await heading.count(), 0, "refresh immediately removes the previous success");
          await Promise.all([page.waitForResponse(exactPath(second)), page.evaluate(hash => { location.hash = hash; }, new URL(url(second)).hash)]);
          await card.getByText("second-reviewer", { exact: true }).waitFor();
          const late = page.waitForResponse(exactPath(first));
          releaseFirst();
          await late;
          eq(await card.getByText("first-reviewer", { exact: true }).count(), 0, "a delayed exact response cannot cross the item switch");
          const checkAgain = async () => { await Promise.all([page.waitForResponse(exactPath(second)), refresh.press("Enter")]); };
          for (const status of [503, 403]) {
            response = { status, json: { error: "The record could not be reopened" } };
            await checkAgain();
            await card.getByText("The rehearsal could not be read. The linked recovery is unconfirmed.", { exact: true }).waitFor();
            eq(await heading.count(), 0, "failed and revoked readback both suppress recovery");
            response = { status: 200, json: observed(z) };
            await checkAgain();
            await heading.waitFor();
          }
          for (const invalid of [ { ...z, after_errors: 1 }, { ...z, measurement_sha256: z.retained_failure_sha256 },
            { ...z, item_id: first }, { ...z, scope: "deployment" } ]) {
            response = { status: 200, json: observed(invalid) };
            await checkAgain();
            await card.getByText("Hub could not match the signed windows, repair approval and readback", { exact: false }).waitFor();
            eq(await heading.count(), 0, "a contradictory count, reused digest, foreign item or deployment scope cannot claim recovery");
          }
          response = { status: 200, json: { state: "observed", observations: [z, z] } };
          await checkAgain();
          await card.getByText("Hub could not match the signed windows, repair approval and readback", { exact: false }).waitFor();
          eq(await heading.count(), 0, "duplicate receipts for one exact item stay held");
          ok0(requests.includes(null) && requests.filter(item => item === first).length >= 2 && requests.at(-1) === second &&
            requests.every(item => item === null || item === first || item === second), "reads use only the requested repository and exact item");
          eq([errors, forbidden], [[], []], "no page errors, host requests or writes");
        } finally { releaseFirst(); await page.close(); }
      });
      await leg("delivery: a later PR follows its revision through merge, staging, a failed refresh and recovery without an external request", async () => {
        const page = await b.newPage({ viewport: { width: 1280, height: 920 }, reducedMotion: "reduce" });
        page.setDefaultTimeout(4_000);
        const errors: string[] = [], sent: string[] = [], pr = "https://github.com/acme/shop/pull/7";
        const head = "1".repeat(40), merged = "2".repeat(40), staged = "3".repeat(40);
        const view = deliveryFixed() as any, change = view.changes[0];
        Object.assign(view, { repo: "github.com/acme/shop", can: ["off"], state: { ...view.state, on: true } });
        Object.assign(change, { pr_url: pr, head, armed_head: head, run_id: "rounds", steps: change.steps.slice(0, 1) });
        const { needsOfDelivery } = await import(join(ROOT, "packages/control-plane/src/server/routes/needs.ts"));
        let unavailable = false, approver = "ana", denied = false;
        page.on("pageerror", (e: Error) => errors.push(e.message));
        try {
          await page.route("**/*", (r: any) => {
            const u = new URL(r.request().url());
            if (u.origin !== new URL(standIn.url).origin || r.request().method() === "POST") { sent.push(u.pathname); return r.abort(); }
            if (u.pathname === "/v1/runs/s/rounds/result") return r.fulfill({ json: { odd: null, actions: [], lines: {
              label: "VERIFIED", done: "The totals are rounded.", left: "", left_items: [], left_raw: null, left_count: 0, ended: "finished", can_rerun: false,
              command: null, who: "you", next: "Review and merge the pull request", delivery: { state: change.merged_at ? "merged" : "open", url: pr, at: change.merged_at ?? null, can_open: false, say: "Pull request #7." },
            } } });
            // approval is offered only when the run measured the very revision delivery holds
            if (u.pathname === "/v1/runs/s/rounds") return r.fetch().then(async (got: any) => r.fulfill({ json: { ...await got.json(), diff_stat: { base: "a".repeat(40), head, files: [{ path: "a.ts", added: 1, removed: 0 }], added: 1, removed: 0 } } }));
            // the page links a sealed run's pull request only for the attempt its piece of work shows, once that attempt's publication status is read
            if (u.pathname === "/v1/work/run%3As%2Frounds") return r.fulfill({ json: newer.PIECE()["/v1/work/rounds"] });
            if (u.pathname === "/v1/runs/s/rounds/publish") return r.fulfill({ json: { source_id: "s", run_id: "rounds", receipt_sha256: "a".repeat(64), state: "ready" } });
            if (u.pathname === "/v1/ship/delivery" && u.searchParams.get("repo") === "acme/shop") return r.fulfill(unavailable ? { status: 503, json: { error: "Delivery read failed.", code: "unreadable" } } : { json: view });
            if (u.pathname === "/v1/needs" && view.batches[0]) {
              if (denied) return r.fulfill({ status: 403, json: { error: "Approval access ended." } });
              const queue = needsOfDelivery("acme/shop", { ...view, failing: [], taken_back: [], batches: view.batches.slice(0, 1) }, approver).map((n: any) => ({ ...n, group: "yes" }));
              return r.fulfill({ json: { total: 1, count: 1, items: [], queue, next_cursor: null, can: { answer: true } } });
            }
            return r.continue();
          });
          await page.goto(`${standIn.url}#run/s/rounds`);
          await page.getByText("Loki requested automatic merge.", { exact: false }).first().waitFor();
          const body = () => page.locator("body").innerText();
          const text = await body();
          ok0(!/Waiting for a person to review|Review and merge the pull request|Ready to merge|Put it live|Put it in staging/.test(text) && text.includes(head.slice(0, 7)), text);
          await page.locator("[data-testid=delivery-steps] button").click();
          await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
          await snap(page, "delivery-requested");
          Object.assign(change, { state: "waiting_for_yes", armed_head: null, merge_commit: merged, merged_at: ago(1), say: "Waiting for a yes.", steps: [] });
          view.state.targets = ["shop"];
          view.batches = [{ commit: staged, target_sha256: "d".repeat(64), changes: ["7"], target: "shop", approvers: ["ana"], say: "Waiting for a yes." }, { commit: head, changes: ["8"], target: "other", approvers: [], say: "Unrelated." }];
          await page.setViewportSize({ width: 390, height: 844 });
          await page.reload();
          const link = page.getByRole("link", { name: "Review this build for production" });
          await link.waitFor();
          const mobile = await body();
          ok0(mobile.includes(merged.slice(0, 7)) && mobile.includes(staged.slice(0, 7)) && mobile.includes("Production needs approval") && !mobile.includes("Unrelated."), mobile);
          eq(decodeURIComponent(await link.getAttribute("href")), `#home?open=delivery:acme/shop:shop:${staged}`, "the actual batch, which can contain later changes");
          eq(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "fits the phone");
          await link.scrollIntoViewIfNeeded(); await snap(page, "delivery-staged-phone");
          unavailable = true;
          await page.getByRole("button", { name: "Read again", exact: true }).first().click();
          await page.getByText("Delivery could not be read", { exact: false }).first().waitFor();
          eq(await link.count(), 0, "a failed refresh cannot leave approval available");
          unavailable = false;
          await page.getByRole("button", { name: "Try again", exact: true }).first().click();
          await link.waitFor();
          await link.click();
          const panel = page.locator("aside").filter({ hasText: "Target shop, build 333333333333." });
          const press = (name: string) => panel.getByRole("button", { name, exact: true }).first().click();
          const box = panel.getByRole("textbox", { name: "Type production to confirm" });
          const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("loki-hub-changed")));
          await press("Put it live");
          await box.fill("prod");
          eq(await panel.locator("form button[type=submit]").isDisabled(), true, "full confirmation required");
          await box.fill("production");
          eq(await panel.locator("form button[type=submit]").isEnabled(), true, "ready");
          view.batches[0].rehearsal = true;
          view.batches[0].target_sha256 = "a".repeat(64);
          await refresh();
          await panel.getByText("Rehearse production locally?", { exact: false }).first().waitFor();
          eq(await box.count(), 0, "new policy dismisses the previous confirmation");
          await press("Rehearse production");
          eq(await box.inputValue(), "", "rehearsal starts with no typed approval");
          await snap(page, "delivery-rehearse-phone");
          await box.fill("production");
          approver = "other";
          await refresh();
          await panel.getByText("The yes to production comes from ana. You are signed in as other.", { exact: true }).waitFor();
          eq(await box.count(), 0, "a changed sign-in cannot submit a previous approval");
          denied = true;
          await refresh();
          await page.getByText("This sign-in may not read these decisions.", { exact: false }).first().waitFor();
          eq([await panel.count(), (await body()).includes("Staging rehearsal passed for shop")], [0, false], "a refused read drops the old inbox");
          eq([errors, sent], [[], []], "no browser errors, mutations or external requests");
        } finally { await page.close(); }
      });
      await leg("production: a refreshed plan has its own confirmation and a read-only plan never submits", async () => {
        const page = await b.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
        page.setDefaultTimeout(4_000);
        const requests: any[] = [], errors: string[] = [];
        let can = true;
        page.on("pageerror", (e: Error) => errors.push(e.message));
        try {
          await page.route("**/v1/ship/plan?*", async (r: any) => {
            const got = await r.fetch(), plan = await got.json();
            if (requests.length) { plan.digest = "a".repeat(64); plan.plans[0].commit = "b".repeat(40); }
            plan.can_decide = can;
            return r.fulfill({ json: plan });
          });
          await page.route("**/v1/ship/to", (r: any) => {
            requests.push(r.request().postDataJSON());
            return r.fulfill({ status: 409, json: { code: "plan_changed", error: "The plan changed since you looked. Read it again." } });
          });
          await page.goto(`${standIn.url}#deploys?open=github.com%2Facme%2Fshop%7Cweb&at=production`);
          const start = page.getByRole("button", { name: "Put it live", exact: true });
          await start.click();
          const box = page.getByRole("textbox", { name: "Type production to confirm" }), yes = page.locator("[data-testid=put] form button[type=submit]");
          await box.fill("production"); await yes.click();
          await page.getByText("bbbbbbbbbbbb", { exact: true }).waitFor();
          eq([requests.length, requests[0].environment, await box.inputValue(), await yes.isDisabled()], [1, "production", "", true], "a decision cannot carry over to another build");
          await snap(page, "production-changed");
          can = false;
          await page.reload(); await start.click();
          await page.getByText("Only the owner of this Hub can move a build here.", { exact: true }).waitFor();
          eq([await box.count(), await yes.count(), requests.length, errors], [0, 0, 1, []], "owner required");
        } finally { await page.unrouteAll({ behavior: "wait" }); await page.close(); }
      });
      await leg("workspace: a signed goal shows the exact commits of each check, a hold, and no old evidence after a refused read", async () => {
        const page = await b.newPage({ viewport: { width: 1280, height: 920 }, reducedMotion: "reduce" });
        page.setDefaultTimeout(6_000);
        const errors: string[] = [];
        const members = [{ id: "acme/api", base: "a".repeat(40), head: "b".repeat(40) }, { id: "acme/shop", base: "c".repeat(40), head: "d".repeat(40) }];
        const see = (phase: string, without?: string) => {
          const red = phase === "base" || !!without;
          return { phase, without, commits: Object.fromEntries(members.map((m) => [m.id, phase === "base" || m.id === without ? m.base : m.head])), exit: red ? 1 : 0, result: red ? "assertion" : "pass" };
        };
        const observations = [see("base"), see("final"), ...members.map((m) => see("without", m.id))];
        let checks: any = { checked: true, name: "Checkout", held: null, members, observations };
        page.on("pageerror", (e: Error) => errors.push(e.message));
        try {
          await page.route(`**/v1/programs/${newer.GOAL}*`, async (r: any) => {
            if (new URL(r.request().url()).pathname.endsWith("/plan")) return r.continue();
            const goal = await (await r.fetch()).json();
            return r.fulfill({ json: { ...goal, workspace_checks: checks } });
          });
          await page.goto(`${standIn.url}#goal/${newer.GOAL}`);
          const box = page.locator("[data-testid=goal-workspace]");
          await box.getByText("Without the change in acme/api", { exact: true }).click();
          const text = await box.innerText();
          ok0(text.includes("Signed record checked") && text.includes("Failed as expected") && text.includes(members[0]!.base) && text.includes(members[1]!.head), text);
          await box.evaluate((el: HTMLElement) => el.scrollIntoView({ block: "center" }));
          await snap(page, "workspace-checked");
          const held = "The candidate did not pass the named assertion on the final commits.";
          checks = { ...checks, held, observations: [observations[0], { ...observations[1], result: "assertion", exit: 1 }] };
          await page.setViewportSize({ width: 390, height: 844 }); await page.reload();
          await box.getByText(held, { exact: false }).waitFor();
          await box.getByText("Final", { exact: true }).first().click();
          eq((await box.innerText()).includes("Passed"), false, "no pass for a failed final check");
          await box.evaluate((el: HTMLElement) => el.scrollIntoView({ block: "center" }));
          eq(await box.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1), true, "commits fit on a phone");
          await snap(page, "workspace-held-phone");
          const [api, shop] = members, expansion = "e".repeat(40);
          const stages = [
            [undefined, undefined, api!.base, shop!.base], [api!.id, "expand", expansion, shop!.base],
            [shop!.id, "update", expansion, shop!.head], [api!.id, "retire", api!.head, shop!.head],
          ];
          const both = [...stages, ...stages.toReversed().slice(1)].map(([, , version, web], i) => {
            const [service, change] = stages[i <= 3 ? i : 7 - i]!;
            return { phase: i <= 3 ? "forward" : "reverse", service, change, exit: 0, result: "pass",
              commits: { [api!.id]: version, [shop!.id]: web } };
          });
          checks = { checked: true, name: "Checkout", held: null, members: [{ ...api, expanded: expansion }, shop], steps: 3,
            observations: [observations[0], { ...see("expanded"), commits: both[2]!.commits }, ...observations.slice(1), ...both] };
          await page.reload();
          const forward = box.getByRole("list", { name: "Upgrade" }), reverse = box.getByRole("list", { name: "Rollback" });
          await forward.getByText("Update acme/shop", { exact: true }).click();
          ok0((await forward.innerText()).includes(expansion), "the caller used the expanded service");
          eq([await forward.locator("li").count(), await reverse.locator("li").count()], [4, 3], "every starting, intermediate and reversed state");
          await reverse.getByText("Restore the old interface in acme/api", { exact: true }).click();
          await page.setViewportSize({ width: 320, height: 768 });
          await reverse.getByText("Restore the old interface in acme/api", { exact: true }).focus();
          eq(await box.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1), true, "expanded rows fit a narrow screen");
          await page.setViewportSize({ width: 390, height: 844 });
          ok0((await reverse.innerText()).includes(expansion), "undoing retirement restores the expanded service");
          eq(await box.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1), true, "the rollout fits on a phone");
          await reverse.evaluate((el: HTMLElement) => el.scrollIntoView({ block: "center" }));
          await snap(page, "workspace-rollback-phone");
          checks = { ...checks, held: "The checkout total changed.", observations: [...checks.observations.slice(0, -2), { ...both[5], exit: 1, result: "assertion" }] };
          await page.setViewportSize({ width: 1280, height: 920 }); await page.reload();
          await reverse.getByText("Failed", { exact: true }).waitFor();
          eq(await reverse.locator("li").count(), 2, "no invented later result");
          await box.getByText("1 step was not checked.", { exact: false }).waitFor();
          await reverse.evaluate((el: HTMLElement) => el.scrollIntoView({ block: "center" }));
          await snap(page, "workspace-rollback-held");
          checks = { checked: false, held: "The signed record does not match this goal." };
          await page.reload(); await box.getByText(checks.held).waitFor();
          eq([await box.locator("code").count(), errors], [0, []], "no stale heads or browser errors");
        } finally { await page.unrouteAll({ behavior: "wait" }); await page.close(); }
      });
      await leg("home: keyboard sample, staging hold and return to the selected repository leave checks untouched", async () => {
        const p = await b.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce", serviceWorkers: "block" });
        p.setDefaultTimeout(8000);
        const writes: string[] = [], errors: string[] = [];
        p.on("pageerror", (err: Error) => errors.push(err.message));
        const counts = () => empty.db.$client.query("select (select count(*) from runs) as runs, (select count(*) from events) as events").get();
        const before = counts();
        let denyWork = true;
        // Empty Hub data and built UI, with two recorded names. Never contact a forge or a provider.
        await p.route("**/*", (route: any) => {
          const req = route.request(), { origin, pathname } = new URL(req.url());
          if (origin !== new URL(E).origin || req.method() !== "GET") { writes.push(req.method() + " " + pathname); return route.abort(); }
          if (pathname === "/v1/workspace") return route.fulfill({ json: { repos: [], recorded: ["acme/api", "web/store"] } });
          if (pathname === "/v1/repos") return route.fulfill({ json: { repos: [], default_repo: null } });
          if (pathname === "/v1/doctor") return route.fulfill({ json: { checks: [] } });
          if (denyWork && pathname === "/v1/work") return route.fulfill({ status: 403, json: { error: "role_cannot" } });
          if (pathname.startsWith("/v1/") && !["/v1/work", "/v1/needs", "/v1/runs", "/v1/whoami"].includes(pathname))
            return route.fulfill({ status: 404, json: { error: "unavailable" } });
          return route.continue();
        });
        try {
          await p.setViewportSize({ width: 390, height: 780 });
          await p.goto(`${E}#home?first-check=1`);
          const choose = p.getByLabel("Repository for the first check");
          await choose.waitFor();
          const check = p.getByRole("link", { name: "Open safety checks" });
          eq(await check.count(), 0, "no repository is assumed on first use");
          for (let n = 0; n < 30 && !await choose.evaluate((el: Element) => el === document.activeElement); n++) await p.keyboard.press("Tab");
          eq(await choose.evaluate((el: Element) => el === document.activeElement), true, "first verification selector reachable by keyboard");
          // typing the name picks it on every platform; End does not move a closed select on macOS
          await p.keyboard.type("web");
          await check.waitFor();
          eq(await check.getAttribute("href"), "#repo/web%2Fstore/checks", "the new route names the chosen repository and Checks");
          await p.keyboard.press("Tab");
          eq(await check.evaluate((el: Element) => el === document.activeElement), true, "the next tab reaches the chosen checks link");
          await p.keyboard.press("Enter");
          await p.getByRole("heading", { name: "web/store", exact: true }).waitFor();
          eq(new URL(p.url()).hash, "#repo/web%2Fstore/checks", "first verification handoff opens the expected read-only route");
          await p.goto(`${E}#home?first-check=1`);
          const dismiss = p.getByRole("button", { name: "Dismiss first-check guide" });
          await dismiss.focus();
          await p.keyboard.press("Enter");
          await choose.waitFor({ state: "detached" });
          eq(new URL(p.url()).hash, "#home?first-check=0", "dismissal preserves the Home route without the guide");
          eq(await p.getByRole("heading", { name: "Home", exact: true }).evaluate((el: Element) => el === document.activeElement), true, "dismissal returns keyboard focus to Home");
          denyWork = false;
          await p.goto(`${E}#home`);
          await p.reload(); // the same document keeps the refused read until it is loaded again
          await p.setViewportSize({ width: 1280, height: 900 });
          const sample = p.getByText("Try the sample", { exact: true });
          await sample.waitFor();
          for (let n = 0; n < 60 && !await sample.evaluate((el: Element) => el === document.activeElement); n++) await p.keyboard.press("Tab");
          eq(await sample.evaluate((el: Element) => el === document.activeElement), true, "sample reachable with Tab");
          await p.keyboard.press("Enter");
          await p.getByText("Simulated results only.", { exact: false }).waitFor();
          await p.keyboard.press("Tab");
          await p.keyboard.press("Space");
          await p.getByText("the shelf showed seven available instead of three", { exact: false }).waitFor();
          await p.keyboard.press("Tab");
          await p.keyboard.press("w");
          await p.keyboard.press("Tab");
          eq(await p.locator(":focus").innerText(), "Open web/store", "selected repository link");
          await p.keyboard.press("Enter");
          await p.getByRole("heading", { name: "web/store", exact: true }).waitFor();
          await sample.waitFor({ state: "detached" });
          eq([new URL(p.url()).hash, await sample.count(), counts(), writes, errors], ["#repo/web%2Fstore", 0, before, [], []], "no sample actions or stored runs");
        } finally { await p.close(); }
      });
      await leg("home: a contract preview cannot replace a newer draft and its valid card returns keyboard focus", async () => {
        const p = await b.newPage({ viewport: { width: 390, height: 780 }, reducedMotion: "reduce", serviceWorkers: "block" });
        let release!: () => void, starts = 0;
        const pending = new Promise<void>(resolve => { release = resolve; });
        const previews: string[] = [];
        await p.route(u => u.pathname === "/v1/work" && u.searchParams.get("limit") === "1", route =>
          route.fulfill({ json: { work: [], states: { all: 0, running: 0 }, caps: { act: true, queue: false, start: true } } }));
        await p.route(u => u.pathname === "/v1/contract" || u.pathname.endsWith("/start"), async route => {
          if (new URL(route.request().url()).pathname !== "/v1/contract") { starts++; return route.abort(); }
          const body = route.request().postDataJSON() as { input: string };
          previews.push(body.input);
          if (previews.length === 1) await pending;
          return route.fulfill({ json: { ok: true, id: "ctr_" + "a".repeat(24), input: body.input, repo: "web",
            created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 300_000).toISOString(),
            options: {}, command: "start", acceptance: [], merges: null, estimate: null, cannot: [], raw: {}, state: "ready" } });
        });
        try {
          await p.goto(`${E}#home`);
          // Home's short box only starts; the preview is in the full box, which "More options" opens with the draft
          await p.getByRole("textbox", { name: "What should Loki build or fix" }).fill("Add a health route");
          await p.getByRole("button", { name: "More options" }).press("Enter");
          const full = p.getByRole("dialog"), box = full.getByRole("textbox", { name: "What should Loki build or fix" });
          eq(await box.inputValue(), "Add a health route", "the draft came along");
          const preview = full.getByRole("button", { name: "See what it promises and costs first" });
          await Promise.all([p.waitForRequest(r => new URL(r.url()).pathname === "/v1/contract"), preview.press("Enter")]);
          await box.fill("Keep the billing labels readable");
          release();
          await p.getByText("The draft changed while the preview was loading.", { exact: false }).waitFor();
          eq([await box.inputValue(), await p.getByRole("button", { name: "Start with this" }).count(), starts],
            ["Keep the billing labels readable", 0, 0], "delayed preview does not replace the newer draft or start work");
          await preview.press("Enter");
          const card = p.getByRole("region", { name: "What Loki promises" });
          await card.getByText("Keep the billing labels readable", { exact: true }).waitFor();
          eq(await card.getByRole("heading", { name: "What Loki promises" }).evaluate(el => el === document.activeElement), true,
            "the exact current contract receives focus");
          await card.getByRole("button", { name: "Change something" }).press("Enter");
          eq(await box.evaluate(el => el === document.activeElement), true, "changing a contract restores focus to its draft");
          eq([previews, starts], [["Add a health route", "Keep the billing labels readable"], 0], "only explicit matching previews were read");
          await p.route(u => u.pathname === `/v1/contract/ctr_${"a".repeat(24)}`, route => route.fulfill({ json: { ok: true, id: "ctr_" + "a".repeat(24), input: previews.at(-1), repo: "web",
            created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 300_000).toISOString(),
            options: {}, command: "start", acceptance: [], merges: null, estimate: null, cannot: [], raw: {}, state: "ready" } }));
          await preview.press("Enter");
          await card.getByText("Keep the billing labels readable", { exact: true }).waitFor();
          await p.reload();
          await p.getByRole("button", { name: "More options" }).press("Enter");
          await p.getByRole("region", { name: "What Loki promises" }).getByText("Keep the billing labels readable", { exact: true }).waitFor();
          eq([previews.length, starts], [3, 0], "a reload shows the same preview again without reading or starting anything");
        } finally { release(); await p.close(); }
      });
      await leg("frame D1b: the real empty Hub, opened in a browser, lists no repository, shows no error and no tile, and opens on one start box with lines to try", async () => {
        const worn = process.env.HOME; process.env.HOME = join(box, "new-person"); // no record either
        try {
        const p = await open(`${E}#needs`, 1280, "light", "[data-testid=startbox] textarea"); // the old address opens Home
        await p.waitForSelector("text=Try one:");
        const got = await p.evaluate(() => ({ err: document.querySelectorAll(".lk-note.lk-bad").length, tiles: document.querySelectorAll("[data-testid=tile]").length, badge: document.querySelectorAll(".nav .n").length, boxes: document.querySelectorAll("[data-testid=startbox]").length, tries: document.querySelectorAll(".lk-try button").length }));
        eq(got, { err: 0, tiles: 0, badge: 0, boxes: 1, tries: 1 }, "Home of an empty Hub: an example about a repository waits for one (13.74.0)");
        await p.click(".lk-try button >> nth=0"); await p.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("[data-testid=startbox] textarea")!.value !== "").catch(() => { throw new Error("a line to try does not fill the box"); });
        await p.goto(`${E}#repos`); await p.waitForSelector("text=No repository yet");
        eq(await p.evaluate(() => [document.querySelectorAll('.lk-page a[href^="#repo/"]').length, document.querySelectorAll("[data-testid=list-row]").length, document.querySelectorAll(".lk-note.lk-bad").length]), [0, 0, 0], "repositories: none, in one sentence");
        await p.close();
        } finally { process.env.HOME = worn; }
      });
      await leg("frame D2b: the page of the folder the server was started in says this Hub has no work there, with no red text", async () => {
        const p = await open(`${E}#repo/fresh-checkout`, 1280, "light", "text=This Hub has no work under this repository name.");
        eq(await p.evaluate(() => document.querySelectorAll(".lk-note.lk-bad").length), 0, "red text"); await p.close();
      });
      // Two separate sessions with real roles, work, CSV exports and a shared decision. The Hub has no remote or runner.
      await leg("teams: only visible work can be exported, an old click cannot outvote a decision, and narrowed or ended sessions close in both browsers", async () => {
        const cp = join(ROOT, "packages/control-plane/src");
        const ten = await import(join(cp, "db/tenancy.ts")), { holdTo } = await import(join(cp, "db/company.ts"));
        const { localRepos } = await import(join(cp, "db/schema.ts"));
        const dir = join(box, "teams"), orgId = "shop", owner = "test-owner-2teams", repo = "shop/orders";
        mkdirSync(dir, { recursive: true });
        const instance = (dbPath: string) => createApp({ dbPath, uiDir: dist, repoDir: dir, answerDir: join(dir, "answers"), loopbackOnly: true,
          token: owner, tenancy: true, ghImpl: async () => ({ code: 1, stdout: "", stderr: "offline" }),
          spawnImpl: () => { throw new Error("the operator example must never start a process"); } });
        const t = instance(join(dir, "teams.db")), disconnect = new AbortController();
        let serving: ReturnType<typeof instance> | null = t;
        const db = t.db, srv = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0,
          fetch: (req, s) => !serving ? new Response(null, { status: 503 }) : serving.app.fetch(!disconnect.signal.aborted && new URL(req.url).pathname === "/v1/stream"
            ? new Request(req, { signal: AbortSignal.any([req.signal, disconnect.signal]) }) : req, s),
        }), url = "http://127.0.0.1:" + srv.port;
        const clients = [await b.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" }), await b.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, reducedMotion: "reduce" })];
        const orig = process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES, priorStore = process.env.LOKI_SECRET_STORE;
        process.env.LOKI_SECRET_STORE = "file"; // never ask a real system keychain when making this throwaway copy
        try {
          ten.createOrg(db, { id: orgId }); ten.addProjectRepos(db, { orgId, repos: [repo, "shop/store", "shop/fulfillment"] });
          const member = (id: string, userId: string, role: string) => {
            ten.createTeam(db, { orgId, id });
            ten.addTeamRepos(db, { orgId, teamId: id, repos: [repo, "shop/" + id] });
            ten.createUser(db, { id: userId }); ten.setMembership(db, { orgId, userId, role });
            holdTo(db, { org: orgId, userId, teams: [id], repos: [], by: "fixture" });
            return ten.createToken(db, { orgId, userId, name: userId });
          };
          const alice = member("store", "alice", "operator"), ben = member("fulfillment", "ben", "member");
          const at = Date.now() - 360000;
          const seed = async (source: string, title: string, summary: string) => {
            const origin_repo = "shop/" + source, run = "e10-" + source, local = join(dir, source);
            mkdirSync(local);
            db.insert(localRepos).values({ sourceId: source, realpath: local, name: source, discoveredAt: new Date(at).toISOString() }).run();
            const spec_conflict_question = { summary, choices: ["Keep the original", "Use the latest"], details: "Two people can cancel the same order.", source: "model", decidable: true };
            const events = [{ type: "run.started", data: { origin_repo, task_source: "text" } },
              { type: "stage.completed", stage: "intake", data: { title } },
              { type: "stage.completed", stage: "implement", data: { exit: "spec_conflict", spec_conflict_reason: "Two answers are possible.", spec_conflict_question } },
              { type: "run.completed", data: { verdict: "SPEC_CONFLICT", not_proven: [] } }];
            const r = await fetch(url + "/v1/ingest", { method: "POST", headers: { authorization: "Bearer " + owner, "content-type": "application/json" },
              body: JSON.stringify({ source, run_id: run, events: events.map((e, i) => ({ v: 1, seq: i, ts: new Date(at + i * 60000).toISOString(), run, stage: null, ...e })) }) });
            eq(r.status, 200, "ingest " + source + " " + (r.ok ? "" : (await r.text()).slice(0, 180)));
          };
          process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
          await seed("orders", "Cancel an order once", "Which cancellation should appear in the audit history?");
          await seed("store", "Update the storefront banner", "Which banner should the store show after a refund?");
          await seed("fulfillment", "Update the warehouse slip", "Which slip should go to the warehouse?");
          const errors: string[] = [], denied: string[] = [];
          const signIn = async (ix: number, token: string) => {
            const p = await clients[ix]!.newPage();
            p.setDefaultTimeout(10000);
            p.on("response", (r: any) => { if (r.status() === 403) denied.push(new URL(r.url()).pathname); });
            p.on("pageerror", (e: Error) => errors.push(e.message));
            await p.route("**/*", (r: any) => new URL(r.request().url()).origin === url ? r.continue() : r.abort());
            await p.goto(url + "/#token=" + token);
            await p.locator("main").getByText("Cancel an order once", { exact: true }).first().waitFor();
            return p;
          };
          const start = performance.now();
          const [one, two] = await Promise.all([signIn(0, alice.token), signIn(1, ben.token)]);

          const elapsed = (since: number) => Math.round(performance.now() - since);
          const first = elapsed(start);
          const call = (token: string, path: string, body?: object) => fetch(url + "/v1/" + path, {
            method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
            ...(body ? { body: JSON.stringify(body) } : {}),
          });
          for (const [p, person, mine, other] of [[one, alice, "store", "fulfillment"], [two, ben, "fulfillment", "store"]] as const) {
            const text = await p.locator("body").innerText();
            ok(text.includes("shop/" + mine) && !text.includes("shop/" + other) && !text.includes("could not be read"), "only the team's work");
            eq(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "fits");
            for (const path of ["montrics/rows.csv?measure=sessions", "work?state=all&format=csv"]) {
              const csv = await call(person.token, path), report = await csv.text();
              eq([csv.status, report.includes("shop/" + mine), report.includes(repo), report.includes("shop/" + other)], [200, true, true, false], "team export " + path);
            }
            eq((await call(person.token, "audit/export")).status, 403, "no audit export");
            for (const part of ["events", "receipt", "answers", "checks", "result", "trace"]) eq((await call(person.token, "runs/" + other + "/e10-" + other + "/" + part)).status, 404, "no other team's " + part);
            await snap(p, "teams-" + mine);
          }

          const card = (p: any) => p.locator('[data-testid="question-card"]');
          const show = async (p: any, title: string) => {
            const row = p.locator('main [data-testid="list-row"]').filter({ hasText: title }).first();
            await row.getByRole("button").last().click();
            await card(p).waitFor();
          };
          await Promise.all([one, two].map(p => show(p, "Cancel an order once")));

          const post = async (p: any, press: string | RegExp) => {
            const answer = p.waitForResponse((r: any) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/answer"));
            await card(p).getByRole("button", { name: press }).click();
            return (await answer).status();
          };
          const answer = join(dir, "answers/orders/e10-orders.answer.txt");
          const wrote = performance.now();
          eq(await post(one, "Keep the original"), 200, "the operator answered");
          await card(one).getByText(/Answer saved/).waitFor();
          const latency = elapsed(wrote);
          eq(await post(two, "Use the latest"), 409, "the member cannot replace another person's answer");
          eq(existsSync(answer), false, "neither answer remains for a runner");
          await Promise.all([one, two].map(p => card(p).getByText(/Two people answered differently/).waitFor()));
          for (const p of [one, two]) eq(await card(p).getByRole("button").count(), 2, "only two choices to resolve the conflict");
          eq(await two.getByText("Which cancellation should appear in the audit history?", { exact: false }).filter({ visible: true }).count(), 1, "the question is not repeated as a promise");
          eq(await card(two).getByRole("button").evaluateAll((buttons: Element[]) => buttons.every((btn) => btn.getBoundingClientRect().height >= 44)), true, "touch targets on the phone");
          eq(denied, [], "no background requests outside the roles");
          await snap(one, "teams-conflict-wide"); await snap(two, "teams-conflict-phone");
          // Hold one actual click in transit. Let the other person choose before the held request reaches the Hub.
          let resume!: () => void;
          const withheld = new Promise<void>(resolve => { resume = resolve; });
          await one.route("**/e10-orders/answer", async (route: any) => { await withheld; await route.continue(); }, { times: 1 });
          const sending = one.waitForRequest("**/e10-orders/answer"), old = post(one, /Use the answer of user:ben/);
          try {
            await sending;
            eq(await post(two, /Use the answer of user:alice/), 200, "the member chose Alice's answer");
          } finally { resume(); }
          eq(await old, 409, "the stale choice was refused");
          await card(one).getByText(/Your choice was not saved/).waitFor();
          await card(one).getByRole("button", { name: "Reload question" }).waitFor();
          await card(two).getByText(/Chosen by user:ben/).waitFor();
          eq(readFileSync(answer, "utf8").trim(), "Keep the original", "only the chosen answer survived");
          const saved = join(dir, "backup.db");
          eq((await call(alice.token, "backup", { to: saved })).status, 403, "a team operator cannot copy the whole Hub");
          eq((await call(owner, "backup", { to: saved })).status, 200, "the owner saved the Hub while both readers were signed in");
          await snap(one, "teams-resolved");

          await one.goto(url + "/#home");
          await show(one, "Update the storefront banner");
          await card(one).getByRole("button", { name: "Write your own answer" }).click();
          await card(one).getByLabel("Your answer").fill("Keep my draft private");
          const before = performance.now();
          // Delay a write across the role change, after the first guard but before JSON is consumed.
          const late = new Request(url + "/v1/runs/store/e10-store/answer", { method: "POST", headers: { authorization: "Bearer " + alice.token, "content-type": "application/json", host: "127.0.0.1" }, body: JSON.stringify({ answer: "Keep my draft private" }) });
          const read = late.text.bind(late);
          late.text = async () => { ten.setMembership(db, { orgId, userId: "alice", role: "viewer" }); return read(); };
          const result = await t.app.fetch(late, { requestIP: () => ({ address: "127.0.0.1" }) });
          eq([result.status, existsSync(join(dir, "answers/store/e10-store.answer.txt"))], [403, false], "demotion during the request rejected the edit");
          holdTo(db, { org: orgId, userId: "ben", teams: [], repos: ["shop/fulfillment"], by: "fixture" });
          await Promise.all([one, two].map(p => p.getByRole("heading", { name: "Your access changed" }).waitFor()));
          const stale = elapsed(before);
          for (const p of [one, two]) {
            eq(await card(p).count(), 0, "the stale answer panel is gone");
            eq(await p.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("loki.kept."))), false, "no stale work in storage");
          }
          await snap(two, "teams-access-phone");
          eq((await call(alice.token, "runs/store/e10-store/answer", { answer: "Late edit" })).status, 403, "demoted operator");
          eq((await call(ben.token, "runs/orders/e10-orders/answers")).status, 404, "removed repository");
          await Promise.all([one, two].map(p => p.getByRole("button", { name: "Reload my work" }).click()));
          await two.locator("main").getByText("Update the warehouse slip", { exact: true }).first().waitFor();
          await one.locator(".nav").waitFor();
          eq((await two.locator("body").innerText()).includes("Cancel an order once"), false, "removed repository stays gone");
          await one.goto(url + "/#run/store/e10-store/open");
          await card(one).getByText(/You can read this question/).waitFor();
          eq(await card(one).getByRole("button").count(), 0, "viewers cannot answer");
          await snap(one, "teams-viewer");
          eq(denied.filter((path) => /\/(previews|app-proof(?:\/run)?)$/.test(path)), [], "a scoped viewer does not ask for machine-only evidence");
          await show(two, "Update the warehouse slip");
          const revoke = performance.now();
          ten.revokeToken(db, { orgId, ref: ben.id });
          await two.getByText(/Your sign-in ended/).waitFor();
          const ended = elapsed(revoke);
          eq((await call(ben.token, "runs/fulfillment/e10-fulfillment/answer", { answer: "Late edit" })).status, 401, "revoked sign-in");
          await snap(two, "teams-ended");
          eq(await card(one).count(), 1, "the other user is still signed in");
          await two.reload();
          await two.getByText(/Your sign-in ended/).waitFor();
          // Disconnect before narrowing Alice's team. The new stream has no reason to send a change event.
          const lost = performance.now();
          disconnect.abort();
          holdTo(db, { org: orgId, userId: "alice", teams: [], repos: [repo], by: "fixture" });
          await one.getByRole("heading", { name: "Your access changed" }).waitFor();
          const reconnect = elapsed(lost);
          await one.getByRole("button", { name: "Reload my work" }).click();
          await one.locator(".nav").waitFor();
          eq(await card(one).count(), 0, "the disconnected view stayed closed after reload");
          // Restore the copy taken before revocation, behind the same loopback origin. A restored token must not regain access.
          const { restoreCmd } = await import(join(ROOT, "loki-ts/src/commands/backup.ts"));
          const file = join(dir, "restored.db");
          await Promise.all([one.goto("about:blank"), two.goto("about:blank")]);
          serving = null;
          const restore = () => restoreCmd([saved], { HOME: dir, LOKI_CONTROL_URL: url, LOKI_CONTROL_PORT: String(srv.port), LOKI_CONTROL_DB: file });
          eq(await restore(), 0, "restore into the test store");
          serving = instance(file);
          eq(await restore(), 1, "a second restore cannot replace a live Hub");
          const { queueSettings } = await import(join(cp, "server/routes/queue.ts")), { stoppedFor } = await import(join(cp, "server/stopper.ts"));
          const stored = serving.db.$client;
          eq([!!stoppedFor(stored, {}), queueSettings(stored).halted], [true, true], "restored work and queue remain stopped");
          eq(stored.query("select count(*) n from runs where origin_repo = ?").get(repo)?.n > 0, true, "restored work survived");
          await Promise.all([one.goto(url + "/#home"), two.goto(url + "/#token=" + ben.token)]);
          await two.getByRole("heading", { name: /Open your Loki Hub|Sign in to Loki Hub/ }).waitFor();
          eq((await call(ben.token, "whoami")).status, 401, "the copy never revives a token revoked after backup");
          await one.getByText(/Your sign-in ended/).waitFor();
          eq((await call(alice.token, "whoami")).status, 401, "a restored copy refused the old token");
          out.push("INFO two local browsers, milliseconds " + JSON.stringify({ first, latency, stale, ended, reconnect }));

          eq(errors, [], "browser errors");
        } finally {
          if (orig === undefined) delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES; else process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = orig;
          if (priorStore === undefined) delete process.env.LOKI_SECRET_STORE; else process.env.LOKI_SECRET_STORE = priorStore;
          await Promise.all(clients.map(c => c.close())); srv.stop(true); if (serving && serving !== t) serving.close(); t.close();
        }

      });
      await leg("frame D2d: a person of an organisation who opens a repository outside it is told there is none they can see, with no tile and no zero", async () => {
        const ten = await import(join(ROOT, "packages/control-plane/src/db/tenancy.ts"));
        const t = createApp({ dbPath: join(box, "tenant.db"), uiDir: dist, repoDir: fresh, loopbackOnly: true, token: "d2d-owner", tenancy: true, ghImpl: async () => ({ code: 1, stdout: "", stderr: "stub" }) });
        ten.createOrg(t.db, { id: "acme" }); ten.createOrg(t.db, { id: "beta" }); ten.addProjectRepos(t.db, { orgId: "acme", repos: ["acme/api"] }); ten.addProjectRepos(t.db, { orgId: "beta", repos: ["beta/web"] });
        ten.createUser(t.db, { id: "alice" }); ten.setMembership(t.db, { orgId: "acme", userId: "alice", role: "member" });
        const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: t.app.fetch });
        try {
          const at = `http://127.0.0.1:${srv.port}/`, p = await open(`${at}#token=${ten.createToken(t.db, { orgId: "acme", name: "alice", userId: "alice" }).token}`, 1280, "light", ".nav");
          for (const repo of ["beta/web", "nobody/nothing"]) {
            await p.goto(`${at}#repo/${encodeURIComponent(repo)}`); await p.waitForSelector("text=There is no repository with this name that you can see.");
            eq(await p.evaluate(() => document.querySelectorAll("[data-testid=tile], .lk-note.lk-bad").length), 0, `${repo}: tiles or red text`);
          }
          await p.goto(`${at}#repo/${encodeURIComponent("acme/api")}`); await p.waitForSelector("[data-testid=page-head]");
          ten.createUser(t.db, { id: "opal" }); ten.setMembership(t.db, { orgId: "acme", userId: "opal", role: "operator" });
          const asked: string[] = [], o = await b.newPage({ viewport: { width: 1280, height: 900 } });
          o.on("response", (r: { status: () => number; url: () => string }) => { if (r.status() === 403) asked.push(new URL(r.url()).pathname); });
          await o.goto(`${at}#token=${ten.createToken(t.db, { orgId: "acme", name: "opal", userId: "opal" }).token}`); await o.waitForSelector(".nav");
          for (const page of ["needs", "work", "repos", "repo/acme%2Fapi", "repo/beta%2Fweb", "deploys", "montrics", "goals", "settings", "settings/runners", "settings/start", "settings/real", "settings/access", "settings/about", "live"]) { await o.goto(`${at}#${page}`); await o.waitForTimeout(600); }
          await o.getByRole("button", { name: /New work|Hand in work|New/ }).first().click().catch(() => {}); await o.waitForTimeout(600);
          eq([...new Set(asked)].sort(), [], "an operator's pages asked routes their role cannot read");
          await o.close(); await p.close();
        } finally { srv.stop(true); t.close?.(); }
      });
      await leg("jobs: a row opened from #work?view=jobs opens that job, and one that waits for a yes reads as waiting with its switch off", async () => {
        const p = await open(`${standIn.url}#work?view=jobs`, 1280, "light", "text=old-nightly");
        const waits = p.locator('tr:has-text("old-nightly")');
        eq([await waits.getByRole("switch").getAttribute("aria-checked"), (await waits.innerText()).includes("Waits for your yes")], ["false", true], "the job that waits");
        eq(await p.getByRole("switch", { name: "nightly-tidy is on" }).getAttribute("aria-checked"), "true", "a job that is on");
        await p.click("text=release-notes"); await p.waitForTimeout(400);
        eq(await p.evaluate(() => [location.hash.includes("view=jobs"), location.hash.includes("open=release-notes"), [...document.querySelectorAll("aside")].some((a) => a.textContent!.includes("release-notes"))]), [true, true, true], "the job opens beside the list of jobs");
        await p.close();
      });
      await leg("the note on unreadable records and an error toast can both be read, at 1280 and at 375 wide", async () => {
        const p = await b.newPage({ viewport: { width: 1280, height: 900 } }); p.setDefaultTimeout(10_000);
        const say = "3 records on this Hub cannot be read, so the lists leave them out. Restore the database from a backup, or see loki control status.";
        await p.route("**/v1/unreadable", (r: { fulfill: (o: unknown) => Promise<void> }) => r.fulfill({ json: { sentence: say } }));
        await p.route("**/v1/jobs/x/off", (r: { fulfill: (o: unknown) => Promise<void> }) => r.fulfill({ status: 500, json: { error: "The job could not be turned off." } }));
        await p.goto(`${standIn.url}#work?view=jobs`); await p.waitForSelector("[data-testid=unreadable]");
        await p.getByRole("switch", { name: "nightly-tidy is on" }).click(); await p.waitForSelector("[data-testid=toast]");
        for (const width of [1280, 375]) {
          await p.setViewportSize({ width, height: width < 620 ? 812 : 900 }); await p.waitForTimeout(400);
          const at = await p.evaluate(() => {
            const seen = (q: string) => { const el = document.querySelector(q)!, r = el.getBoundingClientRect(), top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { in: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, top: el.contains(top), r }; };
            const n = seen("[data-testid=unreadable]"), t = seen("[data-testid=toast]");
            return [n.in && n.top, t.in && t.top, n.r.bottom <= t.r.top || t.r.bottom <= n.r.top];
          });
          eq(at, [true, true, true], `${width}: note seen, toast seen, apart`);
        }
        await p.close();
      });
      await leg("montrics: every column of the split is reachable at 375, 1024 and 1300 wide, inside the table's own box and with no sideways page scroll", async () => {
        const p = await open(`${F}#montrics`, 1300, "light", "[data-testid=montrics-split] td");
        for (const width of [1300, 1024, 375]) {
          await p.setViewportSize({ width, height: width < 620 ? 812 : 900 }); await p.waitForTimeout(400);
          const got = await p.evaluate(() => {
            const last = document.querySelector("[data-testid=montrics-split] thead th:last-child")!; last.scrollIntoView({ block: "center", inline: "nearest" });
            const r = last.getBoundingClientRect();
            return [document.querySelectorAll("[data-testid=montrics-split] thead th").length, last.textContent, r.right <= innerWidth + 1 && r.left >= 0, document.documentElement.scrollWidth <= innerWidth + 1];
          });
          eq(got, [8, "Spent", true, true], `${width} wide: columns, the last one in view, no page scroll`);
        }
        await p.close();
      });
      await leg("frame D2c: a folder with no remote is on the Repositories page, its own page holds its work, All work narrows to it, and nothing says Loki did not work there; a recorded repository with no run is listed too", async () => {
        const p = await open(`${W}#repo/plain-folder`, 1280, "light", "[data-testid=list-row]");
        const text = (): Promise<string> => p.evaluate(() => document.body.innerText);
        eq(await p.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-testid=list-row] .lk-row1-t")].map((x) => x.innerText)), ["Round the totals on the invoice page"], "its work");
        ok(!/has not worked|None seen yet|no work under|knows \(give/.test(await text()), "a denial"); eq(await p.evaluate(() => document.querySelectorAll(".lk-note.lk-bad").length), 0, "red text");
        await snap(p, "folder-1280-light"); await p.evaluate(() => { location.hash = "#work?repo=plain-folder"; });
        await p.waitForFunction(() => document.querySelectorAll("[data-testid=list-row]").length === 1 && document.body.innerText.includes("plain-folder")).catch(async () => { throw new Error("folder filter showed " + (await text()).slice(0, 300)); });
        await p.evaluate(() => { location.hash = "#repos"; }); await p.waitForFunction(() => document.querySelectorAll("[data-testid=list-row]").length === 3).catch(async () => { throw new Error("repository list showed " + (await text()).slice(0, 300)); });
        eq(await p.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-testid=list-row]")].map((r) => [r.querySelector<HTMLElement>(".lk-row1-t")!.innerText, r.getAttribute("href")]).sort()),
          [["Acme/Recorded", "#repo/Acme%2FRecorded"], ["acme/api", "#repo/acme%2Fapi"], ["plain-folder", "#repo/plain-folder"]], "each repository with its page"); await p.close();
      });
      await leg("974 plan: a line is changed on the goal's page, Loki plans again, and the new plan with its Go comes back to the page by itself", async () => {
        const p = await b.newPage({ viewport: { width: 1280, height: 900 } }), at = new Date().toISOString();
        p.setDefaultTimeout(60_000); // the poll waits twice as long as a slow answer took, so a busy machine makes it slower, never wrong
        const plan = (text: string, waiting: boolean) => ({ program_id: newer.GOAL, revision: waiting ? (text.includes("table") ? "a" : "b").repeat(64) : null, text: "Plan", lines: [{ id: "L1", text, state: "open" }], shown: waiting ? { at, on: "record", waits: true, until: new Date(Date.now() + 600_000).toISOString() } : null, waiting, how: ["go"] });
        let sent = 0, asked = 0, tried = 0;
        await p.route("**/v1/programs/*/plan*", async (r: any) => {
          if (r.request().method() === "POST") {
            eq(r.request().postDataJSON().revision, "a".repeat(64), "post pins the plan the operator edited");
            if (++tried === 1) return r.fulfill({ status: 409, json: { error: "The plan changed." } });
            sent++;
            return r.fulfill({ json: { ok: true, applies: "Loki plans again." } });
          }
          if (sent) asked++;
          return r.fulfill({ json: sent === 0 ? plan("The export is a table", true) : asked <= 2 ? plan("The export is a file", false) : plan("The export is a file", true) });
        });
        try {
          await p.goto(`${standIn.url}#goal/${newer.GOAL}`);
          await p.bringToFront(); // a hidden tab intentionally does not poll
          await p.waitForSelector("text=The export is a table");
          await p.click('button[aria-label^="Change line L1"]');
          await p.getByLabel("New words for L1").fill("The export is a file");
          await p.keyboard.press("Enter");
          await p.waitForSelector("text=The plan changed.");
          eq(await p.getByLabel("New words for L1").inputValue(), "The export is a file", "a refused change keeps the typed words");
          await p.getByLabel("New words for L1").press("Enter");
          await p.waitForSelector("text=Loki is planning again with your change.");
          await p.waitForSelector("text=The export is a file");
          ok(await p.locator('button:text-is("Go")').isVisible(), "the new plan has its Go");
          eq(sent, 1, "one change was sent");
        } finally { await p.close(); }
      });
      await leg("a refused Stop everything keeps the confirmation, a partial stop survives reload and a retry targets only that stop", async () => {
        const p = await open(`${W}#settings/runners`, 1280, "light", 'button[aria-label="More runner actions"]');
        const said = "The stop could not be written, so nothing was stopped.", missed = "A merge cancellation needs confirmation.";
        const stop = { id: "stp_1111111111111111", kind: "all", target: "*", by: "Alex", at: new Date().toISOString(), reason: "A bad deploy", lifted_at: null,
          reached: { gates: 1, items: 1, boxes: 0, not_reached: [missed], still_alive: [] } };
        const posts: unknown[] = [];
        try {
          await p.route("**/v1/stop", (r: any) => {
            if (r.request().method() !== "POST") return r.fulfill({ json: { stops: posts.length >= 2 ? [stop] : [] } });
            posts.push(r.request().postDataJSON());
            if (posts.length === 1) return r.fulfill({ status: 409, json: { error: said } });
            if (posts.length === 3) stop.reached.not_reached = [];
            return r.fulfill({ json: { stop } });
          });
          const menu = async () => { await p.click('button[aria-label="More runner actions"]'); await p.click('[role="menuitem"]:has-text("Stop everything")'); };
          await menu();
          await p.getByLabel("Why are you stopping everything?").fill(stop.reason);
          await p.getByLabel("Type stop everything to confirm").fill("stop everything");
          await p.click('button:text-is("Stop everything now")');
          await p.waitForSelector(`text=${said}`);
          eq(await p.getByLabel("Why are you stopping everything?").inputValue(), stop.reason, "refused");
          await p.click('button:text-is("Stop everything now")');
          await p.locator("dialog[open]").getByText(missed, { exact: true }).waitFor();
          await p.reload();
          await p.getByText(missed, { exact: true }).waitFor();
          await menu();
          await p.locator("dialog[open]").getByRole("button", { name: "Retry stop" }).click();
          await p.waitForFunction(() => !document.querySelector("dialog[open]"));
          await p.getByText(missed, { exact: true }).waitFor({ state: "hidden" });
          const body = { scope: "all", reason: stop.reason };
          eq(posts, [body, body, { ...body, retry_id: stop.id }], "one POST per press including the explicit retry");
        } finally { await p.close(); }
      });
      await leg("frame D13: j walks every piece of work, also past rows that share an address, and k walks back", async () => {
        const p = await open(`${W}#all?table=1`, 1280, "light", "tr[data-row]"), seen: string[][] = [];
        await p.waitForFunction(() => document.querySelectorAll("tr[data-row]").length === 6);
        const at = (): Promise<string[]> => p.evaluate(() => { const a = document.activeElement?.closest("tr[data-row]")?.querySelector('a[href^="#work/"]'); return a ? [a.textContent ?? "", decodeURIComponent(a.getAttribute("href")!)] : ["no row has the focus", ""]; });
        const step = async (key: string): Promise<void> => { await p.keyboard.press(key); seen.push(await at()); };
        for (let i = 0; i < 6; i++) await step("j");
        const down = ["Round the totals on the invoice page", "First part of one change", "Second part of one change", "Another piece of work", "Third part of one change", "The last piece of work"];
        eq(seen.map((x) => x[0]), down, "down, newest first");
        const at6 = seen.map((x) => x[1]!); // a piece with an issue is addressed by that issue in its own repository, so parts of one change no longer share an address
        eq([at6[0], at6.slice(1).every((x) => x.startsWith("#work/issue:scope-")), new Set(at6).size], ["#work/r-plain", true, 6], "each row's address"); seen.length = 0;
        for (let i = 0; i < 5; i++) await step("k");
        eq(seen.map((x) => x[0]), down.slice(0, 5).reverse(), "up"); await p.close();
      });
      await leg("frame D14: on a fresh page j steps into the list, and a table given only onOpen opens its row on click", async () => {
        const p = await open(`${W}#all?table=1`, 1280, "light", "tr[data-row]");
        const on = (): Promise<boolean> => p.evaluate(() => !!document.activeElement?.closest("tr[data-row]"));
        eq(await on(), false, "no row is focused on a fresh page");
        await p.keyboard.press("j"); eq(await on(), true, "j from outside the list");
        await p.evaluate(() => (document.activeElement as HTMLElement).blur()); await p.keyboard.press("?"); await p.waitForSelector("dialog[open]");
        await p.keyboard.press("j"); eq(await on(), false, "not while a dialog is open");
        await p.close();
        const q = await open(`${F}#montrics?open=${encodeURIComponent("/v1/montrics/rows?measure=delivered")}`, 1280, "light", "dialog[open] tbody tr[data-row].lk-go");
        await q.click("dialog[open] tbody tr[data-row] td:last-child"); await q.waitForSelector("dialog[open] tbody tr[data-row].is-open");
        await q.close();
      });
      await leg("goals H1b: with one goal waiting and one piece of work waiting, the badge, the line and the cards of Needs you all say two, and each card opens its own page", async () => {
        const p = await open(`${F}#home`, 1280, "light", "section[aria-label=\"Needs you\"] [data-testid=list-row]");
        eq([await badge(p), await p.evaluate(() => ({ rows: document.querySelectorAll("section[aria-label=\"Needs you\"] [data-testid=list-row]").length, text: document.querySelector("section[aria-label=\"Needs you\"] h2")!.textContent!.replace(/\s+/g, " ") }))], [2, { rows: 2, text: "Needs you 2" }], "count and rows");
        await snap(p, "needs-goal-1280-light"); await p.close();
      });
      await leg("overview: switch decisions and layouts, then inspect a goal without losing the workstream", async () => {
        const p = await open(`${F}#home`, 1280, "light", "[data-focus] h2");
        try {
          // the summary names the first decision and leads to the list of all of them
          const focus = p.locator("[data-focus] h2"), first = await focus.first().innerText();
          await p.locator("[data-needs-summary]").getByRole("button", { name: /^(Review question|Review details|Open decisions)/ }).click();
          await p.waitForFunction(() => location.hash.includes("flow=needs"));
          await p.goto(`${F}#home`);
          eq(await focus.first().innerText(), first, "the summary is the same on the way back");
          await p.getByRole("button", { name: "More on Home" }).click();
          await p.getByRole("menuitemradio", { name: "Metrics", exact: true }).click(); // the layout is chosen in the page's own menu; the nav has a Metrics link too
          await p.waitForSelector("[data-focus]", { state: "detached" });
          await p.getByRole("button", { name: "More on Home" }).click();
          await p.getByRole("menuitemradio", { name: "Focus", exact: true }).click();
          await p.waitForSelector("[data-focus] h2");
          await p.goto(`${F}#goal/${gid}`);
          await p.waitForSelector("[data-workstream]");
          await p.getByLabel("Hide workstream").click();
          eq(await p.locator("[data-workstream]").isVisible(), false, "expanded goal");
          await p.getByLabel("Show workstream").click();
          eq(await p.locator("[data-workstream]").isVisible(), true, "restored list");
        } finally { await p.close(); }
      });
      await leg("goals H1d: the pill's number, the line above the list and the rows agree on the goals and the pieces of work, and j and k keep the list on screen", async () => {
        const p = await open(`${F}#all?table=1`, 1280, "light", 'tr[data-row] a[href^="#goal/"]');
        await p.waitForFunction(() => document.querySelectorAll("tr[data-row]").length >= 4);
        eq(await p.evaluate(() => [...document.querySelectorAll("tr[data-row]")].map((x) => x.querySelector("a")?.getAttribute("href"))), [`#goal/${gid}?repo=acme%2Fapi`, "#goal/9f8e7d6c5b4a3921?repo=acme%2Fapi", "#work/issue%3Ascope-r1", "#work/issue%3Ascope-r2"], "two goal rows, two pieces of work");
        const at = (): Promise<string | null> => p.evaluate(() => document.activeElement?.closest("tr[data-row]")?.querySelector("a")?.getAttribute("href") ?? null), seen: (string | null)[] = [];
        for (const k of ["j", "j", "j", "k"]) { await p.keyboard.press(k); seen.push(await at()); }
        eq([seen, await p.evaluate(() => [location.hash, document.querySelectorAll("tr[data-row]").length])], [[`#goal/${gid}?repo=acme%2Fapi`, "#goal/9f8e7d6c5b4a3921?repo=acme%2Fapi", "#work/issue%3Ascope-r1", "#goal/9f8e7d6c5b4a3921?repo=acme%2Fapi"], ["#all?table=1", 4]], "j and k step through goals and work, the list stays");
        await p.keyboard.press("k"); await p.keyboard.press("Enter"); await p.waitForFunction((x: string) => location.hash.includes(x), gid); await p.close();
      });
      await leg("goals H1e: search and the label filter treat a goal row like any row: its words are searched, and a label other than Any label leaves it out", async () => {
        const p = await open(`${F}#all?table=1`, 1280, "light", 'tr[data-row]:has(a[href^="#goal/"])');
        await p.fill('input[type="search"]', "invoice"); await p.waitForFunction(() => document.querySelectorAll('tr[data-row] a[href^="#goal/"]').length === 1); // the goal's words; the work row is searched on the server, which this fixture does not do
        await p.fill('input[type="search"]', "zebra"); await p.waitForFunction(() => document.querySelectorAll('tr[data-row] a[href^="#goal/"]').length === 0); await p.fill('input[type="search"]', "");
        await p.waitForSelector('tr[data-row] a[href^="#goal/"]'); await p.goto(`${F}#work?table=1&proof=verified`); await p.waitForFunction(() => document.querySelectorAll('tr[data-row] a[href^="#goal/"]').length === 0);
        await p.goto(`${F}#work?table=1`); await p.waitForSelector('tr[data-row] a[href^="#goal/"]'); await p.close();
      });
      await leg("goals H2b: a long goal is a row with its words LONG GOAL in the list, the goal named, the words inside the row's box", async () => {
        const l = await open(`${F}#all?table=1`, 1280, "light", 'tr[data-row] a[href^="#goal/"]');
        eq(await l.evaluate(() => [...document.querySelectorAll('tr[data-row] a[href^="#goal/"]')].map((a) => [a.getAttribute("href"), a.textContent])), [[`#goal/${gid}?repo=acme%2Fapi`, "Add an invoice export."], ["#goal/9f8e7d6c5b4a3921?repo=acme%2Fapi", "Move the settings page to the new layout."]], "one row for each goal, in All work");
        await l.close();
      });
      await leg("goals H7b: a goals read that never answers holds nothing up: the work rows and the count draw, with no goal row and no error", async () => {
        const p = await open(`${S}#all?table=1`, 1280, "light", "tr[data-row]");
        /* the badge is GET /v1/needs, which counts the goal itself (2) */ eq([await badge(p), await p.evaluate(() => ({ rows: document.querySelectorAll("tr[data-row]").length, goals: document.querySelectorAll('tr[data-row] a[href^="#goal/"]').length, err: document.querySelectorAll(".lk-note.lk-bad").length }))], [2, { rows: 2, goals: 0, err: 0 }], "drawn without it"); await p.close();
      });
      await leg("frame D3b: at 375 px every table stacks with its column names and the page never scrolls sideways", async () => {
        const list = await open(`${W}#all?table=1`, 375, "light", "[data-testid=list-row]"); // the filters stay behind one button, so the first piece of work is on the first screen
        const top = await list.evaluate(() => document.querySelector("[data-testid=list-row]")!.getBoundingClientRect().top); ok(top < 350, `the first piece of work starts at ${top} px`);
        eq(await list.evaluate(() => document.querySelectorAll("table").length), 0, "a table on a phone"); await list.close();
        for (const [hash, ready] of [["#all", "[data-testid=list-row]"], ["#setup", "h1"], ["#montrics", "[data-testid=tile]"], ["#repo/acme%2Fapi", "[data-testid=list-row]"], ["#checks?show=all", "[data-testid=list-row]"]] as const) {
          const p = await open(`${F}${hash}`, 375, "light", ready); await p.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
          eq(await p.evaluate(() => [document.documentElement.scrollWidth - innerWidth, [...document.querySelectorAll<HTMLElement>(".lk-page,.lk-view,.lk-scroll")].filter((x) => x.scrollWidth > x.clientWidth + 1).map((x) => `${x.className} ${x.scrollWidth}>${x.clientWidth}`)]), [0, []], hash);
          await p.close();
        }
      });
      // Plant: Table.tsx draws the phone rows without the box (the way it was until 13.23.2): no .lk-pickrow, and this leg goes red.
      await leg("frame D19: on a phone a row of Work in Table view has a box beside its link; ticking it opens the bulk bar, which fits the phone, and Clear closes it", async () => {
        for (const hash of ["#all?table=1"]) {
          const p = await open(`${W}${hash}`, 375, "light", "[data-testid=list-row]");
          const box = p.locator('.lk-pickrow input[type="checkbox"]').first(); await box.check({ timeout: 5000 });
          await p.waitForSelector('[data-testid=bulk-bar]:has-text("1 selected")');
          eq(await p.evaluate(() => [document.querySelectorAll("[data-testid=list-row] input").length, document.documentElement.scrollWidth - innerWidth, [...document.querySelectorAll<HTMLElement>(".lk-bulk")].filter((x) => x.scrollWidth > x.clientWidth + 1).length]), [0, 0, 0], `${hash}: the box is outside the link, and nothing scrolls sideways`);
          await p.click('[data-testid=bulk-bar] button:text-is("Clear")'); await p.waitForFunction(() => !document.querySelector("[data-testid=bulk-bar]")); eq(await box.isChecked(), false, `${hash}: cleared`); await p.close();
        }
      });
      // Plant (seen red, then restored): the 414 px table of Settings Access as it is in 13.26.0.
      await leg("frame D3c: at 390 and 360 px every page opens and none scrolls sideways", async () => {
        const router = await import(join(ROOT, "packages/control-plane/ui/src/lib/router.ts"));
        const html = readFileSync(join(dist, "index.html"), "utf8");
        eq(["viewport-fit=cover", "user-scalable", "maximum-scale", 'rel="manifest"', 'name="theme-color"'].map((w) => html.includes(w)), [true, false, false, true, true], "index.html");
        const first = await open(`${W}#work`, 390, "light", "[data-testid=list-row]");
        const work = (await first.evaluate(() => document.querySelector('a[href^="#work/c"], [data-testid=list-row] a[href^="#work/"], a[data-testid=list-row][href^="#work/"]')?.getAttribute("href") ?? "")) as string;
        await first.close();
        ok(work, "no piece of work to open");
        const repo = "#repo/acme%2Fapi";
        const PHONE_PAGES: string[] = [
          `${F}#needs`,
          `${F}#work`,
          ...["queued", "running", "needs", "ready", "delivered", "history", "recurring"].map((t) => `${F}#work/${t}`),
          ...["", "/open", "/change", "/activity", "/proof"].map((t) => `${W}${work}${t}`),
          `${standIn.url}#goal/${newer.GOAL}`,
          `${F}#wide`,
          `${F}#repos`,
          `${F}${repo}`,
          ...["work", "issues", "checks", "delivery", "knowledge", "moves", "holes", "assessment", "book"].map((t) => `${F}${repo}/${t}`),
          `${F}#deploys`,
          `${F}#deploys/history`,
          `${F}#montrics`,
          `${F}#montrics?open=${encodeURIComponent(router.montricsRows("spent"))}`,
          ...["hub", "connections", "runners", "people", "access", "audit", "real", "start"].map((t) => `${F}#settings/${t}`),
          ...["#signin", "#setup", "#join/abc", "#link/abc", "#connect/ABCD-1234"].map((h) => `${F}${h}`),
        ];
        const wrong: string[] = [];
        for (const width of [390, 360]) {
          for (const url of PHONE_PAGES) {
            const at = `${width} ${url.slice(url.indexOf("#"))}`;
            const p = await b.newPage({ viewport: { width, height: width === 390 ? 844 : 740 }, hasTouch: true, reducedMotion: "reduce" });
            try {
              p.setDefaultTimeout(10_000);
              await p.goto(url);
              await p.waitForSelector("h1, h2");
              await p.waitForTimeout(300);
              const found = (await p.evaluate(() => {
                document.querySelectorAll("details").forEach((d) => { d.open = true; });
                const shown = (q: string) => [...document.querySelectorAll<HTMLElement>(q)].filter((x) => x.checkVisibility());
                const bad: string[] = [];
                if (document.documentElement.scrollWidth > innerWidth) bad.push(`the page scrolls ${document.documentElement.scrollWidth - innerWidth} px`);
                for (const x of shown(".lk-page,.lk-view,.lk-scroll")) if (x.scrollWidth > x.clientWidth + 1) bad.push(`${x.className} ${x.scrollWidth}>${x.clientWidth}`);
                for (const x of shown("input:not([type=checkbox]):not([type=radio]),select,textarea")) if (parseFloat(getComputedStyle(x).fontSize) < 16) bad.push(`${x.tagName} has a font under 16 px`);
                for (const x of shown("dialog[open],[role=dialog]")) if (x.getBoundingClientRect().height > innerHeight + 1) bad.push("a dialog is taller than the screen");
                return bad;
              })) as string[];
              wrong.push(...found.map((w) => `${at}: ${w}`));
            } catch (e) {
              wrong.push(`${at}: ${(e as Error).message.split("\n")[0]}`);
            } finally {
              await p.close();
            }
          }
        }
        eq(wrong, [], "phone pages");
      });
      await leg("frame D3d: at 390 px back and the panel's own button each close an opened row once, and it does not open again", async () => {
        const p = await open(`${F}#settings/real`, 390, "light", "button[data-testid=list-row]");
        const panel = p.locator("[data-testid=side-panel]");
        const seen: unknown[] = [];
        for (const shut of [() => p.goBack(), () => panel.getByRole("button", { name: "Back" }).click()]) {
          await p.locator("button[data-testid=list-row]").first().click();
          await panel.waitFor();
          await shut();
          await p.waitForTimeout(300);
          seen.push([await panel.count(), await p.evaluate(() => location.hash)]);
        }
        await p.close();
        eq(seen, [[0, "#settings/real"], [0, "#settings/real"]], "the panel and the address after each close");
      });
      await leg("Live removes an old deploy decision while refreshing and after a newer access refusal", async () => {
        const p = await b.newPage({ viewport: { width: 375, height: 820 } });
        const repo = "github.com/acme/held-app", target = "orders", environment = "staging", commit = "a".repeat(40);
        const deploy = "ship-20261222T100000Z-aabbcc", at = "2026-12-22T10:00:00.000Z";
        const allowed = { can_decide: true, repos: [{ repo, history: [], environments: [
          { target, environment, commit, state: "held", healthy: false, url: null, at, deploy, verified: true, rehearsal: false, database: null },
        ] }] };
        let response: "allow" | "delay" | "deny" = "allow";
        let release!: () => void, captured!: () => void, finished!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        const inFlight = new Promise<void>(resolve => { captured = resolve; });
        const delivered = new Promise<void>(resolve => { finished = resolve; });
        try {
          await p.route("**/v1/ship/history", async route => {
            if (response === "delay") { captured(); await pending; await route.fulfill({ json: allowed }); finished(); return; }
            await route.fulfill(response === "allow" ? { json: allowed } : { status: 403, json: {} });
          });
          await p.goto(`${standIn.url}#live?${new URLSearchParams({ repo, open: `${repo}|${target}`, at: environment })}`);
          const decision = p.getByRole("button", { name: "Accept this build" });
          await decision.waitFor();
          await decision.press("Enter");
          await p.getByRole("textbox", { name: "Reason" }).fill("Typed before leaving the tab");
          await p.evaluate(() => window.dispatchEvent(new Event("focus")));
          await p.waitForTimeout(500);
          eq(await p.getByRole("textbox", { name: "Reason" }).inputValue(), "Typed before leaving the tab", "a re-read on return keeps the typed reason");
          response = "delay";
          await p.evaluate(() => window.dispatchEvent(new Event("focus")));
          await inFlight;
          // the rows stay while they are read again, and nothing can be decided from them
          await p.locator("fieldset[disabled] [data-testid=decide]").waitFor();
          eq([await decision.isDisabled(), await p.getByRole("textbox", { name: "Reason" }).isDisabled()], [true, true], "a decision control works on an old read");
          response = "deny";
          await p.evaluate(() => window.dispatchEvent(new Event("loki-hub-changed")));
          await p.getByText("The Hub could not confirm access to deployment history", { exact: true }).waitFor();
          release();
          await delivered;
          await p.getByRole("button", { name: "Check access again" }).press("Enter");
          await p.getByText("The Hub could not confirm access to deployment history", { exact: true }).waitFor();
          eq(await decision.count(), 0, "a delayed successful read cannot restore the old rollout decision");
        } finally { release(); await p.close(); }
      });
      await leg("Live distinguishes an unconfirmed GitOps push from a Git commit and pins a held decision", async () => {
        const p = await b.newPage({ viewport: { width: 375, height: 820 } });
        const repo = "github.com/acme/gitops-app", target = "orders", environment = "staging", build = "a".repeat(40);
        const partial = "b".repeat(40), confirmed = "c".repeat(40);
        const first = "ship-20261222T100000Z-aabbcc", final = "ship-20261222T110000Z-ddeeff", replacement = "ship-20261222T120000Z-aabbff";
        const at = "2026-12-22T11:00:00.000Z";
        const reportId = "ship-20261222T111000Z-ccddee", reportedAt = "2026-12-22T11:10:00.000Z";
        let held = false, replaced = false, posted: unknown, rollback: unknown, submissions = 0;
        let report: "started" | "accepted" | "legacy" | "mismatch" | "observed" | null = null;
        let controllerRequired = false, heldObservation: "expiring" | "fresh" | null = null;
        try {
          await p.clock.install({ time: new Date("2026-12-22T11:12:00.000Z") });
          await p.route("**/v1/ship/history", route => {
            const deploy = replaced ? replacement : held ? final : first;
            const reported = !!report && report !== "started", observed = report === "observed" || report === "mismatch";
            const live = replaced || report === "legacy" || observed;
            return route.fulfill({ json: { can_decide: true, repos: [{ repo, history: [{
              id: deploy, kind: "deploy", target, environment, commit: build, at, by: "owner", trusted: true,
              data: { end: replaced ? "accepted" : held ? "held" : "started", provider: replaced ? "kubernetes" : "gitops" },
              gitops: replaced ? undefined : held ? { state: "confirmed", commit: confirmed, build,
                ...(reported ? { reported: { by: "Dana", at: reportedAt } } : {}) } : { state: "attempted", commit: partial },
            }, ...(report ? [{ id: reportId, kind: "accept", target, environment, commit: build, at: reportedAt, by: "Dana",
              trusted: true, data: { end: reported ? "accepted" : "started", provider: "gitops", accepts: final,
                ...(reported ? { operator_reported_configuration: report === "mismatch" ? partial : confirmed } : {}) } }] : [])],
            environments: [{ target, environment, commit: live || (held && !report) ? build : null,
              state: live ? "live" : held && !report ? "held" : "unknown",
              healthy: live, url: null, at, deploy, verified: true, rehearsal: false, database: null,
              ...(submissions === 3 ? { application_hold: "authority_changed" } : {}),
              ...(!replaced ? { gitops: true, controller_required: controllerRequired,
                ...(report === "legacy" ? {} : { controller_verified: observed || (!!heldObservation && !report) }),
                ...(heldObservation === "expiring" && !report ?
                  { controller_observed_at: "2026-12-22T11:07:30.000Z", controller_valid_until: "2026-12-22T11:12:30.000Z" } :
                  observed || (heldObservation === "fresh" && !report) ?
                    { controller_observed_at: "2026-12-22T11:11:00.000Z", controller_valid_until: "2026-12-22T11:16:00.000Z" } : {}) } : {}) }],
              door: [{ target, open: null, actions: [{ id: "take_back", label: "Take back staging", method: "POST", path: "/v1/ship/rollback",
                body: { repo, target, environment, expected_deploy: deploy }, ask: [{ name: "reason", label: "Reason", required: true }] }] }],
            }] } });
          });
          await p.route("**/v1/ship/rollback", async route => {
            rollback = route.request().postDataJSON();
            await route.fulfill({ status: 409, json: { error: "Review current deployment.", code: "move_changed" } });
          });
          await p.route("**/v1/ship/accept", async route => {
            posted = route.request().postDataJSON();
            submissions++;
            await route.fulfill({ status: 409, json: submissions === 1 ?
              { error: "Refresh the original GitOps move.", code: "move_changed" } : submissions === 2 ?
              { error: "The reversal stopped before writing.", code: "migration_not_attempted" } : submissions === 3 ?
              { error: "Application acceptance remains held.", code: "migration_application_held", expected_deploy: final,
                result_deploy: reportId, application_hold: "authority_changed" } :
              { error: "The migration reversal is unconfirmed.", code: "migration_unconfirmed" } });
          });
          await p.goto(`${standIn.url}#live?${new URLSearchParams({ repo, open: `${repo}|${target}`, at: environment })}`);
          const place = p.getByTestId("place").filter({ has: p.getByRole("heading", { name: "Staging", exact: true }) });
          const accept = place.getByRole("button", { name: "Accept this build" });
          const facts = place.getByRole("region", { name: "GitOps configuration" });
          await facts.getByText(partial, { exact: true }).waitFor();
          eq(await accept.count(), 0, "an attempted revision offers no acceptance action");
          held = true;
          await p.evaluate(() => window.dispatchEvent(new Event("loki-hub-changed")));
          await facts.getByText(confirmed, { exact: true }).waitFor();
          await facts.getByText("The applied configuration and serving image are unconfirmed.", { exact: false }).waitFor();
          await place.getByText(final, { exact: true }).waitFor();
          await accept.waitFor();
          controllerRequired = true;
          await p.evaluate(() => window.dispatchEvent(new Event("loki-hub-changed")));
          const controllerHelp = place.getByRole("region", { name: "Controller report required" });
          await controllerHelp.getByText("A fresh signed controller report is required for this move.", { exact: false }).waitFor();
          eq(await accept.count(), 0, "a recorded Git commit alone cannot accept a controller-pinned move");
          await controllerHelp.getByText("Request and import the controller report").press("Enter");
          await controllerHelp.getByText(`loki deploy controller request --target orders --environment staging --expected-deploy ${final}`, { exact: true }).waitFor();
          await controllerHelp.getByText(`loki deploy controller import observation.json --target orders --environment staging --expected-deploy ${final}`, { exact: true }).waitFor();
          heldObservation = "expiring";
          await controllerHelp.getByRole("button", { name: "Refresh controller evidence" }).press("Enter");
          await accept.waitFor();
          await accept.press("Enter");
          await place.getByRole("textbox", { name: "Reason" }).fill("Checked " + confirmed);
          await p.clock.fastForward(31_000);
          await controllerHelp.waitFor();
          eq([await accept.count(), await place.getByRole("textbox", { name: "Reason" }).count(), submissions],
            [0, 0, 0], "expiration closes the held acceptance form without sending it");
          heldObservation = "fresh";
          await p.evaluate(() => window.dispatchEvent(new Event("loki-hub-changed")));
          await facts.getByText("A signed controller report matched the applied configuration", { exact: false }).waitFor();
          await accept.waitFor();
          await place.getByRole("button", { name: "Take back", exact: true }).press("Enter");
          await place.getByRole("textbox", { name: "Reason" }).fill("Review staged order");
          await place.getByRole("button", { name: "Take back in staging", exact: true }).press("Enter");
          await place.getByText("Review current deployment. Reload the page to see where it stands.", { exact: true }).waitFor();
          eq(rollback, { repo, target, environment, expected_deploy: final, reason: "Review staged order" },
            "the held take-back carries the original deployment pin");
          await accept.press("Enter");
          const reason = place.getByRole("textbox", { name: "Reason" });
          const submit = place.getByRole("button", { name: "Accept", exact: true });
          await reason.fill(`Checked configuration ${confirmed.slice(0, 12)}`);
          eq(await submit.isEnabled(), false, "a shortened commit cannot confirm this configuration");
          await reason.fill(`Checked applied configuration ${confirmed} and the serving image`);
          await submit.press("Enter");
          await place.getByText("Refresh the original GitOps move. Reload the page to see where it stands.", { exact: true }).waitFor();
          eq(posted, { repo, target, environment, expected_deploy: final,
            reason: `Checked applied configuration ${confirmed} and the serving image`, gitops_move: final }, "the owner action carries the exact original move");
          await submit.press("Enter");
          await place.getByText("The reversal stopped before writing. Reload the page to see where it stands.", { exact: true }).waitFor();
          await submit.click({ trial: true }); // off until the read that follows the refusal is answered
          await submit.press("Enter");
          await place.getByText("The pending migrations were reversed.", { exact: false }).waitFor();
          eq(await submit.count(), 0, "a proven held application closes the previous acceptance and asks for a new decision");
          await accept.click({ trial: true });
          await accept.press("Enter");
          await reason.fill(`Fresh review of the applied configuration ${confirmed}`);
          await submit.press("Enter");
          const hold = place.getByText("The previous decision is unconfirmed.", { exact: false });
          await hold.waitFor();
          await place.getByText("Ask the database operator to review the original database", { exact: false }).waitFor();
          eq(await hold.evaluate(el => el === document.activeElement), true, "the uncertain result receives keyboard focus");
          const refreshEvidence = place.getByRole("button", { name: "Refresh original decision evidence" });
          await refreshEvidence.press("Enter");
          await hold.waitFor();
          await p.reload();
          await hold.waitFor();
          eq([await accept.count(), await place.getByRole("button", { name: "Take back", exact: true }).count(), submissions],
            [0, 0, 4], "readback and reload keep the original hold without replay or another action");
          const fields = await p.evaluate(() => Object.entries(sessionStorage).filter(([key]) => key.startsWith("loki.deploy-decision.v1.")));
          eq(fields.length, 1, "exactly one pending decision is retained");
          eq([/^loki\.deploy-decision\.v1\.[a-f0-9]{64}$/.test(fields[0]![0]), fields[0]![1]], [true, "pending"],
            "the pending browser record contains only an opaque scoped key");
          report = "started";
          await p.reload();
          await place.getByText("Record of this place (2)").click();
          await place.getByText("Acceptance unfinished", { exact: true }).waitFor();
          eq(await place.getByText("Accepted by a person", { exact: true }).count(), 0, "unfinished reversal is never accepted");
          for (const outcome of ["accepted", "legacy"] as const) {
            report = outcome;
            await p.reload();
            const link = place.getByRole("link", { name: "Review signed operator report " + reportId });
            await link.waitFor();
            await facts.getByText("Dana signed an operator report", { exact: false }).waitFor();
            await place.getByText("Controller state is unconfirmed.", { exact: false }).first().waitFor();
            eq([await place.getByTestId("deploy-mark").getAttribute("data-mark"), await accept.count(),
              await place.getByText("had a VERIFIED receipt", { exact: false }).count(), submissions],
              ["Unknown", 0, 0, 4], "operator report stays distinct from controller observation and cannot resend a request");
            await link.press("Enter");
            await p.getByRole("region", { name: "Selected history record" }).getByText("Operator report", { exact: true }).waitFor();
            await p.goBack();
            await hold.waitFor();
          }
          report = "mismatch";
          await p.reload();
          await place.getByText("Controller state is unconfirmed.", { exact: false }).first().waitFor();
          eq(await place.getByRole("link", { name: /Review signed operator report/ }).count(), 0,
            "a controller observation for a different operator report earns no live status");
          report = "observed";
          await p.reload();
          await place.getByText("Controller observed at ", { exact: false }).waitFor();
          eq(await place.getByTestId("deploy-mark").getAttribute("data-mark"), "Live", "the Hub confirms this operator report and controller window");
          await p.clock.fastForward(301_000);
          await place.getByText("Controller state is unconfirmed.", { exact: false }).first().waitFor();
          eq([await place.getByTestId("deploy-mark").getAttribute("data-mark"), await accept.count(), submissions],
            ["Unknown", 0, 4], "the open panel drops expired evidence without sending a decision");
          await hold.waitFor();
          report = null;
          replaced = true;
          await refreshEvidence.press("Enter");
          const door = p.getByRole("region", { name: "Moves" });
          const reviewUrl = (expected_deploy: string) => `${standIn.url}#live?${new URLSearchParams({ repo, open: `${repo}|${target}`, at: environment, expected_deploy })}`;
          await door.getByRole("button", { name: "Take back staging" }).waitFor();
          for (const link of [reviewUrl(final), reviewUrl(replacement) + "&expected_deploy=" + replacement]) {
            await p.goto(link);
            await p.getByText("Deployment review unavailable", { exact: true }).waitFor();
            eq([await door.count(), await accept.count(), submissions], [0, 0, 4], "a stale or ambiguous link cannot act on the replacement");
          }
          await p.goto(reviewUrl(replacement));
          await door.getByRole("button", { name: "Take back staging" }).press("Enter");
          await door.getByRole("textbox", { name: "Reason" }).fill("Review replacement");
          await door.locator("form").getByRole("button", { name: "Take back staging" }).press("Enter");
          await door.getByText("Review current deployment. Reload the page to see where it stands.", { exact: true }).waitFor();
          eq(rollback, { repo, target, environment, expected_deploy: replacement, reason: "Review replacement" },
            "the app door carries the currently displayed deployment pin");
          await p.reload();
          await p.evaluate(() => {
            const set = Storage.prototype.setItem;
            Storage.prototype.setItem = function (key, value) {
              if (this === sessionStorage && key.startsWith("loki.deploy-decision.v1.")) throw new Error("Storage denied");
              return set.call(this, key, value);
            };
          });
          await door.getByRole("button", { name: "Take back staging" }).press("Enter");
          await door.getByRole("textbox", { name: "Reason" }).fill("Blocked browser storage");
          await door.locator("form").getByRole("button", { name: "Take back staging" }).press("Enter");
          await door.getByText("Decision controls are unavailable.", { exact: false }).waitFor();
          eq([await door.getByRole("button", { name: "Take back staging" }).count(), rollback],
            [0, { repo, target, environment, expected_deploy: replacement, reason: "Review replacement" }],
            "blocked storage prevents dispatch and then removes the action");
          let incomplete = 0;
          await p.route("**/v1/ship/rollback", route => {
            incomplete++;
            return route.fulfill({ status: 200, json: { ok: true, say: "The command returned." } });
          });
          await p.reload();
          await door.getByRole("button", { name: "Take back staging" }).press("Enter");
          await door.getByRole("textbox", { name: "Reason" }).fill("Review after storage recovery");
          await door.locator("form").getByRole("button", { name: "Take back staging" }).press("Enter");
          const uncertain = door.getByText("The previous decision is unconfirmed.", { exact: false });
          await uncertain.waitFor();
          await p.reload();
          await uncertain.waitFor();
          eq([incomplete, await door.getByRole("button", { name: "Take back staging" }).count()], [1, 0],
            "an incomplete success reply preserves the scoped hold without a second dispatch");
        } finally { await p.close(); }
      });
      await leg("Live exposes only the current migration reversal and holds deployment controls", async () => {
        const p = await b.newPage();
        const repo = "github.com/acme/migrations", target = "web", environment = "staging";
        const deployment = "ship-20261221T090001Z-aaaabb", acceptance = "ship-20261221T090002Z-aaaacc";
        const migration = "ship-20261221T090000Z-aaaaaa", at = "2026-12-21T09:00:00.000Z", commit = "a".repeat(40);
        const reviewId = "ship-20261221T090003Z-aaaadd";
        let unchanged = false, safe = false, direct = false, reviewed = false, missing = false, owner = true, automatic = false;
        let interrupted = false, reconciled = false, gitopsInterruption = false;
        try {
          // The status of the read before is still drawn when Refresh is pressed: a press is made on an enabled button and its own read is waited
          // for, so the answer changes under the next step only, and no press lands on a button that is still reading.
          const refresh = async (panel: any): Promise<void> => {
            const button = panel.getByRole("button", { name: "Refresh reversal evidence" }), read = p.waitForResponse((r) => r.url().endsWith("/v1/ship/history"));
            await button.click({ trial: true });
            await button.press("Enter");
            await read;
          };
          await p.route("**/v1/ship/history", route => route.fulfill({ json: { can_decide: owner, repos: [{
            repo, history: [{ id: deployment, target, environment, commit: automatic ? "b".repeat(40) : commit, at,
              kind: automatic || gitopsInterruption ? "deploy" : "rollback", trusted: true,
              data: gitopsInterruption ? { end: "held", rehearsal: false, provider: "gitops" } :
                automatic ? { end: "held", rehearsal: true, provider: "rehearsal", decision: { action: "roll_back" },
                rolled_back: { to: commit, ...(interrupted ?
                  { data: { blocked_before_write: true, waits: [deployment] } } :
                  { automatic_previous_deploy: migration, data: { failed_migration_deploy: deployment } }) } } :
                { end: "held", rolled_back_deploy: migration, rolled_back: { to: commit }, rehearsal: direct, ...(direct ? { provider: "rehearsal" } : {}) } },
              ...(interrupted ? [{ id: acceptance, kind: "accept", target, environment, commit, at, trusted: true,
                data: { end: "started", accepts: deployment, provider: gitopsInterruption ? "gitops" : "rehearsal", rehearsal: !gitopsInterruption } }] : []),
              ...(reviewed ? [{ id: reviewId, target, environment, commit, at, by: "Lee", kind: "migration_review", trusted: true,
                data: { observation: "matches_before", expected_deploy: deployment, migration_deploy: automatic ? deployment : migration,
                  ...(automatic ? { automatic: true } : {}), acceptance: null } }] : [])],
            environments: [{ target, environment, deploy: deployment, state: "held", commit, at, rehearsal: direct && !gitopsInterruption,
              ...(gitopsInterruption ? { gitops: true } : {}),
              ...(missing ? { reversal_unconfirmed: true } : reconciled ? { application_hold: "reversal_reconciled" } :
                interrupted ? { interrupted_reversal: { deployment: unchanged && !automatic ? migration : deployment, acceptance,
                  migration: automatic && !unchanged ? deployment : migration, ...(automatic ? { automatic: true } : {}) } } :
                reviewed ? { reversal_review_id: reviewId } : safe ? { reversal_blocked_before_write: true } :
                { pending_reversal: { deployment: unchanged ? migration : deployment, acceptance: direct ? null : acceptance,
                  migration: automatic ? deployment : migration, ...(automatic ? { automatic: true } : {}) } }) }],
          }] } }));
          await p.goto(`${standIn.url}#live?${new URLSearchParams({ repo, open: `${repo}|${target}`, at: environment })}`);
          const warning = p.getByRole("region", { name: "Unconfirmed migration reversal" });
          await warning.getByRole("status").waitFor();
          await warning.getByText(acceptance, { exact: true }).waitFor();
          await warning.getByText(migration, { exact: true }).waitFor();
          eq(await p.getByRole("button", { name: /Accept this build|Take back/ }).count(), 0, "the original uncertain reversal has no generic decision controls");
          unchanged = true;
          await refresh(warning);
          await warning.getByText(acceptance, { exact: true }).waitFor({ state: "detached" });
          await warning.getByRole("status").waitFor();
          eq(await warning.getByText(acceptance, { exact: true }).count(), 0, "a mismatched move cannot expose another acceptance");
          unchanged = false;
          direct = true;
          await refresh(warning);
          await warning.getByText("loki deploy reconcile-data", { exact: true }).waitFor();
          await warning.getByText(migration, { exact: true }).waitFor();
          eq([await warning.getByText(acceptance, { exact: true }).count(),
            await p.getByRole("button", { name: /Accept this build|Take back/ }).count()], [0, 0],
            "a direct SQLite rehearsal names the two original IDs and offers no write");
          reviewed = true;
          const observation = p.getByRole("region", { name: "Reviewed migration reversal" });
          await refresh(warning);
          await observation.getByText(`loki deploy accept --target web --environment staging --expected-deploy ${deployment} --by NAME --reason TEXT`, { exact: true }).waitFor();
          eq(await p.getByRole("button", { name: /Accept this build|Take back/ }).count(), 0, "the review remains read-only");
          owner = false;
          await refresh(observation);
          await observation.getByText("Ask the local operator", { exact: false }).waitFor();
          eq(await observation.getByText("loki deploy accept", { exact: false }).count(), 0, "a viewer has no operator instruction");
          await observation.getByRole("link", { name: "Review database observation " + reviewId }).click();
          const selected = p.getByRole("region", { name: "Selected history record" });
          await selected.getByRole("heading", { name: "Recorded database review in staging" }).waitFor();
          await selected.getByText(`Recorded by Lee for rollback ${deployment}, migration ${migration}`, { exact: false }).waitFor();
          direct = false;
          owner = true;
          missing = true;
          await p.goto(`${standIn.url}#live?${new URLSearchParams({ repo, open: `${repo}|${target}`, at: environment })}`);
          await p.reload();
          await warning.getByRole("status").waitFor();
          eq([await warning.getByText(migration, { exact: true }).count(), await observation.count(),
            await p.getByRole("button", { name: /Accept this build|Take back/ }).count()], [0, 0, 0],
            "missing current evidence withholds actionable pins despite historical review");
          reviewed = false;
          missing = false;
          safe = true;
          await refresh(warning);
          await p.getByText("The pending reversal stopped before that step wrote data.", { exact: false }).waitFor();
          eq(await warning.count(), 0, "a confirmed pre-write refusal stays distinct from an uncertain reversal");
          safe = false;
          direct = interrupted = true;
          await p.reload();
          const interruption = p.getByRole("region", { name: "Interrupted migration reversal" });
          const reviewCommand = interruption.getByText(`loki deploy reconcile-data --target web --environment staging --expected-deploy ${deployment} --migration-deploy ${migration} --acceptance ${acceptance} --by NAME --reason TEXT`, { exact: true });
          await reviewCommand.waitFor();
          await interruption.getByText("This command reads the retained receipts in order.", { exact: false }).waitFor();
          eq(await p.getByRole("button", { name: /Accept this build|Take back/ }).count(), 0, "interrupted acceptance only offers readback");
          gitopsInterruption = true;
          await p.reload();
          await reviewCommand.waitFor();
          eq(await interruption.getByText("SQLite", { exact: false }).count(), 0, "GitOps reads retained migration receipts without requiring SQLite");
          gitopsInterruption = false;
          automatic = true;
          await p.reload();
          await interruption.getByText(`loki deploy reconcile-data --target web --environment staging --expected-deploy ${deployment} --automatic --acceptance ${acceptance} --by NAME --reason TEXT`, { exact: true }).waitFor();
          eq(await reviewCommand.count(), 0, "the exact guarded deployment supplies its own migration ID");
          unchanged = true;
          await refresh(interruption);
          await interruption.waitFor({ state: "detached" });
          await warning.getByRole("status").waitFor();
          eq(await interruption.count(), 0, "a mismatched automatic migration offers no CLI review");
          unchanged = false;
          automatic = false;
          owner = false;
          await refresh(warning);
          await warning.getByRole("status").waitFor();
          eq(await interruption.count(), 0, "a viewer receives no CLI review action even if pins appeared in the response");
          owner = true;
          interrupted = false;
          gitopsInterruption = false;
          reconciled = true;
          await refresh(warning);
          await p.getByText("The signed migration step receipts were confirmed.", { exact: false }).waitFor();
          eq(await interruption.count(), 0, "receipt readback and later application approval stay separate");
          reconciled = false;
          direct = automatic = true;
          await p.reload();
          await warning.getByText("loki deploy reconcile-data --automatic", { exact: true }).waitFor();
          eq([await warning.getByText(deployment, { exact: true }).count(), await warning.getByText(migration, { exact: true }).count()],
            [1, 0], "automatic compensation has a single reviewed ID");
          reviewed = true;
          await refresh(warning);
          await observation.getByRole("link", { name: "Review database observation " + reviewId }).waitFor();
          await observation.getByText("The deployment remains held.", { exact: false }).waitFor();
          eq(await p.getByRole("button", { name: /Accept this build|Take back/ }).count(), 0,
            "the automatic database readback leaves application decisions separate");
        } finally { await p.close(); }
      });
      await leg("A pinned rollback acknowledgment survives refreshed deployment history", async () => {
        const p = await b.newPage();
        const repo = "github.com/acme/orders", target = "web", environment = "staging";
        const expected_deploy = "ship-20261221T090001Z-aaaabb", result_deploy = "ship-20261221T090002Z-aaaacc";
        const at = "2026-12-21T09:00:00.000Z", commit = "a".repeat(40);
        let calls = 0, wrongLink = true;
        try {
          await p.route("**/v1/ship/history", route => route.fulfill({ json: { can_decide: true, repos: [{
            repo, environments: [{ target, environment, deploy: calls ? result_deploy : expected_deploy,
              state: calls ? "held" : "live", healthy: !calls, commit, at }],
            history: [{ id: expected_deploy, target, environment, commit, at, kind: "deploy", trusted: true, data: { end: "accepted" } },
              ...(calls ? [{ id: result_deploy, target, environment, commit, at, kind: "rollback", trusted: true,
                data: { end: "held", rolled_back_deploy: wrongLink ? result_deploy : expected_deploy } }] : [])],
            door: [{ target, actions: [{ id: "take_back", label: "Take back staging", method: "POST", path: "/v1/ship/rollback",
              body: { repo, target, environment, expected_deploy }, ask: [{ name: "reason", label: "Reason", required: true }] }] }],
          }] } }));
          await p.route("**/v1/ship/rollback", route => {
            calls++;
            return route.fulfill({ json: { ok: true, waits: true, expected_deploy, result_deploy,
              say: "The rollback is recorded and waits for review." } });
          });
          const reviewAddress = `${standIn.url}#live?${new URLSearchParams({ repo, open: `${repo}|${target}`, at: environment, expected_deploy })}`;
          await p.goto(reviewAddress);
          const moves = p.getByRole("region", { name: "Moves" });
          await moves.getByRole("button", { name: "Take back staging" }).press("Enter");
          await moves.getByRole("textbox", { name: "Reason" }).fill("This review is about to close.");
          await p.evaluate(() => {
            const original = SubtleCrypto.prototype.digest;
            SubtleCrypto.prototype.digest = async function (...args) {
              SubtleCrypto.prototype.digest = original;
              await new Promise<void>(resolve => {
                window.addEventListener("release-decision-digest", () => resolve(), { once: true });
                document.documentElement.dataset.decisionDigest = "pending";
              });
              try { return await original.apply(this, args); }
              finally { document.documentElement.dataset.decisionDigest = "done"; }
            };
          });
          await moves.locator("form").getByRole("button", { name: "Take back staging" }).press("Enter");
          await p.locator("html[data-decision-digest=pending]").waitFor();
          await p.evaluate(() => {
            location.hash = "#live/history";
            window.dispatchEvent(new Event("release-decision-digest"));
          });
          await p.locator("html[data-decision-digest=done]").waitFor();
          await moves.waitFor({ state: "hidden" });
          eq(calls, 0, "a route change while reserving cannot dispatch a rollback");
          await p.goto(reviewAddress);
          await moves.getByRole("button", { name: "Take back staging" }).press("Enter");
          await moves.getByRole("textbox", { name: "Reason" }).fill("Review the earlier build.");
          await moves.locator("form").getByRole("button", { name: "Take back staging" }).press("Enter");
          await p.getByText("Original deployment is no longer selected", { exact: true }).waitFor();
          const acknowledgment = p.getByLabel("Recorded deployment decision");
          await acknowledgment.getByRole("status").getByText("The rollback is recorded and waits for review.").waitFor();
          eq([await acknowledgment.evaluate(el => el === document.activeElement),
            await acknowledgment.getByRole("link").count(), calls], [true, 0, 1], "a mismatched history link does not become an action");
          wrongLink = false;
          await p.evaluate(() => window.dispatchEvent(new Event("loki-hub-changed")));
          await acknowledgment.getByRole("link", { name: "Review the recorded rollback" }).press("Enter");
          await p.getByRole("region", { name: "Selected history record" }).waitFor();
          eq([await p.getByRole("button", { name: "Accept this build" }).count(), calls], [0, 1], "the result link only opens signed history");
        } finally { await p.close(); }
      });
      await leg("payment incident History pins the deployment, revision and team disposition on a phone", async () => {
        const p = await b.newPage({ viewport: { width: 375, height: 820 } });
        const publicRepo = "github.com/acme/payments", env = "staging", target = "orders", sha = "a".repeat(40);
        let repo = publicRepo, incidentRepo: string | undefined;
        const original = "ship-20261221T100000Z-aaaaaa", replacement = "ship-20261222T100000Z-bbbbbb", preview = "ship-20261222T100000Z-cccccc";
        const opened = "2026-12-21T12:00:00.000Z", recovered = "2026-12-22T12:00:00.000Z";
        const first = "a".repeat(64), second = "b".repeat(64), third = "d".repeat(64), neighbor = "e".repeat(64);
        const entries = [original, replacement, preview].map((id, i) => ({ id, kind: "deploy", target, environment: i === 2 ? "preview" : env, commit: sha,
          at: i ? "2026-12-22T10:00:00.000Z" : "2026-12-21T10:00:00.000Z", by: "owner", trusted: true,
          data: { end: "accepted", rehearsal: false, verified: true } }));
        const incidentUrl = (id: string) => `${standIn.url}#live/history?${new URLSearchParams({ repo, open: `app:${repo}|${original}`,
          at: env, incident: id, ...(incidentRepo ? { incident_repo: incidentRepo } : {}) })}`;
        let refused = false, previewCurrent = true, wrongHost = false, incidentReads = 0;
        try {
          await p.route(/\/v1\/ship\/history(?:\?|$)/, route => route.fulfill({ json: { can_decide: false, repos: [{ repo,
            history: entries.map(row => ({ ...row, incident_repo: incidentRepo })), environments: [{
            target, environment: env, commit: sha, state: "live", healthy: true, url: null, at: entries[1]!.at, deploy: replacement, verified: true,
            rehearsal: false, database: null }, { target, environment: "preview", commit: sha, state: "live", healthy: true, url: null,
            at: entries[2]!.at, deploy: previewCurrent ? preview : "ship-20261222T100100Z-dddddd", verified: true, rehearsal: false, database: null }] }] } }));
          await p.route(/\/v1\/ship\/incidents\?/, route => {
            incidentReads++;
            return route.fulfill(refused ? { status: 403, json: {} } : { json: {
            repo: wrongHost ? publicRepo : new URL(route.request().url()).searchParams.get("repo") === (incidentRepo ?? repo) ?
              (incidentRepo ?? repo) : null, incidents: [
            { id: first, deploy_id: original, target, environment: env, release: sha, opened, team: "billing", orders: ["c".repeat(64)],
              acknowledged_at: "2026-12-21T12:05:00.000Z", escalated_at: "2026-12-21T12:03:00.000Z", overdue: false },
            { id: second, deploy_id: replacement, target, environment: env, release: sha, opened: "2026-12-22T11:00:00.000Z", team: "billing", recovered_at: recovered },
            { id: third, deploy_id: preview, target, environment: "preview", release: sha, opened: "2026-12-22T11:00:00.000Z", team: "billing" },
            { id: neighbor, deploy_id: original, target, environment: env, release: sha, opened, team: "billing" },
          ] } });
          });
          await p.goto(`${standIn.url}#live?${new URLSearchParams({ repo, open: `${repo}|${target}`, at: env })}`);
          const live = p.getByRole("link", { name: "Payment incidents for this deployment" });
          await live.waitFor();
          ok((await live.getAttribute("href"))?.includes(replacement), "Live links only to the current signed deployment when both used the same commit");
          const mergedWork = p.getByRole("link", { name: "Review merged work" });
          await mergedWork.waitFor();
          const workScope = new URLSearchParams((await mergedWork.getAttribute("href"))?.split("?")[1]);
          eq(workScope.get("repo"), publicRepo, "the Work handoff preserves the explicit public host");
          const proposal = "feedback-" + "f".repeat(64), card = "4".repeat(64);
          await p.route(/\/v1\/proposals(?:\?|$)/, route => route.fulfill({ json: new URL(route.request().url()).searchParams.has("evidence") ? {
            code: "approval_missing", customer: "unconfirmed", proposal_id: proposal, work_id: null, card_sha256: card,
            origin: { incident: first, release: sha, deployment: original, repo_key: publicRepo, environment: env },
          } : {
            proposals: [{ id: proposal, kind: "feedback", title: "Review the signed payment incident", why: "Redacted feedback", repo: "acme/payments",
              signals: 1, customers: 1, sources: [], state: "rejected", end: null, work: null, at: opened,
              feedback: { incident: first, release: sha, team: "billing", card_sha256: card } }],
            repos: ["acme/payments"], can: { decide: false }, say: "One proposal", recent: [],
          } }));
          await p.goto(`${standIn.url}#home?${new URLSearchParams({ flow: "needs", proposal })}`);
          await p.getByRole("button", { name: "Check original incident" }).press("Enter");
          const originalIncident = p.getByRole("link", { name: "Open original payment incident" });
          await originalIncident.waitFor();
          const incidentPins = new URLSearchParams((await originalIncident.getAttribute("href"))?.split("?")[1]);
          eq([incidentPins.get("repo"), incidentPins.get("open"), incidentPins.get("at"), incidentPins.get("incident")],
            [publicRepo, `app:${publicRepo}|${original}`, env, first], "feedback keeps the exact incident, deployment and environment");
          await originalIncident.press("Enter");
          const viaFeedback = p.getByRole("region", { name: "Payment incident evidence" });
          await viaFeedback.getByRole("link", { name: "Incident " + first, exact: true }).waitFor();
          eq(await viaFeedback.getByRole("link", { name: "Incident " + neighbor, exact: true }).count(), 0,
            "the proposal cannot land on another incident from the same deployment");
          await p.goto(incidentUrl(first));
          const panel = p.getByRole("region", { name: "Payment incident evidence" });
          await panel.getByText("Verified recovery time is unknown.", { exact: false }).waitFor();
          await panel.getByText("Acknowledged", { exact: false }).waitFor();
          await panel.getByText("Escalated", { exact: false }).waitFor();
          await panel.getByText("This evidence stays with the selected deployment.", { exact: false }).waitFor();
          await panel.getByText("Review the incident with billing using this deployment’s retained records.", { exact: false }).waitFor();
          eq(await panel.getByText("--environment preview", { exact: false }).count(), 0, "staging history offers no preview instruction");
          eq(await panel.getByText("Signed recovery confirmed", { exact: false }).count(), 0, "replacement recovery cannot close the old incident");
          ok((await p.getByRole("link", { name: "a different recorded deployment" }).getAttribute("href"))?.includes(replacement), "replacement is a separate exact link");
          const workLink = (head: string, service: string) => `${standIn.url}#live/history?${new URLSearchParams({
            repo, open: `app:${repo}|${original}`, at: env, target: service, head,
          })}`;
          await p.goto(workLink(sha, target));
          // no incident is named here, so the deployment's two unrecovered incidents are both listed, each with its own line
          await panel.getByRole("link", { name: "Incident " + first, exact: true }).waitFor();
          await panel.getByRole("link", { name: "Incident " + neighbor, exact: true }).waitFor();
          eq(await panel.getByText("Verified recovery time is unknown.", { exact: false }).count(), 2, "both incidents of this deployment say their own recovery is unknown");
          for (const wrong of [workLink("e".repeat(40), target), workLink(sha, "other-target")]) {
            await p.goto(wrong);
            await p.getByRole("heading", { name: "Record unavailable", exact: true }).waitFor();
            eq(await panel.count(), 0, "Work cannot substitute a different revision or target for the signed deployment");
          }
          await p.goto(incidentUrl(second));
          await panel.getByText("The selected incident could not be confirmed", { exact: false }).waitFor();
          eq(await panel.getByText(first, { exact: false }).count(), 0, "a mismatched incident link never falls back to another incident");
          await p.goto(incidentUrl(first));
          await panel.getByText("Verified recovery time is unknown.", { exact: false }).waitFor();
          refused = true;
          await panel.getByRole("button", { name: "Refresh incident evidence" }).press("Enter");
          await panel.getByText("This sign-in cannot read the incident", { exact: false }).waitFor();
          eq(await panel.getByRole("button", { name: "Retry incidents" }).evaluate(el => el === document.activeElement), true,
            "read refusal keeps the refresh control in keyboard focus");
          eq(await panel.getByText(first, { exact: false }).count(), 0, "denial removes previously read evidence");
          eq(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, "incident History fits the phone");
          refused = false;
          const exactPreview = `${standIn.url}#live/history?${new URLSearchParams({ repo, open: `app:${repo}|${preview}`, at: "preview", incident: third })}`;
          await p.goto(exactPreview);
          const previewCheck = panel.getByText("loki journeys check --at live --target orders --environment preview", { exact: true });
          await previewCheck.waitFor();
          await panel.getByText("after settlement", { exact: false }).waitFor();
          previewCurrent = false;
          await panel.getByRole("button", { name: "Refresh incident evidence" }).press("Enter");
          await panel.getByText("This evidence stays with the selected deployment.", { exact: false }).waitFor();
          eq(await previewCheck.count(), 0, "a deployment that cannot be confirmed current offers no monitor command");
          repo = "github.enterprise.test/acme/payments";
          incidentRepo = "github.enterprise.test:8443/acme/payments";
          wrongHost = true;
          await p.goto(incidentUrl(first));
          await p.reload();
          await panel.getByText("The Hub could not match a single incident history", { exact: false }).waitFor();
          eq(await panel.getByText(first, { exact: false }).count(), 0, "same-slug public data cannot answer an enterprise link");
          wrongHost = false;
          await panel.getByRole("button", { name: "Retry incidents" }).press("Enter");
          await panel.getByText("Verified recovery time is unknown.", { exact: false }).waitFor();
          const readCount = incidentReads;
          for (const changed of [undefined, "other.enterprise.test:8443/acme/payments", "github.enterprise.test:8443/other/payments"]) {
            incidentRepo = changed;
            await p.goto(incidentUrl(first));
            await p.reload();
            await p.getByRole("heading", { name: "Record unavailable", exact: true }).waitFor();
            eq([await panel.count(), incidentReads], [0, readCount], "missing or contradictory identity cannot trigger an incident read");
          }
          incidentRepo = "github.enterprise.test:8443/acme/payments";
          const unpinned = new URL(incidentUrl(first));
          unpinned.hash = unpinned.hash.split("&incident_repo=")[0]!;
          await p.goto(unpinned.href);
          await p.reload();
          await p.getByRole("heading", { name: "Record unavailable", exact: true }).waitFor();
          eq([await panel.count(), incidentReads], [0, readCount], "a direct incident link needs its explicit authoritative port pin");
          await p.goto(incidentUrl(first) + "&incident=" + second);
          await p.reload();
          await p.getByRole("heading", { name: "Record unavailable", exact: true }).waitFor();
          eq([await panel.count(), incidentReads], [0, readCount], "ambiguous incident selectors fail before readback");
        } finally { await p.close(); }
      });
      await leg("payment incidents are withheld and counted without the one original signed deployment", async () => {
        const p = await b.newPage({ viewport: { width: 375, height: 820 } });
        const repo = "github.com/acme/payments", env = "staging", target = "orders", sha = "a".repeat(40);
        const original = "ship-20261221T100000Z-aaaaaa", replacement = "ship-20261222T100000Z-bbbbbb";
        const first = "a".repeat(64), second = "b".repeat(64), stale = "c".repeat(64), order = "d".repeat(64);
        const entries = [original, replacement].map((id, i) => ({ id, kind: "deploy", target, environment: env, commit: sha,
          at: i ? "2026-12-22T10:00:00.000Z" : "2026-12-21T10:00:00.000Z", by: "owner", trusted: true,
          data: { end: "accepted", rehearsal: false, verified: true } }));
        const row = (id: string, deploy_id: string, release = sha) => ({ id, deploy_id, target, environment: env, release,
          opened: "2026-12-22T11:00:00.000Z", team: "billing", orders: [order] });
        const url = (deploy: string) => `${standIn.url}#live/history?${new URLSearchParams({ repo, open: `app:${repo}|${deploy}`, at: env })}`;
        let history: "full" | "denied" | "missing" = "denied", release = sha, gate = false;
        const held: (() => void)[] = [];
        try {
          await p.route(/\/v1\/ship\/history(?:\?|$)/, route => {
            const scoped = new URL(route.request().url()).searchParams.has("repo");
            if (scoped && history === "denied") return route.fulfill({ status: 403, json: {} });
            return route.fulfill({ json: { can_decide: false, repos: [{ repo,
              history: scoped && history === "missing" ? entries.slice(1) : entries, environments: [{ target, environment: env, commit: sha,
                state: "live", healthy: true, url: null, at: entries[1]!.at, deploy: replacement, verified: true, rehearsal: false, database: null }] }] } });
          });
          await p.route(/\/v1\/ship\/incidents\?/, async route => {
            let rows = [row(first, original, release), row(second, replacement)];
            if (gate) {
              const n = held.length;
              await new Promise<void>(resolve => { held.push(resolve); });
              if (!n) rows = [row(stale, replacement)];
            }
            await route.fulfill({ json: { repo, incidents: rows } });
          });
          const panel = p.getByRole("region", { name: "Payment incident evidence" });
          const refresh = panel.getByRole("button", { name: "Refresh incident evidence" });
          const hidden = async (why: string) => eq([await panel.getByText(first, { exact: false }).count(),
            await panel.getByText(order, { exact: false }).count(), await panel.getByText("No payment incident is linked", { exact: false }).count()], [0, 0, 0], why);
          await p.goto(url(original));
          await panel.getByText("2 payment incidents are withheld. This sign-in cannot read the signed deployment history", { exact: false }).waitFor();
          await hidden("denied history shows no incident detail and claims no absence");
          history = "missing";
          await refresh.press("Enter");
          await panel.getByText("does not hold one matching record", { exact: false }).waitFor();
          await hidden("a history without the original deployment attributes nothing");
          eq(await refresh.evaluate(el => el === document.activeElement), true, "refresh keeps keyboard focus");
          history = "full";
          release = "f".repeat(40);
          await refresh.press("Enter");
          await panel.getByText("1 payment incident is withheld because", { exact: false }).waitFor();
          await hidden("an incident on another revision stays withheld and counted");
          release = sha;
          await refresh.press("Enter");
          await panel.getByText("Historical deployment: a different deployment is serving now.", { exact: false }).waitFor();
          await panel.getByRole("link", { name: "Incident " + first, exact: true }).waitFor();
          eq(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, "incident History fits the phone");
          gate = true;
          await p.reload();
          await refresh.waitFor();
          while (held.length < 1) await p.waitForTimeout(50);
          await p.goto(url(replacement));
          held[0]!();
          while (held.length < 2) await p.waitForTimeout(50);
          eq(await panel.getByText(stale, { exact: false }).count(), 0, "a late reply for the earlier selection does not paint");
          held[1]!();
          await panel.getByRole("link", { name: "Incident " + second, exact: true }).waitFor();
          await panel.getByText("This deployment is serving now.", { exact: false }).waitFor();
          eq(await panel.getByText(stale, { exact: false }).count(), 0, "the new selection shows only its own read");
        } finally { for (const go of held) go(); await p.close(); }
      });
      await leg("Home: a withdrawn busy retry is not sent again, and a lost press reads as unconfirmed", async () => {
        const { need } = await import("./hub-pages.ts");
        const p = await b.newPage({ viewport: { width: 375, height: 820 } });
        const act = (id: string, label: string, path: string) => ({ id, label, primary: false, method: "POST", path, body: null, ask: [], confirm: null, instead: null });
        const card = (id: string, actions: object[]) => need(id, "hold", "Held " + id, "It waits.", { repo: "acme/api", run: null, link: `#work/${id}`, steps: [], app: null, actions });
        let actions: object[] = [act("start_again", "Start it again", "/v1/runs/s/r/retry")], retries = 0, presses = 0;
        try {
          await p.clock.install();
          await p.route(/\/v1\/needs(?:\?|$)/, route => route.fulfill({ json: { total: 2, count: 2, items: [], next_cursor: null, can: { answer: true },
            queue: [card("a", actions), card("b", [act("go_on", "Let it go on", "/v1/x")])] } }));
          await p.route("**/v1/runs/s/r/retry", route => { retries++; return route.fulfill({ status: 409, json: { error: "Another run is working.", code: "start_busy" } }); });
          await p.route("**/v1/x", route => { presses++; return route.abort(); });
          await p.goto(`${standIn.url}#home?open=a`);
          await p.getByRole("button", { name: "Start it again", exact: true }).click();
          await p.getByText("Another run is working", { exact: false }).first().waitFor();
          // another action stays, so the buttons stay mounted and the withdrawal itself must end the wait
          actions = [act("other", "Look again", "/v1/y")];
          await p.evaluate(() => window.dispatchEvent(new Event("loki-hub-changed")));
          await p.getByRole("button", { name: "Look again", exact: true }).waitFor();
          await p.clock.runFor(21_000);
          eq(retries, 1, "a withdrawn action is not pressed again");
          eq(await p.getByText("This one starts when it ends", { exact: false }).count(), 0, "no start is promised once the Hub withdrew it");
          await p.goto(`${standIn.url}#home?open=b`);
          await p.getByRole("button", { name: "Let it go on", exact: true }).click();
          await p.getByText("may already have happened", { exact: false }).waitFor();
          eq(presses, 1, "a lost reply is not sent again");
        } finally { await p.close(); }
      });
      await leg("Live: a lost reply to a place setup is unconfirmed and offers no second yes", async () => {
        const p = await b.newPage({ viewport: { width: 375, height: 820 } });
        const repo = "github.com/acme/new-app";
        const lines = JSON.stringify({ deploy: { start: ["sh", "-c", "npm start"], port: 4100 } }, null, 2);
        let posts = 0;
        try {
          await p.route("**/v1/ship/history", route => route.fulfill({ json: { can_decide: true, repos: [], no_place: [{ repo, kind: "web" }] } }));
          await p.route(/\/v1\/ship\/place(?:\?|$)/, route => {
            if (route.request().method() === "POST") { posts++; return route.abort(); }
            return route.fulfill({ json: { can: true, proposal: { target: "web", environment: "preview", start: "npm start", start_from: "package.json",
              port: 4100, lines, sha256: "a".repeat(64) } } });
          });
          await p.goto(`${standIn.url}#live`);
          await p.getByRole("button", { name: "Set up a place on this computer" }).click();
          await p.getByRole("button", { name: "Set it up" }).click();
          await p.getByText("may already have happened", { exact: false }).waitFor();
          eq([await p.getByRole("button", { name: "Set it up" }).count(), posts], [0, 1], "the same yes is not offered again");
        } finally { await p.close(); }
      });
      await leg("frame D8 (goals H6): axe-core finds nothing on the frame's pages, with goals in them, at desktop and 375 px, in light and dark", async () => {
        const bad: string[] = [], crooked: string[] = [];
        // Since 13.18.0 every page is drawn from the same parts: a page is drawn when it has its heading and no loading block is left. A page of the stand-in that asks for more than that says so in hub-pages.ts PAGES.
        const at: [string, string, string][] = [["empty", `${E}#home`, "text=Try one:"], ["unknown-repository", `${E}#repo/nowhere`, "text=This Hub has no work under this repository name."], ["settings", `${F}#setup`, "h1"],
          ["needs", `${W}#needs`, "tr[data-row], [data-testid=list-row]"], ["repositories", `${W}#repos`, "tr[data-row], [data-testid=list-row]"], ["all", `${W}#all`, "tr[data-row], [data-testid=list-row]"], ["run", `${W}#run/src-api/r-b`, "h1"], ["attempts", `${W}#work/chg-one/history`, "h1"], ["runners", `${W}#runners`, "h1"],
          ["montrics", `${F}#montrics`, "[data-testid=tile]"], ["checks", `${F}#checks?show=all`, "tr[data-row], [data-testid=list-row]"], ["check", `${F}#checks?show=all&pr=acme%2Fweb%233`, "text=expected 2.35 to be 2.4"], ["repository", `${F}#repo/acme%2Fapi`, "h1"], ["repository-knowledge", `${F}#repo/acme%2Fapi/knowledge`, '[data-testid="learned-note"]'], ["repository-checks", `${F}#repo/acme%2Fapi/checks`, "[data-testid=verify-setup]"], ["repository-journeys", `${F}#repo/acme%2Fapi/checks`, '[data-testid="journey"]'], ["repository-on", `${F}#repo/acme%2Fweb/checks`, "[data-testid=verify-setup]"],
          ...newer.PAGES.map(([name, hash, ready]): [string, string, string] => [name, `${standIn.url}${hash}`, ready]),
          ["needs-goal", `${F}#needs`, "tr[data-row], [data-testid=list-row]"], ["all-goal", `${F}#all`, "tr[data-row], [data-testid=list-row]"], ["goal", `${F}#goal/${gid}`, "h1"]];
        await Promise.all(([[1280, "light"], [1280, "dark"], [375, "light"], [375, "dark"]] as const).map(async ([w, theme]) => {
          for (const [name, url, ready] of at) {
            const p = await open(url, w, theme, ready).catch((x: Error) => { bad.push(`${name} ${w} ${theme} is not drawn: ${ready}: ${x.message.slice(0, 80)}`); return null; });
            if (!p) continue;
            await p.waitForFunction(() => !document.querySelector("[data-testid=loading]")).catch(() => { bad.push(`${name} ${w} ${theme} is still loading`); });
            const check = async (what: string): Promise<void> => {
              await snap(p, `${what}-${w}-${theme}`);
              if (theme === "light") { // the layout is the same in both themes
                await p.evaluate(() => document.querySelectorAll("details").forEach((d) => { d.open = true; }));
                for (const x of (await p.evaluate(look)) as { kind: string; sig: string; text: string }[]) crooked.push(`${what} ${w}: ${x.kind} ${x.sig} "${x.text}"`);
              }
              await p.setViewportSize({ width: w, height: 3600 }); // axe-core does not judge the contrast of text that is scrolled out of view
              await p.evaluate(axe); // skip-link reads every address of the Hub (#work/running) as a jump inside the page, and the Hub's own Skip to the page is a button
              const v = await p.evaluate(async () => (await (globalThis as any).axe.run(document, { resultTypes: ["violations"], rules: { "skip-link": { enabled: false } } })).violations.map((x: any) => `${x.id}: ${x.nodes.slice(0, 3).map((n: any) => `${n.target.join(" ")} ${(n.any[0] ?? n.all[0] ?? n.none[0])?.message ?? ""}`).join(" | ")}`));
              for (const x of v as string[]) bad.push(`${what} ${w} ${theme}: ${x}`);
            };
            await check(name);
            await p.close();
          }
        }));
        await leg("frame D14: on the same pages at both widths no text runs over other text, leaves its box or is cut with no way to read it, and nothing scrolls sideways", () => { if (crooked.length) throw new Error(`${crooked.length} faults: ${[...new Set(crooked)].slice(0, 12).join(" ;; ")}`); });
        if (bad.length) throw new Error(`${bad.length} findings: ${bad.slice(0, 12).join(" ;; ")}`);
      });
      // Plants (written, not run): StartBox.tsx cuts the target at the first newline; Admin.tsx sends the whole address as the endpoint; issues.ts dollarText keeps the "$".
      await leg("fields (#814): each text field, typed into in a browser, takes what a person writes (quotes, a colon, an ellipsis, several lines, long text), sends it whole, and answers words in a name or an amount with a sentence, keeping them", async () => {
        const wrong: string[] = [];
        for (const f of newer.FIELDS) {
          const p = await b.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
          p.setDefaultTimeout(10_000);
          try {
            await p.goto(`${standIn.url}${f.at}`);
            const why = await newer.tryField(p, f, standIn);
            if (why) wrong.push(`${f.name}: ${why}`);
          } catch (e) {
            wrong.push(`${f.name}: ${(e as Error).message.replace(/\s+/g, " ").slice(0, 200)}`);
          } finally {
            await p.close();
          }
        }
        if (wrong.length) throw new Error(wrong.join(" ;; "));
      });
      await leg("a remark box keeps its typed words when the range widens, the layout changes and the remarks are read again", async () => {
        // the Unified and Side by side choice is offered from 1440 (styles/parts.css .lk-wideonly)
        const p = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
        p.setDefaultTimeout(10_000);
        let free = (): void => undefined;
        try {
          await p.goto(`${standIn.url}#run/s/rounds`);
          await newer.changeSeen(p);
          await p.click('[data-testid=change-view] button:has-text("src/money/round.ts")');
          await p.click('.lk-dl:has-text("const a = 1;") button');
          const box = p.getByRole("textbox", { name: /^Your remark on/ }), end = p.getByRole("textbox", { name: "Your words for the pull request" });
          await box.fill("Keep these words");
          await end.fill("And these words");
          await p.click(".lk-dl.is-add button");
          eq(await box.inputValue(), "Keep these words", "after a later line widened the range");
          await p.getByRole("button", { name: "Side by side" }).click();
          eq(await box.inputValue(), "Keep these words", "after the layout changed");
          const held = new Promise<void>((r) => { free = r; });
          await p.route("**/v1/work/rounds/read", (r: any) => r.fulfill({ status: 409, json: { code: "head_moved", error: "The change moved." } }));
          await p.route("**/v1/work/rounds/remarks", async (r: any) => { await held; await r.fallback(); });
          const asked = p.waitForRequest("**/v1/work/rounds/remarks");
          await p.getByRole("checkbox", { name: "Read", exact: true }).click();
          await asked;
          eq([await box.inputValue(), await end.inputValue(), await box.isDisabled(), await end.isDisabled()], ["Keep these words", "And these words", true, true], "while the remarks are read again");
          free();
          await p.locator("textarea:enabled").nth(1).waitFor();
          eq([await box.inputValue(), await end.inputValue()], ["Keep these words", "And these words"], "after the read");
        } finally { free(); await p.close(); }
      });
      await leg("Metrics, Two dates: a year typed key by key is asked for on Enter, not at each key", async () => {
        const p = await b.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
        p.setDefaultTimeout(10_000);
        try {
          await p.goto(`${standIn.url}#montrics?period=dates&from=2026-11-01&to=2026-12-19`);
          const first = p.locator("input[type=date]").first();
          await first.focus();
          await p.keyboard.type("11022025");
          eq([await first.inputValue(), await p.evaluate(() => location.hash)], ["2025-11-02", "#montrics?period=dates&from=2026-11-01&to=2026-12-19"], "while typing");
          const before = await first.elementHandle();
          await p.keyboard.press("Enter");
          await p.waitForFunction(() => location.hash.includes("from=2025-11-02") && location.hash.includes("to=2026-12-19"));
          await p.waitForFunction((old: Element) => !old.isConnected && !!document.querySelector("input[type=date]"), before); // the new numbers are drawn
          eq(await first.evaluate((el: Element) => el === document.activeElement), true, "the start date keeps focus after Enter");
        } finally { await p.close(); }
      });
      // Plants: styles.css without `#root{display:flow-root}` (818 of 800 px, and a jump moves the frame by 18); Admin.tsx RemovePerson without its focus effect; Org.tsx without goneAt.
      await leg("frame D16: the Hub is as tall as its window, so no jump inside it moves the frame", async () => {
        for (const [w, h] of [[1280, 800], [375, 812]] as const) {
          const p = await b.newPage({ viewport: { width: w, height: h } });
          await p.goto(`${standIn.url}#needs`); await p.waitForSelector("tr[data-row], [data-testid=list-row]");
          eq(await p.evaluate(() => { scrollTo(0, 500); return [document.documentElement.scrollHeight - innerHeight, scrollY]; }), [0, 0], `at ${w} px`); await p.close();
        }
      });
      await leg("org people: removing a person keeps the keyboard where the eye is: on the question, back on Remove when it is taken back, and on what came of it", async () => {
        const p = await b.newPage({ viewport: { width: 1280, height: 900 } }), on = (): Promise<string> => p.evaluate(() => (document.activeElement as HTMLElement).innerText.trim());
        await p.goto(`${standIn.url}#org/members`); p.setDefaultTimeout(8_000); await p.click('tr[data-row]:has-text("Mia Lindqvist")'); const first = p.locator('.lk-panel button:text-is("Remove Mia Lindqvist")'); await first.focus(); await p.keyboard.press("Enter");
        await p.waitForSelector("dialog[open]"); const asked = await p.evaluate(() => [!!document.activeElement?.closest("dialog[open]"), document.querySelector("dialog[open]")!.textContent!.includes("Mia Lindqvist loses access to this organisation."), document.querySelector("dialog[open]")!.textContent!.includes("is cancelled, and what cannot be cancelled is held")]); await p.keyboard.press("Escape"); await p.waitForFunction(() => !document.querySelector("dialog[open]")); const kept = await on();
        await p.keyboard.press("Enter"); await p.click('dialog[open] button:text-is("Remove")'); await p.waitForFunction(() => !document.querySelector("dialog[open]") && !document.querySelector(".lk-panel")); await p.waitForTimeout(300);
        eq([asked, kept, await p.evaluate(() => document.activeElement !== document.body)], [[true, true, true], "Remove Mia Lindqvist", true], "the focus"); await p.close();
      });
      await leg("org people: removing a member lists what remains, in the lines the Hub's own removal answers", async () => {
        const ten = await import(join(ROOT, "packages/control-plane/src/db/tenancy.ts")), token = "t".repeat(40), real = createApp({ dbPath: ":memory:", repoDir: plain, loopbackOnly: true, tenancy: true, token, owner: "ana" });
        const p = await b.newPage({ viewport: { width: 1280, height: 900 } });
        try {
          ten.createOrg(real.db, { id: "acme" }); ten.createUser(real.db, { id: "mia" }); ten.setMembership(real.db, { orgId: "acme", userId: "mia", role: "operator" });
          let said: string[] = [];
          await p.route("**/v1/org/members/mia*", async (r: any) => {
            if (r.request().method() !== "DELETE") return r.fallback();
            const a = await real.app.fetch(new Request("http://127.0.0.1/v1/org/members/mia?org=acme", { method: "DELETE", headers: { host: "127.0.0.1", authorization: `Bearer ${token}` } }), { requestIP: () => ({ address: "127.0.0.1" }) });
            const json = await a.json() as { remains?: string[] }; said = json.remains ?? []; await r.fulfill({ status: a.status, json });
          });
          await p.goto(`${standIn.url}#org/members`); p.setDefaultTimeout(8_000); await p.click('tr[data-row]:has-text("Mia Lindqvist")'); await p.click('.lk-panel button:text-is("Remove Mia Lindqvist")'); await p.click('dialog[open] button:text-is("Remove")');
          const box = p.locator('section[aria-label="What remains after the removal"]'); await box.waitFor();
          eq([await box.locator("li").allTextContents(), said.some((x) => x.startsWith("Their tokens, sessions, devices and chat link are gone."))], [said, true], "what remains, as answered");
        } finally { await p.close(); real.close(); }
      });
      // Plants (run 2026-12-20 in a copy of the tree; each turned its leg red): App.tsx draws the lists in a tab with no sign-in (J1); the page looks for the token under another name
      // than openRoute keeps it (J1); Seen swallows newer_attempt (J2); ackWork sends no run id (J2).
      await leg("join J1: a Hub with a token: a tab opened from a plain link says one sentence, takes a token, and holds the one command that signs in under a fold, at both widths; the link that command opens signs a tab in, and every part of the page then calls with the token", async () => {
        const auth = await import(join(ROOT, "packages/control-plane/src/server/auth.ts")), kept = createApp({ dbPath: ":memory:", uiDir: dist, repoDir: plain, loopbackOnly: true, token: "t".repeat(40), owner: "ana", ghImpl: async () => ({ code: 1, stdout: "", stderr: "stub" }) });
        const no: string[] = [], srv = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: async (q, s) => { const a = await kept.app.fetch(q, { requestIP: s.requestIP.bind(s) }); if (a.status === 401) no.push(new URL(q.url).pathname); return a; } }), base = `http://127.0.0.1:${srv.port}`;
        try {
          for (const [w, theme] of [[1280, "light"], [375, "dark"]] as const) {
            const p = await open(`${base}/#run/src-api/r-b`, w, theme, ".signin h1"); await snap(p, `sign-in-${w}-${theme}`);
            eq(await p.evaluate(() => [document.title, document.body.innerText.replace(/\s+/g, " ").trim(), document.querySelectorAll(".signin details .lk-mono").length > 0, document.querySelectorAll(".nav,.lk-note.lk-bad").length, document.documentElement.scrollWidth - innerWidth]),
              ["Sign in - Loki Hub", "Open your Loki Hub This browser is not signed in to your Hub. Open in this browser Other ways", true, 0, 0], "a tab with no sign-in: one button, and the token and the command under the fold");
            await p.evaluate(axe); eq(await p.evaluate(async () => (await (globalThis as any).axe.run(document)).violations.map((x: any) => x.id)), [], "axe"); await p.close();
          }
          no.length = 0; const p = await open(auth.openLink(base, "t".repeat(40), "#all"), 1280, "light", ".lk-page .lk-tabs"); await p.waitForFunction(() => location.hash === "#all");
          for (const h of ["#home", "#history", "#montrics", "#runners", "#checks", "#settings"]) { await p.evaluate((x: string) => { location.hash = x; }, h); await p.waitForLoadState("networkidle").catch(() => undefined); await p.waitForTimeout(150); }
          eq([...new Set(no)], [], "calls the Hub refused for want of the token"); await p.close();
        } finally { srv.stop(true); kept.close(); }
      });
      // Plants (to run once the lane's server is in): the page reads the token from sessionStorage again (D3); a 503 draws the sign-in page (D4); the address loses its page when the sign-in is allowed (D2); a state names a terminal outside its fold (D1).
      const KEY = "loki-control-token", body = (p: any): Promise<string> => p.evaluate(() => document.querySelector(".signin")!.textContent!.replace(/\s+/g, " ").trim()), bare = (p: any): Promise<string> => p.evaluate(() => { const c = document.querySelector(".signin")!.cloneNode(true) as HTMLElement; c.querySelectorAll("details").forEach((d) => d.remove()); return c.textContent!.replace(/\s+/g, " ").trim(); });
      await leg("door D1: every state of the sign-in page draws with its words, and none names a terminal as the only way", async () => {
        const net = newer.DOOR_OF({ here: false, company: [{ org: "acme", name: "Acme", url: "/sso/acme" }], discover: true });
        const cases: [string, Record<string, unknown>, string[]][] = [
          ["#needs", newer.DOOR_OF(), ["Open your Loki Hub", "This browser is not signed in to your Hub.", "Open in this browser", "Other ways"]],
          ["#signin?why=ended&to=%23work", newer.DOOR_OF(), ["Your sign-in ended. Sign in again to go back to where you were.", "Open in this browser"]],
          ["#needs", net, ["Sign in to Loki Hub", "Continue with Acme", "Work email", "Continue", "Have an invite? Open the link you were sent."]],
          ["#signin?why=link_used", net, ["This sign-in link was already used or is too old.", "Continue with Acme"]],
          ["#signin?why=wrong_address", net, ["This Hub does not answer at this address", "Use the address the person who runs it gave you."]],
          ["#signin?why=invite_used&detail=Ana", net, ["This invite cannot be used", "It was already used, taken back, or ended. Ask Ana for a new one."]],
          ["#signin?why=sso_failed&detail=The%20client%20secret%20is%20wrong.", net, ["Company sign-in did not work", "The client secret is wrong.", "Ask an admin of this Hub.", "Try again"]],
          ["#signin?why=sso_old", net, ["Company sign-in did not work", "Ask an admin of this Hub.", "Try again"]],
          ["#signin?why=not_allowed&detail=This%20address%20is%20not%20on%20the%20list.", net, ["Company sign-in did not work", "This address is not on the list."]],
          ["#needs", newer.DOOR_OF({ here: false, setup: true }), ["This Hub is not set up yet", "The person who installed it finishes set-up with the link the install printed."]],
        ];
        for (const [hash, door, want] of cases) {
          const hub = newer.serveDoor(dist, door);
          try {
            const p = await open(`${hub.url}${hash}`, 1280, "light", ".signin"); const text = await body(p), outside = await bare(p);
            for (const w of want) ok(text.includes(w), `${hash}: lacks "${w}" in "${text}"`);
            ok(!/terminal/i.test(outside), `${hash}: names a terminal outside the fold: ${outside}`);
            eq(await p.evaluate(() => document.querySelectorAll(".signin .lk-btn.lk-main").length <= 1), true, `${hash}: one filled button`);
            await p.close();
          } finally { hub.stop(); }
        }
        // Plant (not run by day): the /open/ lines of OtherWays taken out, so a phone's link is tried as a token and refused.
        const phone = newer.serveDoor(dist, net);
        try {
          const p = await open(`${phone.url}#needs`, 390, "light", ".signin");
          await p.locator(".signin summary").first().click();
          await p.locator(".signin input[type=password]").fill("https://192.168.1.5:47822/open/abcd-efgh-jkmn");
          const asked = p.waitForRequest((r: { url: () => string }) => r.url().endsWith("/open/abcd-efgh-jkmn"));
          await p.locator(".signin input[type=password]").press("Enter");
          eq(new URL((await asked).url()).origin, new URL(phone.url).origin, "a pasted phone link opens on this Hub, never at the address it names");
          await p.close();
        } finally { phone.stop(); }
        const join = newer.serveDoor(dist, newer.DOOR_OF({ here: false }), { state: "open", org: "acme", org_name: "Acme", role: "member", ends_at: "2027-01-01T00:00:00Z", by: "Ana" });
        try { const p = await open(`${join.url}#join/tok1`, 1280, "light", ".signin"); const text = await body(p); for (const w of ["Join Acme on Loki Hub", "You are invited as member.", "Your name", "Your email address", "Join"]) ok(text.includes(w), `join lacks "${w}"`); await p.close(); } finally { join.stop(); }
        const back = newer.serveDoor(dist, newer.DOOR_OF({ here: false }), { state: "open", org: "acme", org_name: "Acme", role: "member", ends_at: "2027-01-01T00:00:00Z", by: "Ana" });
        try {
          const p = await b.newPage(); p.setDefaultTimeout(10_000); let first = true;
          await p.route("**/auth/invite/**", (r: any) => (first ? ((first = false), r.fulfill({ status: 503, json: {} })) : r.continue()));
          await p.goto(`${back.url}#join/tok1`); await p.waitForSelector("text=Loki Hub is restarting"); await p.waitForSelector("text=Join Acme on Loki Hub"); await p.close();
        } finally { back.stop(); }
        const used = newer.serveDoor(dist, newer.DOOR_OF({ here: false }), { state: "used", org: "acme", org_name: "Acme", role: "member", ends_at: "2027-01-01T00:00:00Z", by: "Ana" });
        try { const p = await open(`${used.url}#join/tok1`, 1280, "light", ".signin"); ok((await body(p)).includes("Ask Ana for a new one."), "a used invite names who to ask"); await p.close(); } finally { used.stop(); }
      });
      await leg("door D2: Open in this browser waits for the person, shows the code, and the address keeps its page through sign-in", async () => {
        const hub = newer.serveDoor(dist);
        try {
          const p = await open(`${hub.url}#run/src-api/r-b`, 1280, "light", ".signin"); await p.click('button:text-is("Open in this browser")'); await p.waitForSelector("text=Confirm on this computer");
          const text = await body(p); for (const w of ["A window on this computer asks if this browser may open your Hub. Check that it shows this code, then press Allow.", "K7Q-2MX", "Waiting for you to press Allow", "Cancel"]) ok(text.includes(w), `waiting lacks "${w}"`);
          eq(await p.evaluate(() => location.hash), "#run/src-api/r-b", "the page asked for stays in the address while waiting");
          await p.waitForFunction((k: string) => localStorage.getItem(k) === "good", KEY); await p.waitForSelector("[data-testid=side-bar]");
          eq(await p.evaluate(() => location.hash), "#run/src-api/r-b", "and after sign-in"); await p.close();
        } finally { hub.stop(); }
        const tab = newer.serveDoor(dist, newer.DOOR_OF({ ways: ["tab"] }));
        try { const p = await open(`${tab.url}#needs`, 1280, "light", ".signin"); await p.click('button:text-is("Open in this browser")'); await p.waitForSelector("text=Confirm on this computer"); ok((await body(p)).includes("Open a browser where your Hub is already open and press Allow there."), "tab only"); await p.close(); } finally { tab.stop(); }
      });
      await leg("door D3: a second tab, and a browser restart, are signed in from localStorage with nothing to type; a tab that holds the old token in sessionStorage moves it once", async () => {
        const hub = newer.serveDoor(dist);
        try {
          const ctx = await b.newContext(), one = await ctx.newPage(); await one.goto(hub.url); await one.evaluate(([k]: string[]) => localStorage.setItem(k!, "good"), [KEY]);
          const two = await ctx.newPage(); two.setDefaultTimeout(10_000); await two.goto(`${hub.url}#needs`); await two.waitForSelector("[data-testid=side-bar]"); eq(await two.locator(".signin").count(), 0, "no sign-in page in the second tab");
          const old = await ctx.newPage(); old.setDefaultTimeout(10_000); await old.goto(hub.url); await old.evaluate(([k]: string[]) => { localStorage.removeItem(k!); sessionStorage.setItem(k!, "old"); }, [KEY]);
          await old.reload(); await old.waitForFunction((k: string) => localStorage.getItem(k) === "lkb_new" && sessionStorage.getItem(k) === null, KEY);
          eq(hub.sent.filter((x) => x.path === "/v1/sessions").length, 1, "moved once"); await ctx.close();
        } finally { hub.stop(); }
      });
      await leg("door D4: a Hub that does not answer (503) draws restarting, not the sign-in page, keeps the sign-in, and the page comes back by itself", async () => {
        const hub = newer.serveDoor(dist); hub.down = true;
        try {
          const ctx = await b.newContext(), p = await ctx.newPage(); p.setDefaultTimeout(10_000); await p.goto(hub.url); await p.evaluate(([k]: string[]) => localStorage.setItem(k!, "good"), [KEY]); await p.reload();
          await p.waitForSelector("text=Loki Hub is restarting"); ok((await body(p)).includes("This page comes back by itself."), "its words"); eq(await p.evaluate((k: string) => localStorage.getItem(k), KEY), "good", "still signed in");
          hub.down = false; await p.waitForSelector("[data-testid=side-bar]", { timeout: 15_000 }); await ctx.close();
        } finally { hub.stop(); }
      });
      await leg("door D5: a signed-in tab asks before another browser comes in, and a computer asks on #connect/<code>", async () => {
        const hub = newer.serveDoor(dist); hub.asks = [{ id: "a1", kind: "browser", code: "K7Q-2MX", program: "Firefox", name: "Firefox", asked_at: new Date().toISOString() }, { id: "c1", kind: "computer", code: "Z9P-4LD", program: "loki", name: "marens-mac", asked_at: new Date().toISOString() }];
        try {
          const ctx = await b.newContext(), p = await ctx.newPage(); p.setDefaultTimeout(10_000); await p.goto(hub.url); await p.evaluate(([k]: string[]) => localStorage.setItem(k!, "good"), [KEY]); await p.goto(`${hub.url}#needs`); await p.reload();
          await p.waitForSelector("dialog[open]"); const said = await p.evaluate(() => document.querySelector("dialog[open]")!.textContent!.replace(/\s+/g, " "));
          for (const w of ["Allow another browser?", "Firefox on this computer is requesting a Hub owner browser session. Allow only if you started the request and that browser shows this code: K7Q-2MX.", "Do not allow", "Allow"]) ok(said.includes(w), `the question lacks "${w}"`);
          await p.click('dialog[open] button:text-is("Allow")'); await p.waitForFunction(() => !document.querySelector("dialog[open]"));
          ok(hub.sent.some((x) => x.path === "/v1/open/asks/a1" && x.body?.allow === true), "the answer was sent");
          await p.goto(`${hub.url}#connect/Z9P-4LD`); await p.waitForSelector("text=Connect this computer?"); const page = await p.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
          ok(page.includes("marens-mac is requesting a session with your current Hub access. Connect only if you started the request and its terminal shows this code: Z9P-4LD."), "the connect words");
          await p.click('button:text-is("Connect")'); await p.waitForSelector("text=Connected."); ok((await p.evaluate(() => document.body.innerText)).includes("You can close this tab."), "after");
          ok(hub.sent.some((x) => x.path === "/v1/open/asks/c1" && x.body?.allow === true), "connected"); await ctx.close();
        } finally { hub.stop(); }
      });
      await leg("join J2: Mark as seen on the real server takes the work out of Needs you, with who and when, and Put it back returns it; pressed on an attempt that is no longer the newest it hides nothing and opens the newer one", async () => {
        const p = await open(`${W}#work/r-plain`, 1280, "light", "[data-testid=seen] button"), before = await badge(p);
        await p.click('[data-testid=seen] button:text-is("Mark as seen")'); await p.waitForSelector('[data-testid=seen]:has-text("Marked as seen by owner just now")');
        const at = async (): Promise<string> => (await ask("/v1/work/r-plain")).work.bucket; eq(await at(), "history", "the server keeps it");
        await p.reload(); await p.waitForFunction((x: number) => parseInt(document.querySelector('.nav a[href="#home"] .n')?.textContent ?? "0", 10) === x, before - 1); await p.waitForSelector('[data-testid=seen] button:text-is("Put it back")'); await p.click('[data-testid=seen] button:text-is("Put it back")'); await p.waitForSelector('[data-testid=seen] button:text-is("Mark as seen")'); eq(await at(), "needs", "back");
        await p.close();
        // the page does not hear of the new attempt (its event stream is cut), so the person presses on the old one
        const q = await b.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" }); q.setDefaultTimeout(10_000); await q.route("**/v1/stream", (x: { abort: () => unknown }) => x.abort());
        await q.goto(`${W}#work/${issueChange("acme/api#8")}`); await q.waitForSelector("text=No work with this id on this Hub."); await work("src-api", "r-n1", 0.2, { origin_repo: "acme/api", issue_ref: "acme/api#8" }, "Show the tax line", "NOT_PROVEN");
        await q.reload(); await q.waitForSelector("[data-testid=seen] button"); await work("src-api", "r-n2", 0.1, { origin_repo: "acme/api", issue_ref: "acme/api#8" }, "Show the tax line, second try", "NOT_PROVEN");
        await q.click('[data-testid=seen] button:text-is("Mark as seen")'); await q.waitForSelector('[data-testid=seen]:has-text("A newer attempt arrived while you were reading, so nothing was marked. It is the one shown now.")'); await q.waitForSelector('.lk-page h1:has-text("second try")');
        eq((await ask(`/v1/work/${issueChange("acme/api#8")}`)).work.bucket, "needs", "still in Needs you"); await q.close();
      });
      // Plants (turned the leg red, then restored): App.tsx never sets document.title (T1); the count is left out of the title (T1); index.html is Loki Mode again (T1).
      await leg("T1 the tab title carries the Needs you count and the page, so a background tab says when it is needed; the same number as the menu", async () => {
        eq(model.tabTitle(3, "Needs you"), "(3) Needs you - Loki Hub", "with a count"); eq([model.tabTitle(0, "All work"), model.tabTitle(null, "Settings")], ["All work - Loki Hub", "Settings - Loki Hub"], "none waiting");
        ok(readFileSync(join(dist, "index.html"), "utf8").includes("<title>Loki Hub</title>"), "the page's own title");
        for (const [hash, page] of [["#home", "Home"], ["#all", "Work"], ["#repos", "Repositories"], ["#settings", "Settings"]] as const) {
          const p = await open(`${W}${hash}`, 1280, "light", "h1");
          try {
            await p.waitForFunction(() => !!document.querySelector('.nav a[href="#home"] .n'));
            const n = await badge(p), want = `${n ? `(${n}) ` : ""}${page} - Loki Hub`;
            await p.waitForFunction((w: string) => document.title === w, want, { timeout: 5000 }).catch(async () => { throw new Error(`${hash}: the title reads "${await p.title()}", the menu says ${n}`); });
          } finally { await p.close(); }
        }
      });
      // Plants (turned the leg red, then restored): monRows drops one delivered row (a number and its list differ); the Not measured text is "$0.00"; the page grows wider than the phone.
      await leg("montrics (rows and trace): the page draws the six numbers; each number's dialog lists exactly that many rows and says so; not measured is words; a row unfolds its trace with a failed step marked; no sideways scroll at 375 px", async () => {
        const wrong: string[] = [];
        for (const plant of [false, true]) {
          montricsPlant = plant;
          const found: string[] = [];
          const p = await open(`${F}#montrics`, 1280, "light", "[data-testid=tile]");
          try {
            const nums = (await p.evaluate(() => [...document.querySelectorAll("[data-testid=tile]")].map((e) => (e as HTMLElement).innerText))) as string[];
            if (!plant) {
              eq(nums.length, 5, "five numbers since 13.18.0: spent and not delivered are in the panels beside them");
              ok(nums.some((t) => /not measured/i.test(t)) && !nums.some((t) => /\$0(\.00)?\b/.test(t)), "Spent is words, never $0");
            }
            for (let i = 0; i < 6; i++) {
              const want = MON[i]![2];
              const tile = p.locator(`a[data-testid=tile][href*="measure%3D${MON[i]![0]}"]`); // three of the six are tiles of their own; the others open by their address, as their panel does
              if (await tile.count()) await tile.first().click(); else await p.evaluate((m: string) => { location.hash = `#montrics?open=${encodeURIComponent(`/v1/montrics/rows?measure=${m}`)}`; }, MON[i]![0]);
              await p.waitForSelector("dialog[open] tbody tr");
              const got = await p.evaluate(() => ({ rows: document.querySelectorAll("dialog[open] tbody tr").length, line: [...document.querySelectorAll("dialog[open] p")].map((e) => e.textContent).join(" ") }));
              if (got.rows !== want) found.push(`${MON[i]![0]}: ${got.rows} rows listed, the number counts ${want}`);
              if (!plant && !got.line.includes(`${want} rows, the same ${want} the number counts`)) found.push(`${MON[i]![0]}: the line is missing: ${got.line}`);
              if (!plant && i === 0) {
                await p.locator("dialog[open] tbody tr").first().click();
                await p.waitForSelector("dialog[open] [data-testid=\"trace-row\"]");
                const t = (await p.evaluate(() => document.querySelector("dialog[open]")!.textContent)) as string;
                for (const w of ["Goal", "work", "session", "Agent: build", "(failed)", "0123456789abcdef0123456789abcdef", "No model calls were recorded for this run.", "set LOKI_TRACE_LINK"]) if (!t.includes(w)) found.push(`the trace does not say "${w}"`);
              }
              await p.keyboard.press("Escape");
              await p.waitForFunction(() => !document.querySelector("dialog[open]"));
              if (!plant && await tile.count() && !(await p.evaluate(() => !!document.activeElement?.closest("[data-testid=tile]")))) found.push(`${MON[i]![0]}: Escape did not return the focus to the number`);
            }
          } finally { await p.close(); }
          if (!plant) wrong.push(...found); else if (found.length === 0) wrong.push("planted: one delivered row dropped, and no leg failed");
        }
        montricsPlant = false;
        const ph = await open(`${F}#montrics`, 375, "light", "[data-testid=tile]");
        try { const w = (await ph.evaluate(() => ({ inner: innerWidth, scroll: document.documentElement.scrollWidth }))) as { inner: number; scroll: number }; if (w.scroll > w.inner) wrong.push(`sideways scroll at 375: ${w.scroll} > ${w.inner}`); } finally { await ph.close(); }
        if (wrong.length) throw new Error(wrong.slice(0, 8).join(" ;; "));
      });
      // Plants: Limits counts the filter list to decide whose team budgets to read (the Hub's owner gets their own under another organisation's name); askCaps drops `own`
      // (a company reader sees their own caps under another organisation); max_open 0 is read as no limit; a team filter adds the none-set line beside a reached cap.
      await leg("montrics limits: whose they are under an organisation filter, a reached cap under a team filter, and an organisation limit of 0", async () => {
        const hubOwner = { kind: "owner", actor: "owner", org: "local" };
        const reader = { kind: "user", actor: "ada", org: "local", user: "ada", role: "admin", scopes: ["org:read", "org:admin"], held_to: null, company: { id: "c", role: "reader" } };
        const admin = { ...reader, actor: "amy", user: "amy", company: null }, member = { ...admin, actor: "mo", user: "mo", role: "member", scopes: ["org:read", "runs:read"] };
        const held = { ...member, actor: "hal", user: "hal", held_to: ["acme/api"] };
        let me: unknown = hubOwner, capsAsked = 0;
        const cap = (subject: string) => ({ scope: "person", subject, usd: 5, spent_usd: 6, unpriced_runs: 0, reached: true });
        const hub = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: async (q) => {
          const u = new URL(q.url), org = u.searchParams.get("org");
          if (u.pathname === "/v1/whoami") return json(me);
          if (u.pathname === "/v1/montrics") { const page = await montricsAs(u)!.json() as { filters: object }; return json({ ...page, filters: { ...page.filters, orgs: ["beta"] }, names: { orgs: { local: "Home Org", beta: "Beta Org" }, teams: {} } }); }
          // a person held to some repositories is refused the three reads, as auth.ts refuses them
          if ((me as { held_to?: unknown }).held_to && ["/v1/org/caps", "/v1/teams/pools", "/v1/runners"].includes(u.pathname)) return json({ error: "whole organisation", code: "whole_organisation" }, 403);
          if (u.pathname === "/v1/org/caps") { capsAsked++; return json({ org: org ?? "local", month: "2026-12", caps: [cap(org ? "bo@beta" : "lee@home"), ...(org ? [] : [{ scope: "project", subject: "acme/api", usd: 50, spent_usd: 4, unpriced_runs: 2, reached: false }])] }); }
          if (u.pathname === "/v1/teams/pools") return json({ teams: [["core", "Core", 1, 0], ["low", "Low", 2, 3], ["idle", "Idle", 0, 0]].map(([team, name, spent_usd, unpriced_runs]) => ({ team, name, pool_usd: 500, spent_usd, unpriced_runs })) });
          if (u.pathname === "/v1/runners") return json({ runners: [[2, 5, "live"], [1, 3, "live"], [4, 4, "stale"]].map(([holding, capacity, state], i) => ({ id: `rn_${i}`, kind: "queue", state, holding, capacity, running: holding })) });
          if (u.pathname === "/v1/queue/settings") return json({ settings: { halted: false, reason: null, max_open: null }, ...(org ? { org: { max_open: 0 } } : {}) });
          return fixed.fetch(q);
        } });
        const limits = async (who: unknown, query: string, ...ready: string[]): Promise<string> => {
          me = who;
          const p = await open(`http://127.0.0.1:${hub.port}/#montrics${query}`, 1280, "light", "[data-testid=montrics-limits]");
          try {
            for (const t of ready) await p.waitForSelector(`[data-testid=montrics-limits] >> text=${t}`); // each is drawn only once who is signed in and the reads are back
            return (await p.evaluate(() => document.querySelector("[data-testid=montrics-limits]")!.textContent)) as string;
          } finally { await p.close(); }
        };
        const has = (t: string, yes: string[], no: string[]) => { for (const w of yes) ok(t.includes(w), `"${w}" is missing: ${t}`); for (const w of no) ok(!t.includes(w), `"${w}" is shown: ${t}`); };
        try {
          has(await limits(hubOwner, "", "Limits shown for Home Org.", "Team Core", "Choose an organisation"), ["Limits shown for Home Org.", "lee@home", "No Hub-wide limit on open queue items is set.", "Choose an organisation to see its own limit."], ["bo@beta"]);
          has(await limits(hubOwner, "?org=beta", "Team budgets are shown for your own organisation only.", "bo@beta", "takes at most"), ["Limits shown for Beta Org.", "bo@beta", "Team budgets are shown for your own organisation only.", "Beta Org takes at most 0 open queue items."], ["Team Core", "lee@home"]);
          has(await limits(reader, "?org=beta", "Spending limits and team budgets are shown for your own organisation only."), ["Spending limits and team budgets are shown for your own organisation only."], ["lee@home", "bo@beta", "Team Core"]);
          has(await limits(hubOwner, "?team=quiet", "Limits shown for Home Org.", "lee@home"), ["(limit reached)", "Spending limits are for the whole organisation and are not split by team."], ["No spending limit", "Team Core"]);
          // the figures, in the words of the Spending limits, Teams and Runners screens: unpriced spend is "at least", and a team that spent nothing is not measured
          has(await limits(admin, "", "acme/api", "Team Idle", "worker slots"), ["at least $4.00 of $50.00", "$6.00 of $5.00 (limit reached)", "Team Low at least $2.00 of $500.00", "Team Idle not measured of $500.00", "3 of 8 worker slots in use on 2 live queue runners."], ["$0.00 of", "queue limit", "open queue items"]);
          const before = capsAsked;
          has(await limits(member, "", "Team Idle", "worker slots"), ["Team Core $1.00 of $500.00", "3 of 8 worker slots"], ["lee@home", "acme/api"]);
          eq(capsAsked, before, "a member's page does not ask for the spending limits");
          me = held;
          const p = await open(`http://127.0.0.1:${hub.port}/#montrics`, 1280, "light", "[data-testid=montrics]");
          try { await p.waitForTimeout(1500); eq(await p.locator("[data-testid=montrics-limits]").count(), 0, "a person held to some repositories is shown no limits"); } finally { await p.close(); }
        } finally { hub.stop(true); }
      });
      // Plants: Remove sends at once with no confirmation; a refused removal says nothing or takes the row away; a goal links to the wrong page.
      await leg("montrics company numbers: a goal links to its page, Remove asks first, a refused removal says why and keeps the row, and a removal reads the page again", async () => {
        const goal = "0123456789abcdef", wide = "wc-0123456789ab", sent: unknown[] = [];
        let gone = false, refuse = true;
        const number = (g: string, metric: string) => ({ org: null, goal: g, goal_name: metric === "Sign-ups" ? "Grow" : null, metric, source: "crm", value: 4, unit: "", measured_at: "2026-12-01T00:00:00Z", received_at: "2026-12-01T00:00:00Z", loki: null });
        const hub = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: async (q) => {
          const u = new URL(q.url);
          if (u.pathname === "/v1/montrics/business" && q.method === "DELETE") {
            sent.push([q.headers.get("content-type"), await q.json()]);
            if (refuse) return json({ error: "there is no such number", code: "not_found" }, 404);
            gone = true; return json({ ok: true });
          }
          if (u.pathname === "/v1/montrics") return json({ ...(await montricsAs(u)!.json() as object), company: { rows: [...(gone ? [] : [number(goal, "Sign-ups")]), number(wide, "Orders")], can: { remove: true } } });
          return fixed.fetch(q);
        } });
        const p = await open(`http://127.0.0.1:${hub.port}/#montrics`, 1280, "light", "[data-testid=montrics-company]");
        try {
          const part = p.locator("[data-testid=montrics-company]"), words = async (): Promise<string> => (await part.textContent()) as string;
          eq(await p.evaluate(() => [...document.querySelectorAll('[data-testid=montrics-company] a[href^="#"]')].map((a) => a.getAttribute("href"))), [`#goal/${goal}`, `#wide/${wide}`], "where each goal leads");
          await part.getByRole("button", { name: "Remove", exact: true }).first().click();
          await part.getByRole("button", { name: "Keep", exact: true }).click();
          eq(sent.length, 0, "nothing is sent before the person confirms");
          await part.getByRole("button", { name: "Remove", exact: true }).first().click();
          await part.getByRole("button", { name: "Confirm removal", exact: true }).click();
          await p.waitForSelector("[data-testid=montrics-company] >> text=there is no such number");
          ok((await words()).includes("Sign-ups: 4"), "the refused number stays");
          eq(sent, [["application/json", { goal, metric: "Sign-ups", source: "crm" }]], "what was asked");
          refuse = false;
          await part.getByRole("button", { name: "Confirm removal", exact: true }).click();
          await p.waitForFunction(() => !document.querySelector("[data-testid=montrics-company]")!.textContent!.includes("Sign-ups: 4"));
          ok((await words()).includes("Orders: 4") && !(await words()).includes("there is no such number"), "the other stays, and the old refusal is gone");
        } finally { await p.close(); hub.stop(true); }
      });
      // Night leg (13.22.0). Plant: Learning.tsx posts twice, or does not read again, and the counts differ.
      await leg("learning U5 U6 U8: by keyboard, Try it and Allow each post once, show the server's sentence and read again; a 409 shows the server's sentence; no sideways scroll at 375 px", async () => {
        const p = await open(`${F}#repo/acme%2Fapi/knowledge`, 375, "light", '[data-testid="learned-note"]');
        try {
          const press = async (name: string, say: string): Promise<void> => { const reads = learnReads, posts = learnPosts.length; await p.getByRole("button", { name, exact: true }).first().press("Enter");
            if (name === "Allow") { const yes = p.locator("dialog[open]").getByRole("button", { name, exact: true }); await yes.waitFor(); eq(learnPosts.length, posts, "nothing is posted before the person says yes"); await yes.press("Enter"); }
            await p.waitForSelector(`text=${say}`); await p.waitForTimeout(400); eq([learnPosts.length - posts, learnReads > reads], [1, say.startsWith("Done")], `${name}: one post, then read again`); };
          await press("Try it", "Done: try.");
          await press("Allow", "Done: allow.");
          learnRefuse = true;
          await press("Allow", "docs has 3 of the 10 settled changes that are needed.");
          const w = (await p.evaluate(() => ({ inner: innerWidth, scroll: document.documentElement.scrollWidth }))) as { inner: number; scroll: number };
          ok(w.scroll <= w.inner, `sideways scroll at 375: ${w.scroll} > ${w.inner}`);
        } finally { learnRefuse = false; await p.close(); }
      });
      await leg("frame D11: by keyboard on a phone, the first Tab offers to skip to the page, the search comes next, then the bar: Home, Work, New and More, which names the other places, Enter opens one, and the search dialog takes the focus and gives it back on Escape", async () => {
        const p = await open(`${F}#needs`, 375, "light", "[data-testid=list-row]");
        const focus = (): Promise<string> => p.evaluate(() => { const e = document.activeElement as HTMLElement; return ["skip", "main", "gsearch"].find((c) => e.classList.contains(c)) ?? e.tagName; });
        await p.keyboard.press("Tab"); eq(await focus(), "skip", "first Tab"); await p.keyboard.press("Enter"); eq(await focus(), "main", "skipped");
        await p.reload(); await p.waitForSelector("[data-testid=list-row]");
        await p.waitForSelector('[data-testid="phone-bar"] button.lk-new'); // New is drawn once the Hub has said this viewer may start work
        await p.keyboard.press("Tab");
        const name = (): Promise<string> => p.evaluate(() => { const e = document.activeElement as HTMLElement, r = e.getBoundingClientRect(); return `${e.getAttribute("aria-label") ?? e.querySelector("svg + span")?.textContent}${r.top >= 0 && r.bottom <= innerHeight + 1 && r.height >= 24 ? "" : " (off the screen)"}`; });
        const names: string[] = [];
        await p.keyboard.press("Tab"); names.push(await name());
        await p.focus('[data-testid="phone-bar"] a');
        for (let i = 0; i < 4; i++) { names.push(await name()); if (i < 3) await p.keyboard.press("Tab"); }
        eq(names, ["Search or do anything", "Home", "Work", "New", "More"], "the top bar, then the phone bar");
        await p.keyboard.press("Enter"); await p.waitForSelector('[data-testid="menu"]');
        eq(await p.evaluate(() => [...document.querySelectorAll('[data-testid="menu"] a[role="menuitem"]')].map((a) => a.textContent)), ["Repositories", "Metrics", "Live", "Settings"], "More");
        await p.keyboard.press("Enter"); await p.waitForFunction(() => location.hash === "#repos" && document.title.startsWith("Repositories") || document.title.includes(" Repositories "));
        await p.focus(".gsearch"); await p.keyboard.press("Enter"); await p.waitForFunction(() => !!document.activeElement?.closest("dialog[open]"));
        await p.keyboard.press("Escape"); await p.waitForFunction(() => !document.querySelector("dialog[open]")); eq(await focus(), "gsearch", "closed, the focus is back on the button"); await p.close();
      });
      // ---- One stream for every tab, gathered events and pushed asks (lib/stream.ts, lib/data.ts). A small Hub that counts what it is asked. Plants (each is the code of
      // 13.99.0, which turns the leg red): a stream per tab; a reload per event; the tick moving on the first answer; reads before the sign-in is known; a 3 s asks poll. ----
      const shared = (o: { hello?: boolean; signedOut?: boolean; slow?: boolean } = {}) => {
        const seen: string[] = [], streams = new Set<ReadableStreamDefaultController<Uint8Array>>(), enc = new TextEncoder(), needsNow = { at: 0, times: 0 };
        let verdict = "VERIFIED";
        const json = (x: unknown, status = 200): Response => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
        const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, o.slow ? ms : 0));
        const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: async (q) => {
          const path = new URL(q.url).pathname;
          if (!path.startsWith("/v1/") && path !== "/health" && !path.startsWith("/auth/")) return new Response(Bun.file(join(dist, path === "/" ? "index.html" : path)));
          seen.push(path);
          if (o.signedOut) return json({ error: "sign in" }, 401);
          if (path === "/v1/stream") {
            let mine!: ReadableStreamDefaultController<Uint8Array>;
            return new Response(new ReadableStream<Uint8Array>({ start: (c) => { mine = c; streams.add(c); c.enqueue(enc.encode(`: connected\n\n${o.hello ? 'event: hello\ndata: {"v":2,"pushes":["run","asks"]}\n\n' : ""}`)); q.signal.addEventListener("abort", () => streams.delete(c)); }, cancel: () => { streams.delete(mine); } }), { headers: { "content-type": "text/event-stream" } });
          }
          if (path === "/v1/runs") { await wait(700); return json({ runs: [row({ run_id: "r1", origin_repo: "acme/api", title: "Round the totals", verdict, status: "completed" })], total: 1, next_cursor: null }); }
          // a reading moment: two readers of the same moment (the shell and Home, which a browser sends one after the other) count once
          if (path === "/v1/needs") { if (Date.now() - needsNow.at > 500) { needsNow.at = Date.now(); needsNow.times++; } await wait(200); return json({ total: 0, next_cursor: null, items: [] }); }
          if (path === "/v1/workspace") return json({ repos: [] });
          if (path === "/v1/open/asks") return json({ asks: [] });
          return json({ error: "not found" }, 404);
        } });
        const say = (frame: string): void => { for (const c of streams) c.enqueue(enc.encode(frame)); };
        return { url: `http://127.0.0.1:${srv.port}/`, streams, seen, needsNow, count: (p: string): number => seen.filter((x) => x === p).length, say, run: (): void => say('event: run\ndata: {"source":"s","run":"r1"}\n\n'), change: (v: string): void => { verdict = v; }, stop: (): void => void srv.stop(true) };
      };
      const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
      const until = async (f: () => boolean, w: string, ms = 8000): Promise<void> => { for (const end = Date.now() + ms; !f(); await sleep(100)) if (Date.now() > end) throw new Error(w); };
      const turnTab = (p: { evaluate: (f: (v: string) => void, v: string) => Promise<unknown> }, v: "hidden" | "visible") => p.evaluate((s: string) => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s }); document.dispatchEvent(new Event("visibilitychange")); }, v);
      await leg("one stream: six tabs open one /v1/stream between them and a click in the sixth is answered; an event reaches every tab; when the holder closes, one other takes over", async () => {
        const hub = shared(), ctx = await b.newContext();
        try {
          const tabs = [];
          for (let i = 0; i < 6; i++) { const p = await ctx.newPage(); p.setDefaultTimeout(8_000); await p.goto(hub.url); await p.waitForSelector(".nav"); tabs.push(p); }
          await sleep(1500);
          eq(hub.streams.size, 1, "streams open with six tabs");
          const at = hub.count("/v1/open/asks");
          await tabs[5]!.click('.nav a[href="#repos"]'); await tabs[5]!.waitForSelector('h1:has-text("Repositories")');
          await until(() => hub.count("/v1/open/asks") >= at, "the sixth tab is not answered");
          const runs = hub.count("/v1/runs"); hub.run();
          await until(() => hub.count("/v1/runs") - runs >= 6, `an event reached ${hub.count("/v1/runs") - runs} of 6 tabs`);
          await tabs[0]!.close();
          await until(() => hub.count("/v1/runs") - runs >= 11 && hub.streams.size === 1, `after the holder closed: ${hub.streams.size} streams`);
        } finally { await ctx.close(); hub.stop(); }
      });
      await leg("events: a cold Home reads /v1/needs once; 30 events in 30 s cause at most 16 reloads and no list read when nothing changed; a changed verdict is read again", async () => {
        const hub = shared({ slow: true }), ctx = await b.newContext(), p = await ctx.newPage();
        try {
          await p.goto(hub.url); await p.waitForSelector(".nav"); await sleep(3000);
          eq(hub.needsNow.times, 1, "times /v1/needs was read for a cold Home");
          const lists = (): number[] => ["/v1/needs", "/v1/work", "/v1/runners", "/v1/views", "/v1/stop", "/v1/programs"].map(hub.count), before = lists(), runs = hub.count("/v1/runs");
          for (let i = 0; i < 30; i++) { hub.run(); await sleep(1000); }
          await sleep(2500);
          const reloads = hub.count("/v1/runs") - runs;
          ok0(reloads >= 5 && reloads <= 16, `${reloads} reloads for 30 events in 30 s`);
          eq(lists(), before, "needs, work, runners, views, stop and programs reads after events that changed nothing");
          hub.change("FAILED"); hub.run();
          await until(() => hub.count("/v1/needs") > before[0]!, "a changed run does not move the tick");
        } finally { await ctx.close(); hub.stop(); }
      });
      // Plant: lib/data.ts pageRead waits for the runs answer (afterRuns) whoever asks.
      await leg("cold Home of a signed-in browser: its list is asked for beside the runs, not after them, and once", async () => {
        const hub = shared({ slow: true }), ctx = await b.newContext(), p = await ctx.newPage();
        try {
          await ctx.addInitScript(() => localStorage.setItem("loki-control-token", "held"));
          await p.goto(hub.url); await p.waitForSelector(".nav"); await sleep(3000);
          eq([hub.seen.indexOf("/v1/needs") < hub.seen.indexOf("/v1/programs"), hub.needsNow.times], [true, 1], "needs before what waits for the runs, and once");
        } finally { await ctx.close(); hub.stop(); }
      });
      await leg("signed out: a tab whose first read is refused starts no read that is keyed on the tick", async () => {
        const hub = shared({ signedOut: true }), ctx = await b.newContext(), p = await ctx.newPage();
        try {
          await p.goto(hub.url); await sleep(3000);
          eq(["/v1/needs", "/v1/runners", "/v1/views", "/v1/stop", "/v1/programs", "/v1/service"].filter((x) => hub.count(x) > 0), [], "read while signed out");
        } finally { await ctx.close(); hub.stop(); }
      });
      await leg("pushed asks: with the hello frame open asks are read when the Hub says so, without it every few seconds; with no tab in view for 30 s the stream closes, and on return it opens and the tab reads once", async () => {
        for (const hello of [false, true]) {
          const hub = shared({ hello }), ctx = await b.newContext();
          await ctx.clock.install();
          const p = await ctx.newPage();
          try {
            await p.goto(hub.url); await p.waitForSelector(".nav"); await sleep(2500);
            const at = hub.count("/v1/open/asks"); await sleep(7000);
            const polled = hub.count("/v1/open/asks") - at;
            if (!hello) { ok0(polled >= 2, `an older Hub is polled: ${polled} reads in 7 s`); continue; }
            eq(polled, 0, "reads in 7 s on a Hub that pushes asks");
            const was = hub.count("/v1/open/asks"); hub.say("event: asks\ndata: {}\n\n");
            await until(() => hub.count("/v1/open/asks") === was + 1, "an asks frame is not read", 2000);
            await turnTab(p, "hidden"); await p.clock.runFor(31_000);
            await until(() => hub.streams.size === 0, "the stream of a tab nobody looks at stays open", 3000);
            const runs = hub.count("/v1/runs"); await turnTab(p, "visible");
            await until(() => hub.streams.size === 1 && hub.count("/v1/runs") === runs + 1, `on return: ${hub.streams.size} streams, ${hub.count("/v1/runs") - runs} reloads`);
          } finally { await ctx.close(); hub.stop(); }
        }
      });
    } finally { await b.close(); fixed.stop(true); standIn.stop(); real.stop(true); busy.stop(true); slow.stop(true); closeHubs(); }
  }
  worked.close?.(); process.env.HOME = was.home; if (was.tmp === undefined) delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES; else process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = was.tmp; rmSync(box, { recursive: true, force: true });
}

// What Loki learned and may do alone (13.22.0): a repository's Knowledge tab, drawn from GET /v1/learning. Night legs U1 to U4 and U7.
// Plants: Learning.tsx draws Allow when `can` is empty (U4); Montrics.tsx drops the kept tile (U1); it drops the cost line (U2).
const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js")), { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
function learnAnswer(can: string[] | null = null, act = true): Record<string, unknown> {
  const tally = { runs: ["e10-a"], n: 3, recurred: 0, verified: 3, settled: 2, kept: 2, taken_back: 0 };
  const note = (id: string, kind_say: string, c: string[]) => ({ id, state: "ready", state_say: "Ready to try", kind: "lesson", kind_say, text: `Run the linter first (${id})`, evidence: "The mistake came back in 2 of 5 runs.", observe: tally, trial: tally, can: can ?? c, why: null, created_at: "2026-12-20T00:00:00Z" });
  const record = { category: "docs", settled: 10, kept: 10, taken_back: 0, meets: true, say: "docs: 10 of the newest 10 were reviewed or checked and stood, none taken back." };
  return { repo: "acme/api", local: true, can_act: act, people: { since: "2026-06-25", merged: 212, reverted: 9, say: "People merged 212 changes here since 2026-06-25 and reverted 9 within 14 days. This is people's own record, not Loki's." },
    loop: { mode: "watch", mode_say: "Loki counts and applies nothing.", runs_read: 5, waiting: 1, say: "Loki read 5 runs here.", note: "", candidates: [note("c1", "a note for the next session", ["try"]), note("c2", "advice about your setup (Loki never applies it)", [])] },
    alone: { repo: "acme/api", say: "Loki may merge nothing by itself here.", kinds: [{ category: "docs", allowed: false, by: null, at: null, taken_back: { at: "2026-12-01T00:00:00Z", why: "it was reverted", pr_url: "https://github.com/acme/api/pull/4", by: null }, record, can: can ?? ["allow"], say: "Loki does not merge docs changes by itself." }],
      log: [{ at: "2026-12-01T00:00:00Z", act: "take_back", category: "docs", by: null, why: "it was reverted", pr_url: null, record: null }] } };
}
await leg("local writer learning uses the exact retained receipt and distinguishes reported repair from restoration", async () => {
  const L = await import(join(ui, "components/Learning.tsx"));
  const program = "a".repeat(16), sha = "f".repeat(64), repo = "acme/api", target = "orders", stage = "preview";
  const id = (x: string) => `ship-20261229T100000Z-${x.repeat(6)}`;
  const ts = (second: string) => `2026-12-29T10:00:${second}.000Z`;
  const now = Date.parse(ts("08"));
  const receipt = { rehearsed: true as const, program, move_id: id("a"), target, environment: stage as "preview",
    assignment_sha256: sha, workspace_sha256: sha, heads_sha256: sha, composite_sha256: sha, review_sha256: sha, protected_sha256: sha };
  const scope = { goal_sha256: program + "f".repeat(48), expectation_sha256: sha, installation_sha256: sha, release_sha256: sha, boundary_sha256: sha };
  const report = { scope: "rehearsal", ...scope, composite_sha256: sha, target, environment: stage, move: receipt.move_id,
    record: id("b"), sha256: sha, generation: 2, samples: 2, value: 1, started_at: ts("03"),
    ended_at: ts("06"), observed_at: ts("07"), expires_at: ts("40") };
  const incident = { miss: id("c"), miss_sha256: sha, state: "awaiting_observation", repair: { record: id("d"), reported_at: ts("02"), reference: "repair-1" } };
  const plan = { rehearsal: true as const, ready: false, held: null, program, target, targets: [target], environment: stage as "preview",
    receipt, steps: [{ service: repo, commit: "a".repeat(40) }, { service: "acme/worker", commit: "b".repeat(40) }],
    writer_evidence: { repo, item_id: "q-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", result_sha256: sha },
    protected_members: [[repo, ".", "a"], ["acme/worker", "worker", "b"]].map(([member, alias, head]) => ({
      alias: alias!, host: "github.example.test", repo: member!, base_ref: "refs/heads/main",
      base_sha: "c".repeat(40), start_sha: "c".repeat(40), head: head!.repeat(40), tree: "d".repeat(40), archive_sha256: sha,
    })),
    observation: { ...scope, observer_sha256: sha, deployed_at: ts("00"), next_generation: 3,
      observation: "missed" as const, promotion_hold: "missed" as const, request_history: { state: "confirmed" as const }, measurement: { ...report, incident } } };
  const read = (p: Parameters<typeof L.localEvidence>[0], n = now) => L.localEvidence(p, repo, program, target, stage, n);
  const missing = read({ ...plan, writer_evidence: undefined }), wrong = read({ ...plan, writer_evidence: { ...plan.writer_evidence, repo: "acme/worker" } });
  const moved = read({ ...plan, receipt: { ...receipt, move_id: id("e") } });
  ok0(!missing && !wrong && !moved, "missing terminal proof, foreign repo and wrong move must remain held");
  const repaired = read(plan);
  const newer = read({ ...plan, writer_evidence: { ...plan.writer_evidence, result_sha256: "e".repeat(64) } });
  const reordered = read({ ...plan, steps: [...plan.steps].reverse() });
  const differentArchive = read({ ...plan, protected_members: plan.protected_members.map((member, n) =>
    n === 0 ? { ...member, archive_sha256: "d".repeat(64) } : member) });
  const reversedRoster = read({ ...plan, protected_members: [...plan.protected_members].reverse() });
  const missingWriter = read({ ...plan, protected_members: plan.protected_members.slice(0, 1) });
  const otherGroup = read({ ...plan, receipt: { ...receipt, protected_sha256: "9".repeat(64) } });
  ok0(!otherGroup && !missingWriter && !!differentArchive && !reversedRoster && !!repaired &&
    JSON.stringify(repaired.pin) !== JSON.stringify(differentArchive.pin),
    "a foreign release, incomplete roster, substituted archive or reordered grant cannot reopen the original pin");
  ok0(!!repaired && !!newer && !!reordered && JSON.stringify(repaired.pin) !== JSON.stringify(newer.pin) &&
    JSON.stringify(repaired.pin) !== JSON.stringify(reordered.pin), "the learning pin must change with terminal output or the ordered heads");
  const restored = { ...plan, observation: { ...plan.observation, observation: "met" as const, promotion_hold: undefined, measurement: { ...report, value: 0,
    incident: { ...incident, state: "target_restored", restored_by: report.record, restored: {
      record: report.record, sha256: sha, started_at: ts("03"), admitted_at: ts("07"),
    } } } } };
  const draw = (evidence: ReturnType<typeof read>) => evidence ? renderToStaticMarkup(createElement(L.LocalLearningSummary, { evidence, stage, target })) : "";
  const miss = draw(repaired), met = draw(read(restored)), stale = draw(read(restored, Date.parse(ts("45"))));
  const oldMiss = draw(read(plan, Date.parse(ts("45"))));
  ok0(oldMiss.includes("missed the target") && oldMiss.includes("promotion check is held") && !oldMiss.includes("observation expired"),
    "a miss past its expiry is still summarized as missed");
  const pending = draw(read({ ...plan, observation: { ...plan.observation,
    observation: "pending", next_generation: 1, promotion_hold: "missing", measurement: undefined, request_history: undefined } }));
  const heldStale = draw(read({ ...restored, observation: { ...restored.observation,
    observation: "stale", promotion_hold: "stale" } }, Date.parse(ts("45"))));
  ok0(miss.includes("missed the target") && miss.includes("Operator-reported repair") && miss.includes("promotion check is held") &&
    !miss.includes("confirmed local restoration"),
    "a reported repair must not close a miss");
  ok0(met.includes("confirmed local restoration") && met.includes("local regression example") &&
    stale.includes("observation expired") && !stale.includes("confirmed local restoration"), "restoration requires a fresh window");
  ok0(pending.includes("Waiting for a signed observation") && pending.includes("promotion check is held") &&
    heldStale.includes("observation expired") && heldStale.includes("promotion check is held"), "missing and stale holds name their observation state");
  for (const promotion_hold of ["missing", "missed", "stale"] as const)
    ok0(!read({ ...restored, observation: { ...restored.observation, promotion_hold } }),
      "a current met report cannot borrow a contradictory promotion hold");
  ok0(!read({ ...restored, observation: { ...restored.observation, measurement: { ...report, scope: "deployment" } } }) &&
    !read({ ...restored, observation: { ...restored.observation, measurement: undefined } }),
    "strong wording requires a locally scoped signed observation");
  ok0(!read({ ...plan, observation: { ...plan.observation, request_history: undefined } }),
    "a measurement whose request history is not confirmed pins no learning");
});
await leg("learning U1 to U4 and U7: the kept number leads with its sentence and the cost line; the three sections; no button that the server did not offer; loading, empty, error and no checkout", async () => {
  const L = await import(join(ui, "components/Learning.tsx")), m = await import(join(ui, "components/Montrics.tsx"));
  const view = (data: unknown, err: unknown = null): string => renderToStaticMarkup(createElement(L.LearningView, { data, err, busy: false, said: null, onRetry() {}, onAct() {} }));
  for (const complete of [false, true]) {
    const line = L.learningMessage({ ok: true, say: complete ? "Reached" : "Check the host", reach_complete: complete });
    const html = renderToStaticMarkup(createElement(L.LearningView, { data: learnAnswer(), err: null, busy: false, said: { ...line, bad: false }, onRetry() {}, onAct() {} }));
    ok0(html.includes(`class="lk-note${complete ? " lk-ok" : ""}" data-testid="note" role="status"><span>${line.t}</span></div>`), "show incomplete cancellation as a warning");
  }
  const h = view(learnAnswer());
  for (const t of ["What Loki learned here", "What Loki may do alone here", "What people&#x27;s own changes show", "Run the linter first (c1)", "Loki never applies it", "taken back", "People, not Loki", ">Try it<", ">Allow<", "it merges one only once a GitHub App ID is signed for the kind", "https://github.com/acme/api/pull/4"]) ok0(h.includes(t), `the tab lacks: ${t}`);
  for (const [why, a] of [["can is empty", learnAnswer([])], ["can_act is false", learnAnswer(null, false)]] as const) ok0(!/>(Try it|Take it back|Allow|Take back)</.test(view(a)), `a button while ${why}`);
  const noted = view({ ...learnAnswer(), review_notes: [{ id: "tb-1", text: "Look again", pr_url: "https://github.com/acme/api/pull/405", number: 405, shown: "x", from: "taken_back" }] });
  ok0(noted.includes(">From #405, which was merged and then taken back</a>") && !noted.includes("From the review of #405"), "a note from a change that was taken back says so"); // plant: ReviewNoteRow ignores n.from
  const back = (act: boolean): string => renderToStaticMarkup(createElement(L.LearningView, { data: { ...learnAnswer(null, act), dropped: [{ id: "d-1", text: "Use <b>tabs</b>", dropped_at: "2026-12-20T10:00:00Z" }] }, err: null, busy: false, said: null, onRetry() {}, onAct() {}, onBringBack() {} }));
  ok0(back(true).includes("Dropped (1)") && back(true).includes("Use &lt;b&gt;tabs") && back(true).includes(">Bring back<") && !back(false).includes(">Bring back<") && !h.includes("Dropped ("), "a dropped note is listed as text, with Bring back only for a person who can act"); // plant: draw the button with no look at can_act
  const agreed = (act: boolean, waits = true): string => renderToStaticMarkup(createElement(L.LearningView, { data: { ...learnAnswer(null, act), approved: [{ id: "a-1", text: "Return <i>it</i>", read: true, say: "Later runs read it." }, { id: "a-2", text: "Long gone", read: false, say: "Replaced by: \"x\". No run reads this one." }], review_notes: waits ? [{ id: "n-1", text: "Throw it", pr_url: "https://github.com/acme/api/pull/7", number: 7, shown: "x", from: "review" }] : [] }, err: null, busy: false, said: null, onRetry() {}, onAct() {}, onApprove() {}, onTakeBackYes() {} }));
  ok0(agreed(true).includes("Approved (2)") && agreed(true).includes("Return &lt;i&gt;it") && agreed(true).includes("No run reads this one.") && (agreed(true).match(/>Take back the yes</g) ?? []).length === 2 && !agreed(false).includes(">Take back the yes<"), "an approved note is listed as text with where it stands, with Take back the yes only for a person who can act"); // plant: draw the button with no look at can_act
  ok0(agreed(true).includes("It replaces an older note") && (agreed(true).match(/type="checkbox"/g) ?? []).length === 1 && !agreed(false).includes('type="checkbox"') && !agreed(true, false).includes('type="checkbox"'), "a waiting note offers the approved notes a run reads as what it replaces"); // plant: offer every approved note
  ok0(agreed(true).includes(">Ends (you can leave this empty)<") && !agreed(false).includes(">Ends (you can"), "a waiting note takes an end with the yes"); // plant: leave the field out
  ok0(view(null).includes('data-testid="loading"'), "loading");
  ok0(view(null, { status: 500, message: "The store is locked." }).includes("The store is locked.") && view(null, { status: 500, message: "x" }).includes(">Try again<"), "error with the retry button");
  ok0(view(null, { status: 403, message: "no" }).includes('data-testid="not-allowed"'), "not allowed here");
  ok0(view({ repo: "a/b", local: false, say: "No checkout of it is on this machine." }).includes("No checkout of it is on this machine."), "local false");
  const empty = learnAnswer() as { loop: { candidates: unknown[] }; alone: { kinds: unknown[] }; people: unknown };
  empty.loop.candidates = []; empty.alone.kinds = []; empty.people = null;
  ok0((view(empty).match(/>Read again</g) ?? []).length === 3, "each empty section has its button");
  const part = view({ ...learnAnswer(), loop: null, loop_say: "What Loki learned here could not be read: the ledger is unreadable" }); // plant: draw loop.say with no check for null
  ok0(part.includes("the ledger is unreadable") && part.includes(">Allow<"), "a part that failed says so and the others are drawn");
  const fig = (id: string, text: string) => ({ id, name: id === "kept" ? "Kept: reviewed or checked, and still standing" : id, value: 2, n: 2, of: 3, text, note: "", change: null, rows: `/v1/montrics/rows?measure=${id}`, unmeasured: null });
  const page = { period: { from: "2026-11-22T00:00:00.000Z", to: "2026-12-22T00:00:00.000Z" }, days: 30, scope: {}, read_at: { runs: new Date().toISOString(), prs: null }, late: [], say: "", cost_per_delivered: "$2.25", cost_per_kept: "Not enough yet",
    six: [fig("delivered", "4"), fig("kept", "Not enough yet: 2 of 3 settled (10 are needed)"), fig("waiting", "3"), fig("not_delivered", "2"), fig("time_to_delivered", "5h"), fig("spent", "$9.00")],
    activity: { sessions: fig("sessions", "7"), pieces: 6, running: fig("running", "1"), lost: fig("lost", "0"), repositories: 2, people: 3 }, weeks: [{ from: "2026-12-14T00:00:00Z", to: "2026-12-21T00:00:00Z", delivered: 3, not_delivered: 1, settled: 3, kept: 2, spent_usd: 4.5, so_far: false }],
    causes: [], waits: [], deploys: { made: fig("deploys", "0"), taken_back: fig("rollbacks", "0"), held: fig("deploys_held", "0") }, time_buckets: [], removed: null, check: { checked_at: null, differences: null, say: "" }, filters: { orgs: [], teams: [], repos: [] }, people_names: false, definitions: [] };
  const mon = renderToStaticMarkup(createElement(m.MontricsView, { page, needs: null, asked: m.askedOf({}), q: m.questionOf(m.askedOf({})), here: {}, onOpen() {}, onFilter() {}, said: null, share() {}, csv() {} }));
  for (const t of ["Not enough yet: 2 of 3 settled (10 are needed)", "Cost per such change: Not enough yet", "Kept: reviewed or checked, and stood", "measure%3Dkept"]) ok0(mon.includes(t), `Montrics lacks: ${t}`);
});

// Loki delivers (13.23.0): the journeys on the Checks tab, the delivery switch on the Delivery tab and the steps of one pull request. Legs V1 to V3 and fixed answers for D8.
// Plants, each applied alone, seen red and restored: Journeys.tsx draws the button row and Confirm with no look at `can` (V1: "a button while can is empty"); Learning.tsx prints the limit
// as $0 in place of limit_say (V2: "the limit is not said as not set"); WorkDetail.tsx draws Undo where can_undo is false (V3: "Undo buttons: got 2 want 1").
function journeysFixed(can: string[] | null = null): Record<string, unknown> {
  const res = (ok: boolean) => ({ ok, say: ok ? "It did what was expected." : "The list was empty.", at: "2026-12-22T09:00:00Z", commit: "a".repeat(40) });
  const j = (id: string, state: string, c: string[]) => ({ id, review: "b".repeat(64), words: `A customer can export invoices (${id})`, expected: "A file with every invoice.", wrong: ["The file is empty."], kind: "http", routes: ["/export"], check: `.loki/journeys/${id}.mjs`, sha256: "0".repeat(64),
    state, by: "ana", at: "2026-12-21T00:00:00Z", shown_to_fail: res(true), head: res(true), live: null, flaky: false, counts: state === "confirmed", can: can ?? c, say: "It counts when it is confirmed." });
  return { repo: "acme/api", journeys: [{ ...j("export", "proposed", ["confirm", "remove"]), coverage: {
    files: ["src/invoices.ts", "src/exports.ts"], path: "/export?kind=pdf", input: "count", limit: 10,
    cases: [{ value: 10, status: 200, body: "<script>invoice</script>" }, { value: 11, status: 422, body: "Too many invoices" }],
  } }, j("login", "changed", ["confirm", "check"])], confirmed: 0, shown_to_fail: 2, can: can ?? ["propose"], say: "Proposing them costs about what one change costs here." };
}
function deliveryFixed(can: string[] | null = null, undo = [true, false]): Record<string, unknown> {
  const step = (n: number, say: string, by: string | null) => ({ n, at: "2026-12-22T09:00:00Z", state: "armed", act: "arm", by, say, ok: true, undo: "disarm", undone: false, ids: {}, trace_id: null, can_undo: undo[n - 1] === true });
  return { repo: "acme/api", available_targets: [{ name: "web", target_sha256: "a".repeat(64), rehearsal: true }], state: { on: false, by: null, targets: [], until: null, limit_usd: null, spent_usd: 0 }, say: "Delivery was never turned on for this repository.", will: ["Arm your host's own merge"], still_yours: ["The yes for production"],
    price: { per_change_usd: null, say: "The price of a change here is not measured." }, limit_say: "not set", journeys: { confirmed: 0, shown_to_fail: 0, say: "No journey is confirmed." }, host: { can_arm: true, say: "The host can merge when the checks pass." },
    changes: [{ change: "7", pr_url: "https://github.com/acme/api/pull/7", title: "Add an export", state: "armed", say: "Waiting for the host to merge it.", waits: null, run_id: "r2", trace_id: null, steps: [step(1, "Asked the host to merge it.", null), step(2, "Sent it to a person.", "ana")] }], batches: [], taken_back: [], can: can ?? ["on"] };
}
const noop = (): void => {};
await leg("delivers V1: the journeys in their four states, their words and facts from fixed data, and no button the server did not offer", async () => {
  const J = await import(join(ui, "components/Journeys.tsx"));
  const view = (data: unknown, err: unknown = null): string => renderToStaticMarkup(createElement(J.JourneysView, { data, err, busy: false, said: null, onRetry: noop, onAct: noop }));
  const h = view(journeysFixed());
  for (const t of ["Journeys this repository must not break", "None are confirmed. Until one is, a person merges every change.", "Proposing them costs about", ">Propose them<", "It passes on the app", "It fails when the feature is taken away", ">Confirm<", ">Confirm again<", "changed since ana confirmed it", ".loki/journeys/export.mjs"]) ok0(h.includes(t), `the part lacks: ${t}`);
  ok0(!/>(Propose them|Confirm|Confirm again|Remove|Check again)</.test(view(journeysFixed([]))), "a button while can is empty");
  for (const t of ["Customer examples", "src/invoices.ts", "src/exports.ts", "/export?kind=pdf", "The limit is <strong>10</strong>", "count=10", "HTTP 200", "&lt;script&gt;invoice&lt;/script&gt;", "count=11", "HTTP 422", "Too many invoices"]) ok0(h.includes(t), `review lacks ${t}`);
  ok0(!h.includes("<script>invoice") && h.indexOf("Too many invoices") < h.indexOf(">Confirm<"), "examples are shown as text before confirmation");
  const ranged = journeysFixed() as any;
  const coverage = ranged.journeys[0].coverage;
  coverage.range = { kind: "linear", min: 10, max: 12, multiplier: -1, offset: 12, prefix: "<stock>", suffix: " units" };
  coverage.cases = [11,12,10].map(value => ({ value, status: 200, body: "<stock>" + (12 - value) + " units" }));
  const reviewTable = view(ranged);
  eq([...reviewTable.matchAll(/<th scope="row">(\d+)<\/th>/g)].map(m => m[1]), ["10","11","12"], "review inputs in numeric order");
  eq(coverage.cases[0].value, 11, "display order preserves the reviewed request order");
  for (const t of ["Every integer from 10 through 12", "3 inputs, 6 local reads", "-1 * count + 12", "Expected responses", "&lt;stock&gt;0 units"])
    ok0(reviewTable.includes(t), "range review lacks " + t);
  ok0(!reviewTable.includes("<stock>") && reviewTable.indexOf("</table>") < reviewTable.indexOf(">Confirm<"), "the complete range precedes confirmation");
  for (const review of [undefined, "", "no", "f".repeat(63)]) {
    const data = journeysFixed() as { journeys: { review?: string }[] };
    for (const j of data.journeys) j.review = review;
    ok0(!/>(Confirm|Confirm again|Remove)</.test(view(data)), "no signing without a review");
  }
  const stale = view(journeysFixed(), { status: 409, message: "Read again." });
  ok0(stale.includes("Try again") && !/Customer examples|>Confirm<|>Remove<|>Propose them<|>Check again</.test(stale), "no stale examples or actions after a failed refresh");
  const api = await import(join(ui, "api.ts")), was = globalThis.fetch, sent: unknown[] = [];
  globalThis.fetch = (async (path: string, init: RequestInit) => { sent.push([init.method, path, JSON.parse(String(init.body))]); return Response.json({ ok: true }); }) as never;
  try {
    const repo = "acme/api", id = "export", review = "b".repeat(64);
    await api.journeysConfirm(repo, id, review);
    await api.journeysRemove(repo, id, review);
    eq(sent, ["confirm", "remove"].map((verb) => ["POST", "/v1/ship/journeys/" + verb, { repo, id, review }]), "sign the journey that was reviewed");
  } finally { globalThis.fetch = was; }
  ok0(view(null).includes('data-testid="loading"'), "loading");
  ok0(view(null, { status: 500, message: "The record is locked." }).includes("The record is locked."), "error");
  ok0(view(null, { status: 403, message: "no" }).includes('data-testid="not-allowed"'), "not allowed here");
});
await leg("delivers V2: the switch is drawn only when the server offers it, and what Loki will do, what stays yours and a limit that is not set are said before the press", async () => {
  const L = await import(join(ui, "components/Learning.tsx"));
  const view = (data: unknown): string => renderToStaticMarkup(createElement(L.DeliverSwitchView, { data, err: null, busy: false, said: null, onRetry: noop, onOn: noop, onOff: noop, onRehearsal: noop }));
  const h = view(deliveryFixed());
  ok0(h.includes("Money limit: not set"), "the limit is not said as not set");
  for (const t of ["Delivery was never turned on for this repository.", "Arm your host", "The yes for production", "not measured", 'role="switch"', "Money limit in dollars (optional)"]) ok0(h.includes(t), `the part lacks: ${t}`);
  ok0(!view(deliveryFixed([])).includes('role="switch"'), "a switch while can is empty");
  eq([L.onAsk("", "", ""), L.onAsk("20", "2027-01-01", "web, api"), L.onAsk("-1", "", "")], [{}, { targets: ["web", "api"], until: "2027-01-01", limit_usd: 20 }, {}], "what is asked");
  const names = [{ name: "web", target_sha256: "a".repeat(64), rehearsal: true }, { name: "api", target_sha256: "b".repeat(64), rehearsal: false }];
  eq(L.reviewedTargets(names, {}), { targets: ["web", "api"], target_sha256: ["a".repeat(64), "b".repeat(64)] }, "blank selects only the displayed settings");
  eq(L.reviewedTargets(names, { targets: ["api"] }), { targets: ["api"], target_sha256: ["b".repeat(64)] }, "subset");
  eq(L.reviewedTargets([], {}), { merge_only: true }, "no targets");
  for (const ask of [L.onAsk("", "", ",,"), L.onAsk("", "", "web,"), { targets: [] }, { targets: ["new"] }, { targets: ["api", "api"] }]) eq(typeof L.reviewedTargets(names, ask), "string", "invalid target");
  const unreadable = view({ ...deliveryFixed(), available_targets: undefined });
  ok0(h.includes("rehearsal only") && unreadable.includes("Refresh targets") && /<button[^>]*role="switch"[^>]*disabled/.test(unreadable), "unknown targets kept delivery off");
  const active = deliveryFixed(["off"]) as any;
  Object.assign(active.state, { on: true, targets: ["web"] });
  const choice = { target: "web", target_sha256: "a".repeat(64), enabled: false, review: "b".repeat(64) };
  ok0(view({ ...active, rehearsal_control: choice }).includes("Review automatic rehearsal"), "review the active local target");
  for (const control of [undefined, { ...choice, review: "" }, { ...choice, target_sha256: "f".repeat(64) }, { ...choice, target: "api" }])
    ok0(!view({ ...active, rehearsal_control: control }).includes("Automatic local rehearsal"), "no rehearsal permission on missing or inconsistent settings");
  ok0(!view({ ...active, available_targets: [{ ...names[0], rehearsal: false }], rehearsal_control: choice }).includes("Review automatic rehearsal"), "no automatic offer on a deployment");
  const staged = (approvers: string[], say: string, rehearsal = false) => view({ ...active, batches: [{ target: "web", commit: "3".repeat(40), changes: ["7"], approvers, rehearsal, say }] });
  const waits = "1 change is on staging of web and waits for a yes.", rehearsed = "The staging rehearsal of web passed. A named approval is required for the production rehearsal.";
  ok0(staged(["ana", "bo"], waits).includes(`${waits} The yes to production comes from ana or bo.`), "a staged build names who says yes");
  ok0(staged([], waits).includes(`${waits} Nobody is named to say yes to production yet. Add a person under production.approvers in .loki/policies.json.`), "a staged build with nobody named says so, and where to name one");
  ok0(staged(["ana"], rehearsed, true).includes(`${rehearsed} The yes to production comes from ana.`), "a rehearsal batch says both");
  const named = view({ ...active, repo: "code.test/acme/api", can: [], batches: [{ target: "web", commit: "3".repeat(40), changes: ["7"], approvers: ["ana"], you: true, say: waits }] });
  ok0(named.includes("Say yes or look first") && named.includes(encodeURIComponent("delivery:acme/api:web:")), "a named approver is linked to the card, which drops any code host");
  const said = view({ ...active, batches: [{ target: "web", commit: "3".repeat(40), changes: ["7"], approvers: ["ana"], yes_by: "ana", say: waits }] });
  ok0(said.includes("Target web: ana said yes; the next delivery pass puts it live.") && !said.includes(waits), "a recorded yes is not asked for again");
  const W = await import(join(ui, "components/WorkDetail.tsx"));
  const step = (b: object) => renderToStaticMarkup(createElement(W.DeliveryStepsView, { change: (deliveryFixed() as any).changes[0], repo: "acme/api", batches: [{ target: "web", commit: "3".repeat(40), changes: ["7"], approvers: ["ana", "bo"], say: waits, ...b }], onRetry: noop, onUndo: noop }));
  ok0(step({}).includes("The yes to production comes from ana or bo.") && !step({}).includes("Review this build"), "the person waiting is told whom to ask");
  ok0(step({ approvers: [] }).includes("Nobody is named to say yes to production yet."), "or that nobody is named");
  ok0(step({ you: true }).includes("Review this build for production") && step({ yes_by: "ana" }).includes("ana said yes; the next delivery pass puts it live."), "the approver's link, and a recorded yes");
});
await leg("delivers V3: one line a step with who did it, and Undo only where can_undo is true", async () => {
  const W = await import(join(ui, "components/WorkDetail.tsx"));
  const view = (undo: boolean[]): string => renderToStaticMarkup(createElement(W.DeliveryStepsView, { change: (deliveryFixed(null, undo) as { changes: unknown[] }).changes[0], onRetry: noop, onUndo: noop }));
  const h = view([true, false]);
  for (const t of ["Waiting for the host to merge it.", "Asked the host to merge it.", "Loki", "ana"]) ok0(h.includes(t), `the steps lack: ${t}`);
  eq([(h.match(/>Undo</g) ?? []).length, (view([false, false]).match(/>Undo</g) ?? []).length], [1, 0], "Undo buttons");
});
await leg("delivery: no permission inferred from a verdict, an obsolete merge request, a rehearsal or missing deployment evidence", async () => {
  const { deliveryLine } = await import(join(ui, "lib/ship.ts"));
  const change = (deliveryFixed() as any).changes[0];
  const say = (o: any) => deliveryLine({ ...change, ...o });
  eq(say({ state: "answered", waits: "Required status is missing." }), "Required status is missing.", "hold reason");
  ok0(say({ head: "a", armed_head: "b" }).includes("cannot be matched"), "another head was armed");
  eq(say({ state: "waiting_for_yes", auto_rehearse: true, say: "Automatic local rehearsal pending." }),
    "Automatic local rehearsal pending.", "a scheduled rehearsal does not ask the user to approve it");
  ok0(say({ state: "stayed", live_at: null }).includes("No production deployment"), "merge without a production target");
  ok0(say({ state: "live", live_at: "2026-12-22", rehearsal: true }).includes("local rehearsal"), "rehearsal alone");
  const W = await import(join(ui, "components/WorkDetail.tsx"));
  const step = change.steps[0];
  eq(W.sameSteps([step, { ...step, state: "stopped" }, { ...step, act: "disarm" }]).length, 3, "distinct state transitions with identical words");
});
await leg("live checks: a skipped line or a missing measurement is never counted as a pass", async () => {
  const D = await import(join(ui, "components/Deploys.tsx"));
  const view = (states: string[]) => renderToStaticMarkup(createElement(D.Checks, { c: {
    health: { status: "unchecked", note: "No address" }, scripts: [], errors: { state: "watched", note: "No count" },
    lines: { note: "Run checks", lines: states.map((state, i) => ({ n: i + 1, line: "Check", state, reason: state === "shown" ? "" : "Route missing" })) },
  } }));
  const partial = view(["shown", "not_run"]);
  ok0(!partial.includes(">Passed<") && partial.includes(">Incomplete<") && partial.includes("Route missing"), partial);
  eq([(view(["shown"]).match(/>Passed</g) ?? []).length, view(["not_shown"]).includes(">Failed<"), view([]).includes(">Passed<")], [1, true, false], "complete, failed and empty");
});

await leg("Live recovery uses the exact signed move, separates unconfirmed rollback from recovery and never offers a new action", async () => {
  const D = await import(join(ui, "components/Deploys.tsx"));
  const now = { deploy: "second", state: "held", target: "shop", environment: "staging", commit: "a" };
  const check = { health: { status: "healthy" }, scripts: [], errors: { state: "not read" } };
  const data = { end: "held", decision: { reason: "Price mismatch" }, checks: { ...check, lines: { lines: [{ n: 2, state: "not_shown", reason: "Tax missing <b>" }] } } };
  const row = { ...now, id: "second", kind: "deploy", trusted: true, data };
  const draw = (lines: object[], patch = {}) => renderToStaticMarkup(createElement(D.Recovery, { now: { ...now, ...patch }, lines }));
  const held = draw([row]);
  ok0(held.includes("Before accepting") && held.includes("Price mismatch") && held.includes("Recheck step 2") && held.includes("Tax missing &lt;b&gt;") && !/<button|<a |<form/.test(held), held);
  for (const wrong of [{ id: "first" }, { trusted: false }, { target: "cart" }, { environment: "production" }, { data: { ...data, rehearsal: true } }]) {
    const missing = draw([{ ...row, ...wrong }]);
    ok0(missing.includes("No signed move matches") && !missing.includes("Price mismatch"), missing);
  }
  eq([draw([row], { rehearsal: true }), draw([row], { state: "live" })], ["", ""], "no alarm on rehearsal or ordinary live build");
  const rollback = { ...row, kind: "rollback", commit: "b", data: { end: "held", rolled_back: { unseen: true, to: "a" } } };
  const restored = { ...rollback, data: { end: "rolled back", rolled_back: { to: "a", ok: true } } };
  ok0(draw([rollback]).includes("Only the repository change is confirmed"), "unobserved rollback");
  ok0(draw([{ ...rollback, data: { end: "started" } }], { state: "unknown" }).includes("Check the rollback"), "interrupted rollback");
  ok0(draw([restored], { state: "live" }).includes("Confirm recovery"), "follow up after restoration");
  eq(draw([restored], { state: "live", commit: "b" }), "", "different running revision");
  const retry = { ...row, kind: "accept", id: "third", data: { end: "held", accepts: "second", data_back: { note: "Migration stopped" } } };
  ok0(draw([retry, rollback]).includes("Migration stopped") && !draw([rollback, retry]).includes("Migration stopped"), "only later acceptance failure matters");
  ok0(!draw([{ ...retry, data: { ...retry.data, accepts: "first" } }, row]).includes("Migration stopped"), "another move's acceptance failure is not borrowed");
  ok0(draw([{ ...row, data: { checks: check } }]).includes("Restore the error measurement"), "missing error counts");
  ok0(draw([{ ...row, data: { checks: { ...check, errors: { state: "watched", new_errors: 5, allowed: 2 } } } }]).includes("Compare new errors"), "excess errors");
});

// Montrics (the page of numbers): its addresses, its filters and its states. The numbers are the Hub's (the montrics legs of control-hub.ts); the page prints them as sent.
await leg("montrics page: the old Results addresses open it at their figure, the menu names it, and the page prints what it is sent, with the empty state and the filters from the address", async () => {
  const router = await import(join(ui, "lib/router.ts")), nav = await import(join(ui, "lib/nav.ts")), m = await import(join(ui, "components/Montrics.tsx"));
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
  const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  eq(nav.MENU.map((x: { label: string }) => x.label), ["Home", "Work", "Repositories"], "three entries; Montrics is under More");
  for (const [h, open] of [["#results/spend", "spent"], ["#spend", "spent"], ["#causes", "not_delivered"], ["#results/failures", "not_delivered"], ["#results/delivery", "standing_known"], ["#deploys?tab=scorecard", "standing_known"]] as const)
    eq([router.parse(h).hub, router.parse(h).query?.["open"], nav.menuOf(router.parse(h))], ["montrics", `/v1/montrics/rows?measure=${open}`, "more"], h);
  eq([router.parse("#results").hub, router.parse("#org/company").hub, router.parse("#montrics?repo=a%2Fb").query], ["montrics", "montrics", { repo: "a/b" }], "plain addresses");
  eq(m.periodOf({ period: "30", from: "", to: "" }, Date.UTC(2026, 11, 21, 12)), { from: "2026-11-22T00:00:00.000Z", to: "2026-12-22T00:00:00.000Z" }, "30 days end at the end of today, UTC");
  eq(m.periodOf({ period: "dates", from: "2026-12-01", to: "2026-12-03" }), { from: "2026-12-01T00:00:00.000Z", to: "2026-12-04T00:00:00.000Z" }, "two dates: to is exclusive");
  eq(m.askedOf({ open: "https://x/y", period: "9", by: "person" }), { period: "30", from: "", to: "", org: "", team: "", repo: "", goal: "", by: "person", open: "" }, "an address that is no rows address is dropped");
  const fig = (id: string, n: number, text: string, change: string | null = null) => ({ id, name: id, value: n, n, of: null, text, note: `note ${id}`, change, rows: `/v1/montrics/rows?measure=${id}`, unmeasured: null });
  const page = { period: { from: "2026-11-22T00:00:00.000Z", to: "2026-12-22T00:00:00.000Z" }, before: { from: "a", to: "b" }, days: 30, scope: {}, tz: "UTC", read_at: { runs: new Date().toISOString(), prs: null }, late: [], say: "Loki delivered 4 pieces of work.",
    six: [fig("delivered", 4, "4", "2 more than the 30 days before"), fig("kept", 2, "Not enough yet: 2 of 3 settled (10 are needed)"), fig("waiting", 3, "3 now"), fig("not_delivered", 2, "2"), fig("time_to_delivered", 4, "5h"), fig("spent", 4, "$9.00")], cost_per_delivered: "$2.25", cost_per_kept: "$4.50",
    activity: { sessions: fig("sessions", 7, "7"), pieces: 6, running: fig("running", 1, "1"), lost: fig("lost", 0, "0"), repositories: 2, people: 3 }, weeks: [{ from: "2026-12-14T00:00:00Z", to: "2026-12-21T00:00:00Z", delivered: 3, not_delivered: 1, settled: 3, kept: 2, spent_usd: 4.5, so_far: false }],
    causes: [{ cause: "Not known", whose: "not known", n: 2, rows: "/v1/montrics/rows?measure=not_delivered&cause=Not+known" }], waits: [], deploys: { made: fig("deploys", 0, "0"), taken_back: fig("rollbacks", 0, "0"), held: fig("deploys_held", 0, "0") }, time_buckets: [], removed: null,
    check: { checked_at: null, differences: null, say: "Not checked yet" }, filters: { orgs: [], teams: [], repos: ["a/b"] }, people_names: false, definitions: [] };
  const draw = (p: unknown, cost?: unknown, needs?: unknown): string => renderToStaticMarkup(createElement(m.MontricsView, { page: p, cost, needs, asked: m.askedOf({}), q: m.questionOf(m.askedOf({})), onOpen() {}, onBy() {}, onFilter() {}, said: null, share() {}, csv() {} }));
  const h = draw(page);
  for (const t of ["Loki delivered 4 pieces of work.", "2 more than the 30 days before", "Not enough yet: 2 of 3 settled (10 are needed)", "Too few to say", "Cost per accepted change", "Are we delivering, week by week?", "Why was work not delivered?", "Is cost under control?", "Where does it go well, and where not?", "A week starts on Monday, UTC"])
    ok0(h.includes(t), `the page lacks: ${t}`);
  const cost = { accepted: 4, tries: 6, known_usd: 9, missing: 0, total_usd: 9, per_accepted_usd: 2.25, stages: [] };
  ok0(draw(page, cost).includes("$2.25"), "the cost of an accepted change is the one the Hub sends");
  ok0(draw(page, { ...cost, missing: 1, total_usd: null, per_accepted_usd: null }).includes("Full cost unavailable"), "a cost with a missing price is not said as a figure");
  ok0(!h.includes(">People<"), "People is offered only when the Hub says names are on");
  ok0(draw({ ...page, people_names: true }).includes(">People<"), "People is offered when the Hub says names are on");
  const none = draw({ ...page, six: page.six.map((f) => ({ ...f, n: 0, value: 0 })), activity: { ...page.activity, sessions: fig("sessions", 0, "0") } }, undefined, { count: 0, items: [], groups: { harm: 0 } });
  ok0(none.includes("No work activity in this period") && none.includes("Choose a wider period") && none.includes(">See all work<"), "the empty state names the next step");
});

// Display faults seen on the 13.23.0 demo, each from fixed data.
await leg("fix U1: a result says what is done, and what is left only when something is", async () => {
  const model = await import(join(ui, "lib/model.ts"));
  eq([model.resultSay({ done: "all 3 things asked for are proven", left: "nothing" }), model.resultSay({ done: "two of 3 are proven", left: "1 thing" })], ["All 3 things asked for are proven", "Two of 3 are proven. Left: 1 thing"], "result");
});
await leg("fix U2: a taken back change says so with the revert link; steps that read the same are one line", async () => {
  const W = await import(join(ui, "components/WorkDetail.tsx"));
  const note = renderToStaticMarkup(createElement(W.TakenBackNote, { back: { at: "2026-12-21T00:00:00Z", by: null, journey: true, revert: "https://github.com/acme/api/pull/9" } }));
  ok0(note.includes("Taken back") && note.includes("a journey failed on the live app") && note.includes('href="https://github.com/acme/api/pull/9"'), note);
  const step = (n: number, say: string, by: string | null = null) => ({ n, say, by, ok: true, undone: false });
  eq(W.sameSteps([step(1, "a"), step(2, "a"), step(3, "a", "ana"), step(4, "b"), step(5, "a")]).map((g: unknown[]) => g.length), [2, 1, 1, 1], "groups");
});
await leg("fix U3: several targets are one block that says once what the app is, and no button moves a build when the server listed none", async () => {
  const A = await import(join(ui, "components/AppDoor.tsx"));
  const h = renderToStaticMarkup(createElement(A.AppDoors, { repo: "acme/api", notThis: true, doors: ["api", "checkout", "lookup"].map((target) => ({ target, open: null, actions: [] })) }));
  eq([h.split("not this change").length - 1, (h.match(/data-testid="door-target"/g) ?? []).length, h.includes("Put it")], [1, 3, false], "one block");
});
await leg("fix U5: a change on the Delivery tab opens its work in the Hub, the pull request beside it; GitHub is named by its title", async () => {
  const L = await import(join(ui, "components/Learning.tsx")), gh = await Bun.file(join(ROOT, "loki-ts/src/integrations/github.ts")).text();
  const d = deliveryFixed() as { state: { on: boolean } };
  d.state.on = true;
  const h = renderToStaticMarkup(createElement(L.DeliverSwitchView, { data: d, err: null, busy: false, said: null, onRetry: noop, onOn: noop, onOff: noop }));
  ok0(/href="#work\/r2"[^>]*>Add an export</.test(h) && /href="https:\/\/github.com\/acme\/api\/pull\/7"[^>]*>Pull request</.test(h), h);
  ok0(gh.includes('title: "GitHub"'), "the GitHub host has no title");
});
await leg("fix U7: a split by repository drops the owner all rows share, and never cuts a name", async () => {
  const m = await import(join(ui, "components/Montrics.tsx"));
  eq([m.oneOwner(["a/x", "a/y", "(none)"]), m.oneOwner(["a/x", "b/y"])], ["a", null], "owner");
  eq([renderToStaticMarkup(createElement("p", null, m.splitName("a/x", "a"))), renderToStaticMarkup(createElement("p", null, m.splitName("b/y", null)))], ['<p><span title="a/x">x</span></p>', '<p><span title="b/y">b/<br/>y</span></p>'], "names");
});
await leg("explained: the newest explanation is read, a remark carries the part and the person's words, and a refusal stands in place of the field", async () => {
  const E = await import(join(ui, "components/Explained.tsx")), det = await import(join(ui, "lib/detail.ts"));
  const { reviewSinceView } = await import(join(ROOT, "packages/control-plane/src/server/runs.ts"));
  const judge = (seq: number, data: Record<string, unknown>) => ({ seq, ts: "", type: "judge", stage: "pr", data });
  const events = [judge(1, { key: "explain", parts: [{ says: "Old.", at: "a.ts" }] }), judge(2, { key: "explain", parts: [{ says: "New.", at: "a.ts" }, { says: 1 }], ran: [{ name: "test", result: "pass" }] })];
  eq(E.explainedOf(events), { parts: [{ says: "New.", at: "a.ts" }], ran: [{ name: "test", result: "pass" }] }, "the newest");
  eq(E.explainedOf([judge(1, { key: "other", parts: [] })]), null, "another judge call");
  eq([E.remarkNote({ says: "S.", at: "a.ts" }, "   "), E.remarkNote({ says: "S.", at: "a.ts" }, " do x ")], ["", 'About a.ts: "S."\ndo x'], "the direction");
  const why = (o: Record<string, unknown>): string | null => E.noRemarkWhy({ refused: null, prState: "open", rerun: true, ...o });
  ok0(why({}) === null && why({ refused: "No." }) === "No." && /merged/.test(why({ prState: "merged" }) ?? "") && /closed/.test(why({ prState: "closed" }) ?? "") && /Keep your remark on a line of the change below/.test(why({ rerun: false }) ?? ""), "why no remark");
  const h = renderToStaticMarkup(createElement(E.Explained, { events, instead: "Not from here.", send: async () => null }));
  ok0(h.includes("Not from here.") && !h.includes("<button") && !h.includes("<textarea"), h);
  eq(renderToStaticMarkup(createElement(E.Explained, { events: [], instead: null, send: async () => null })), "", "nothing to say");
  ok0(det.keepEvent(judge(1, {})), "judge is not kept by the page");
  const moved = reviewSinceView([{ type: "review.moved", data: { say: "Read whole.", untouched: ["a finding", 1] } }]);
  eq([moved?.read, moved?.untouched, reviewSinceView([])], ["Read whole.", ["a finding"], null], "review.moved alone is shown");
});

await leg("review road: words from outside are text, a remark Loki wrote starts nothing, a verdict that cannot be given here shows the sentence and the link, and no part draws raw markup", async () => {
  const E = await import(join(ui, "components/Explained.tsx")), V = await import(join(ui, "lib/review.ts"));
  eq(V.patchLines(["@@ -1,2 +1,2 @@", " a", "-b", "+c"]), [{ n: null, sign: " ", text: "@@ -1,2 +1,2 @@" }, { n: 1, sign: " ", text: "a" }, { n: null, sign: "-", text: "b" }, { n: 2, sign: "+", text: "c" }], "patch lines");
  for (const f of ["components/Run.tsx", "components/Explained.tsx", "lib/review.ts"]) ok0(!readFileSync(join(ui, f), "utf8").includes("dangerouslySetInnerHTML"), `${f} draws raw markup`);
  const bad = "<img src=x onerror=1>";
  const remark = { id: "host:11", origin: "host", path: "a.ts", side: "+", line_from: 3, line_to: 3, quote: [bad], words: bad, by: "kim", at: "2026-01-02T03:04:05Z", state: "kept", run: null, answer: null, replies: [{ by: "kim", words: bad, at: "", loki: false }], resolved: false, url: null };
  const thread = (o: Record<string, unknown>): string => renderToStaticMarkup(createElement(E.RemarkThread, { workId: "w", remark: { ...remark, ...o }, onDone: noop }));
  ok0(!thread({}).includes("<img") && thread({}).includes("Have Loki answer this"), "a remark of the code host");
  ok0(!thread({ loki: true }).includes("<button"), "Loki's own remark offers a start");
  const road = { read: { n: 1, of: 3 } }, verdict = { can: "Not from here.", as: null, on: null, head: null, last: null, url: "https://github.com/acme/api/pull/7" };
  const end = (o: Record<string, unknown>): string => renderToStaticMarkup(createElement(E.ReviewEnd, { workId: "w", road, remarks: { rows: [], kept: 0, host: { read: true, say: null }, can_remark: true, can_send: true, verdict: { ...verdict, ...o } }, onDone: noop }));
  const no = end({}), yes = end({ can: true, as: "kim", on: "github.com", head: "a".repeat(40) });
  ok0(end({ can: true, as: "kim", on: "github.com" }).includes("The current pull request head is unknown.") && !end({ can: true, as: "kim", on: "github.com" }).includes(">Approve<"), "no approval without the head that was read");
  ok0(no.includes("Not from here.") && no.includes('href="https://github.com/acme/api/pull/7"') && !no.includes(">Approve<") && no.includes("2 files are not marked as read."), no);
  ok0(yes.includes("You answer as kim on github.com.") && yes.includes("Approve") && yes.includes("Ask for changes"), yes);
  const bare = renderToStaticMarkup(createElement(E.ReviewEnd, { workId: "w", road: {}, remarks: { rows: [], kept: 0 }, onDone: noop }));
  ok0(!bare.includes(">Approve<"), "an answer without the verdict part offers no approval");
  ok0(thread({ replies: undefined, quote: undefined }).includes("Have Loki answer this"), "a remark without its newer fields is still drawn");
});

await leg("log view: Follow and Wrap say whether they are on", async () => {
  const R = await import(join(ui, "components/Run.tsx"));
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js")), { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const html = renderToStaticMarkup(createElement(R.LogView, { groups: [], running: true }));
  for (const name of ["Follow the newest line", "Wrap long lines"]) ok0(new RegExp(`<button(?=[^>]*aria-pressed="true")[^>]*aria-label="${name}"`).test(html), `${name}: no pressed state`);
});

// Plants to turn this leg red: kept ignores who; clearKept is removed from the 401 branch of lib/data.ts; "Opening" is put back in App.tsx alone.
await leg("first second: a kept list is shown only to the sign-in that kept it, sign out empties it, and no screen says Opening", async () => {
  const data = await import(join(ui, "lib/data.ts")), st = await import(join(ui, "components/Status.tsx"));
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js")), { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const g = globalThis as { localStorage?: unknown; sessionStorage?: unknown }, was = [g.localStorage, g.sessionStorage];
  // a stand-in store whose keys are its own properties, as Object.keys(localStorage) reads them
  const store = (set?: () => never): Record<string, string> => Object.create({
    getItem(this: Record<string, string>, k: string) { return Object.hasOwn(this, k) ? this[k]! : null; },
    setItem(this: Record<string, string>, k: string, v: string) { if (set) set(); this[k] = v; },
    removeItem(this: Record<string, string>, k: string) { delete this[k]; },
  }) as Record<string, string>;
  try {
    const s = store(); g.localStorage = s; g.sessionStorage = store();
    s["loki-control-token"] = "one"; s["loki-control-theme"] = "dark";
    data.keep("home.needs", [1]);
    const k = data.kept("home.needs"); eq([k?.v, typeof k?.at], [[1], "number"], "kept");
    ok0(!s["loki.kept.home.needs"]!.includes('"one"'), "the token is stored");
    s["loki-control-token"] = "two"; eq([data.kept("home.needs"), "loki.kept.home.needs" in s && Object.hasOwn(s, "loki.kept.home.needs")], [null, false], "another sign-in");
    data.keep("repos", [2]); data.clearKept(); eq(Object.keys(s).sort(), ["loki-control-theme", "loki-control-token"], "sign out");
    s["loki.kept.repos"] = "{"; eq(data.kept("repos"), null, "a half written record");
    g.localStorage = store(() => { throw new Error("full"); }); data.keep("repos", [1]); eq(data.kept("repos"), null, "storage full");
  } finally { [g.localStorage, g.sessionStorage] = was; }
  const draw = (c: unknown, p: Record<string, unknown>): string => renderToStaticMarkup(createElement(c, p));
  eq([draw(st.AsOf, { at: null }), draw(st.StillReading, { what: "the work list", on: true })], ["", ""], "nothing to say yet");
  ok0(draw(st.AsOf, { at: Date.now() - 1_200_000 }).includes("as of 20 minutes ago") && draw(st.AsOf, { at: Date.now() - 120_000 }) === "", "the age of a kept list, only when it is old");
  ok0(draw(st.Bar, { w: "l" }).includes("lk-greybar is-l"), "the grey bar");
  for (const f of ["App.tsx", "components/Status.tsx"]) ok0(!/Opening/.test(readFileSync(join(ui, f), "utf8")), `${f} says Opening`);
  const html = readFileSync(join(ui, "../index.html"), "utf8"), root = html.slice(html.indexOf('<div id="root">'), html.indexOf("<script"));
  for (const c of ["lk-side", "lk-new", "lk-ask", "lk-startbox"]) ok0(root.includes(c), `the static frame lacks ${c}`);
  ok0(html.split("<script").length === 2 && html.includes('<script type="module"'), "one script, the module");
  const lib = readFileSync(join(ui, "lib/data.ts"), "utf8");
  ok0(/status === 401 \|\| status === 403\) clearKept\(\)/.test(lib), "a 401 or a 403 leaves the kept lists");
  // Plant: useNeeds returns the last answer whatever filter it was for; then a list for one person is kept as the whole.
  ok0(lib.includes("const a = got?.of === of ? got.a : null;") && !/\bsetA\(/.test(lib.slice(lib.indexOf("export function useNeeds"), lib.indexOf("export interface WorkIndexState"))), "the answer to one filter is shown and kept as the answer to another");
});

// The calm Hub: Home, the frame, a piece of work, the Work list, a repository's About and Settings, each drawn from fixed data. Written with them, not run on the day.
{
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js")), { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const draw = (c: unknown, p: Record<string, unknown>): string => renderToStaticMarkup(createElement(c, p)), noop = (): void => {};
  const src = (f: string): string => readFileSync(join(ui, f), "utf8");
  (globalThis as Record<string, unknown>).location ??= { hash: "", origin: "http://127.0.0.1", hostname: "127.0.0.1", reload: () => undefined };
  const none = { items: [], total: 0, next_cursor: null, can: { answer: true }, others: 0 };
  const list = (rows: unknown[] = []) => ({ rows, asOf: null, error: null, onRetry: noop });
  // Plant: actionFailure returns e.message for a TypeError, or Short in Home.tsx draws "Nothing is running." from a kept empty list.
  await leg("hub: a lost reply is unconfirmed, a refusal stays a refusal, and a stale list carries its time", async () => {
    const data = await import(join(ui, "lib/data.ts")), api = await import(join(ui, "api.ts")), { HomeView } = await import(join(ui, "components/Home.tsx"));
    const lost = "The Hub did not confirm this. It may already have happened. Check the item before you try again.";
    eq(data.actionFailure(new TypeError("Failed to fetch")), lost, "a dropped reply");
    eq(data.actionFailure(new api.HttpError(500, "The control service hit an error.")), lost, "a server failure");
    eq(data.actionFailure(new api.HttpError(409, "The plan changed. Read it again.")), "The plan changed. Read it again.", "a refusal");
    eq(data.actionFailure(new Error("Pick one first.")), "Pick one first.", "a local check");
    const view = (running: object, needs: object = {}): string => draw(HomeView, { needs: { a: none, error: null, loading: false, onRetry: noop, onDone: noop, ...needs }, running, done: list(), total: 1, canStart: false, repos: [], onStarted: noop, onMore: noop, repo: null });
    // only the selected tab would say the list is empty, so the address picks it
    const loc = (globalThis as unknown as { location: { hash: string } }).location, was = loc.hash;
    try {
      loc.hash = "#home?flow=running";
      ok0(view(list()).includes("Nothing is running"), "a current empty list says so");
      ok0(!view({ ...list(), asOf: Date.now() - 1000 }).includes("Nothing is running"), "an empty list from memory is claimed as current");
    } finally { loc.hash = was; }
    const stale = view(list(), { a: { ...none, items: [], total: 0 }, error: "Failed to fetch", readAt: Date.now() - 180_000 });
    ok0(stale.includes("Could not refresh:") && stale.includes("Showing the list read") && stale.includes("3m ago"), "a failed refresh does not say when the list was read");
    ok0(/<p class="lk-quiet" role="status">/.test(stale), "the failed refresh is not announced");
  });
  // Plant: put `.catch(() => [])` back on the caps read, or draw "Nothing failed" from an empty causes list.
  await leg("hub: what was not read is said as not read", async () => {
    const { NeedsView } = await import(join(ui, "components/NeedsYou.tsx")), st = await import(join(ui, "components/Status.tsx")), model = await import(join(ui, "lib/model.ts"));
    const view = (p: object): string => draw(NeedsView, { a: null, loading: false, onRetry: noop, onDone: noop, ...p });
    ok0(view({ error: "Failed to fetch" }).includes("Decisions could not be read: Failed to fetch"), "a list never read is not a refresh");
    ok0(view({ error: "Forbidden", denied: true }).includes("may not read these decisions"), "denied is its own state");
    eq(model.tabTitle(0, "Home", true), "(?) Home - Loki Hub", "an unread count is not zero");
    ok0(draw(st.Count, { n: null, say: "need you" }).includes("not read, need you"), "the badge says unknown");
  });
  // Plant: drop missed_at from outcomeReading, or word a reading without its environment.
  await leg("hub: a last reading keeps its miss beside the recovery and names its environment", async () => {
    const model = await import(join(ui, "lib/model.ts"));
    const last = { metric: "errors", value: 1, target: 2, direction: "decrease", observed_at: "2026-12-28T00:00:00.000Z", missed_at: "2026-12-20T00:00:00.000Z" };
    eq(model.outcomeReading({ state: "stale", environment: "staging", last }), "Last reading in staging, 2026-12-28: errors was 1, meeting the target of at most 2. It missed the target on 2026-12-20; this later reading meets it.", "recovered");
    ok0(model.outcomeReading({ state: "stale_missed", environment: null, last: { ...last, value: 3 } }).includes("missing the target of at most 2. It first missed on 2026-12-20."), "still missed");
    eq(model.outcomeReading({ state: "unavailable", environment: null }), "", "no reading, no words");
  });
  // Plant: word spent_usd without "at least" when runs are unpriced, or drop the unread sentence.
  await leg("hub: a partial sum is a floor and an uncompared goal is not no overlap", async () => {
    const { Overlaps } = await import(join(ui, "components/WorkList.tsx")), { SetAside } = await import(join(ui, "components/Org.tsx"));
    const o = draw(Overlaps, { o: { shared: [{ repo: "acme/api", goals: [{ program_id: "a".repeat(16), goal: "One." }, { program_id: "b".repeat(16), goal: "Two." }] }], unread: 1 } });
    ok0(o.includes(`#goal/${"a".repeat(16)}`) && o.includes(`#goal/${"b".repeat(16)}`) && o.includes("could not be compared"), "both goals linked and the unread one said");
    ok0(draw(SetAside, { rows: [{ run_id: "r1", person: "ana", repo: "acme/api", usd: 3 }], onRelease: async () => {} }).includes("Release the money set aside for run r1"), "the run is named");
    eq(draw(SetAside, { rows: [], onRelease: async () => {} }), "", "nothing set aside draws nothing");
  });
  // Plant: drop `picked` from the tab links, the running heading made conditional again, rowFacts writing moneyText(w.cost_usd_total ?? 0), or a merged row dated by updated_at.
  await leg("home: a filtered Home keeps the filter on every tab and link, its counts say their period, and a row says who asked and what it cost, or that it is unknown", async () => {
    const { HomeView } = await import(join(ui, "components/Home.tsx"));
    const row = { id: "w1", change_id: "w1", title: "Round the totals", issue_ref: null, origin_repo: "acme/api", attempts: 1, latest: {}, asked_by: "ana", cost_usd_total: null, updated_at: new Date(Date.now() - 180_000).toISOString() };
    const states = { queued: 0, running: 1, waiting: 0, ready: 0, merged: 1, closed: 0, all: 2 };
    const view = (total: number, rows: unknown[], done: unknown[] = []): string => draw(HomeView, { index: { states, facets: { repos: [], people: [] } }, needs: { a: none, error: null, loading: false, onRetry: noop, onDone: noop }, running: list(rows), done: list(done), total, canStart: true, repos: ["acme/api"], onStarted: noop, onMore: noop });
    const loc = (globalThis as unknown as { location: { hash: string } }).location, was = loc.hash;
    try {
      loc.hash = "#home?person=ana&repo=acme%2Fapi&flow=running";
      const h = view(2, [row]);
      ok0(h.includes('href="#home?repo=acme%2Fapi&amp;person=ana&amp;flow=merged"') && h.includes('href="#home?repo=acme%2Fapi&amp;person=ana&amp;flow=recent"'), "a tab drops the filter");
      ok0(h.includes(">Running</h2>") && h.includes("asked by ana") && h.includes("cost unknown") && !h.includes("$0.00") && h.includes("last heard 3m ago"), "the running row");
      ok0(h.includes("Filtered work, all time, by its state now.") && h.includes("Show all</a>"), "the period and the filter are said");
      ok0(view(2, [{ ...row, updated_at: "1970-01-01T00:00:00.000Z" }]).includes("last heard unknown"), "a run with no recorded time is given an age");
      ok0(!view(0, []).includes("Try one:") && view(0, []).includes("Nothing matching this filter is running."), "an empty filtered list reads as an empty Hub");
      loc.hash = "#home?flow=merged";
      const merged = view(2, [], [{ ...row, pr: { url: "u", state: "merged", draft: false, checked_at: null, merged_at: new Date(Date.now() - 7_200_000).toISOString() } }]);
      ok0(merged.includes(">2h</time>") && !merged.includes(">3m</time>"), "a merged row is dated by its merge");
      ok0(view(2, [], [row]).includes("merge time unknown"), "a merge time that was not read is said");
      loc.hash = "#home?layout=metrics";
      ok0(view(2, []).includes("counted over all time"), "the tiles state no period");
    } finally { loc.hash = was; }
  });
  // Plant: the pull request column drawn from the state alone, with no link or no time of the check.
  await leg("work list: the pull request cell gives its state, a link and when it was checked", async () => {
    const { PrCell } = await import(join(ui, "components/WorkList.tsx"));
    const pr = { url: "https://github.com/acme/api/pull/7", state: "open", draft: false, checked_at: new Date(Date.now() - 180_000).toISOString() };
    const h = draw(PrCell, { pr });
    ok0(h.includes('href="https://github.com/acme/api/pull/7"') && h.includes("PR open") && h.includes("checked ") && h.includes("3m ago"), "state, link and check");
    ok0(draw(PrCell, { pr, of: "Fix the total" }).includes('aria-label="PR open: Fix the total"'), "two open pull requests have links of their own names");
    const unread = draw(PrCell, { pr: { ...pr, url: "javascript:alert(1)", state: null, checked_at: null } });
    ok0(!unread.includes("href=") && unread.includes("PR not read yet") && unread.includes("check time unknown"), "an unread pull request, and an address that is no pull request");
  });
  // Plant: draw the pull request in the table column only, or keep the old numbers over a refusal.
  await leg("work list and metrics: the plain list draws the pull request cell, and a refusal drops the numbers held", async () => {
    ok0(src("components/WorkList.tsx").includes("<PrCell pr={pr} of={s.title} />"), "the list rows");
    // Plant: drop the class from the wrapper or its rule: the pull request reads as part of the next row.
    ok0(src("components/WorkList.tsx").includes('className="lk-prrow"') && src("styles/parts.css").includes(".lk-prrow{border-bottom:var(--edge)}"), "one separator below a row and its pull request");
    ok0(src("components/Montrics.tsx").includes("if (refused(failed)) setAnswer(null)"), "the numbers after a refusal");
  });
  // Plant: stale false in the first drawing, or the rows.length check gone from Short in Home.tsx.
  await leg("home: a list from memory cannot act, and an empty part is not drawn", async () => {
    const { HomeView } = await import(join(ui, "components/Home.tsx"));
    const need = { id: "n1", kind: "hold", title: "The payments hold", repo: "acme/api", why: "It waits.", at: null, link: "#work/n1", run: null, question: null, items: [], pr_url: null, goal: null, steps: [], app: null, actions: [{ id: "go_on", label: "Let it go on", primary: true, method: "POST", path: "/v1/x", body: null, ask: [], confirm: null, instead: null }] };
    const done = { id: "w1", change_id: "w1", title: "Round the totals", issue_ref: null, origin_repo: "acme/api", attempts: 1, latest: {} };
    const view = (stale: boolean): string => draw(HomeView, { needs: { a: { ...none, items: [need], total: 1 }, error: null, loading: false, onRetry: noop, onDone: noop, stale }, running: list(), done: list([done]), total: 1, canStart: false, repos: [], onStarted: noop, onMore: noop });
    const part = (h: string): string => { const at = h.indexOf('aria-label="Needs you"'); return h.slice(at, h.indexOf("</section>", at)); };
    const h = view(true);
    ok0(h.includes("The payments hold") && h.includes("Just finished") && !h.includes(">Running<") && !h.includes("Opening") && !h.includes("Start here"), "a part is missing, or an empty one is drawn");
    ok0(!part(h).includes("<button"), "a row from memory has a button");
    ok0(part(view(false)).includes("<button"), "a live row has no button");
  });
  // Plant: drop the `a.can.answer` checks in Home.tsx or NeedsYou.tsx, `after` from a running row, the queued part, or the kept address parts from NeedsView.
  await leg("home: a viewer is not told other people's decisions are theirs; a running row says what comes next; queued work is listed", async () => {
    const { HomeView } = await import(join(ui, "components/Home.tsx"));
    const work = (id: string, stage: string | null) => ({ id, change_id: id, title: `Work ${id}`, issue_ref: null, origin_repo: "acme/api", attempts: 1, latest: { current_stage: stage } });
    const view = (needs: object, queued: unknown[]): string => draw(HomeView, { needs: { a: { ...none, ...needs }, error: null, loading: false, onRetry: noop, onDone: noop }, queued: list(queued), running: list([work("r1", "implement")]), done: list(), total: 2, canStart: false, repos: [], onStarted: noop, onMore: noop });
    const viewer = view({ total: 3, count: 3, others: 3, can: { answer: false, start: false } }, [work("q1", null)]);
    ok0(viewer.includes("3 things wait on other people.") && !viewer.includes("Open decisions") && !/<h2>Needs you <span/.test(viewer), "a viewer's count");
    ok0(viewer.includes("Build, then Verify") && viewer.includes(">Queued<") && viewer.includes("Work q1") && viewer.includes("waiting to run again"), "what happens next");
    ok0(!view({ others: 0, can: { answer: true } }, []).includes(">Queued<"), "no queued work draws nothing");
  });
  await leg("home: an empty Hub has three lines to try and no empty list; a Hub with work says when nothing needs a person", async () => {
    const { HomeView } = await import(join(ui, "components/Home.tsx"));
    const view = (total: number, repos: string[] = ["acme/api"]): string => draw(HomeView, { needs: { a: none, error: null, loading: false, onRetry: noop, onDone: noop }, running: list(), done: list(), total, canStart: true, repos, onStarted: noop, onMore: noop });
    const tries = (h: string): number => { const at = h.indexOf('class="lk-try"'); return (h.slice(at, h.indexOf("</div>", at)).match(/<button/g) ?? []).length; };
    const fresh = view(0);
    ok0(fresh.includes("Try one:") && tries(fresh) === 3 && !fresh.includes("<h2>Needs you"), "an empty Hub");
    const tour = readFileSync(join(ROOT, "loki-ts/src/ship/tour.ts"), "utf8");
    const hold = tour.match(/tell\("held", "([^"]+)"/)?.[1];
    ok0(!!hold && fresh.includes(hold) && fresh.includes("Simulated results only.") &&
      fresh.includes("<summary>Try the sample</summary>") && fresh.includes("<summary>Inspect the staging hold</summary>") &&
      fresh.includes("loki tour --delivery") && fresh.includes('href="#repo/acme%2Fapi">Open acme/api</a>'), "offline sample and repository link");
    const failure = "With four reserved, the shelf showed seven available instead of three.";
    ok0(fresh.includes(failure) && tour.includes(failure) && fresh.includes("five reserved left two available"), "separate the failed preview from the staging result");
    ok0(tour.includes("events.push({ ...event, sample: true })") && tour.includes('console.log("Sample: " + event.words)'), "sample output is marked");
    ok0(view(0, []).includes('href="#repos">Choose a repository</a>') && !view(3).includes("Try the sample"), "first use only");
    // words with no repository chosen start a new app, so an example about a repository needs one
    ok0(tries(view(0, [])) === 1 && !view(0, []).includes("Explain this repository"), "an example about a repository on a Hub that has none");
    const used = view(3);
    ok0(used.includes("Nothing needs you.") && !used.includes("Try one:"), "a Hub with work");
  });
  // Plant: keepDraft(text) alone, or setPick("") put back in the effect that reads the list again.
  await leg("home: the repository chosen goes with the words into New work, and a longer list of repositories never undoes the choice", async () => {
    const st = await import(join(ui, "lib/started.ts")), box = src("components/StartBox.tsx");
    st.keepDraft({ text: "Fix the totals", pick: "api" });
    eq([st.takeDraft(), st.takeDraft()], [{ text: "Fix the totals", pick: "api" }, null], "the draft, read once");
    ok0(box.includes("keepDraft({ text, pick })") && box.includes("setPick(d.pick)"), "the choice is left behind");
    ok0(box.includes('useEffect(() => { setPick(defaultRepo ?? ""); }, [defaultRepo]);') && !/setPick\(""\); void loadChoices/.test(box), "a new repository in the list leaves the choice intact");
  });
  // Plant: drop cq from the typed keys in setQuery, or merge the repository names case by case in Checks.
  await leg("typed searches replace the entry, and one repository is offered once", async () => {
    ok0(src("lib/router.ts").includes('k === "q" || k === "cq"'), "a connections search does not add a step back per letter");
    ok0(src("components/Checks.tsx").includes("x.toLowerCase() === r.toLowerCase()"), "names are compared without case");
    const { askFor } = await import(join(ui, "components/Checks.tsx"));
    eq(askFor(["Acme/App", "o/r"], undefined, "acme/app#1"), ["acme/app", "o/r"], "a link to the same repository in another case reads it once");
  });
  // Plant: put useState back for any of these fields, or let unsaved() keep client_secret.
  await leg("unsent words are drafts: each form keeps them under its own record, and the company sign-in never keeps the secret's place", async () => {
    const st = await import(join(ui, "lib/started.ts")), { unsaved, stillUnsaved } = await import(join(ui, "components/Org.tsx"));
    const names: [string, string][] = [["Steer", "useDraft(`steer.${JSON.stringify([source, run])}`)"], ["Talk", 'useDraft("talk")'], ["Explained", "useDraft(`explained.${JSON.stringify([of, part.at, part.says])}`)"],
      ["Explained", "useDraft(`line.${JSON.stringify([workId, path, side, hostId ?? null,"], ["Explained", "useDraft(`verdict.${JSON.stringify([workId,"], ["Org", "useDraft(`invite.${org ?? \"\"}`)"], ["Org", "useDraft(`sign-in.${org ?? \"\"}`)"], ["Lines", "useDraft(`job.${JSON.stringify([start?.key ?? null, start?.repo ?? null])}`)"]];
    eq(names.filter(([file, call]) => !src(`components/${file}.tsx`).includes(call)), [], "a form that loses its words on reload");
    const start = { kind: "oidc", issuer: "", client_id: "", client_secret: "", domains: "" };
    eq([unsaved(start, start), unsaved({ ...start, client_secret: "pasted-by-mistake" }, start), st.draftFields(unsaved({ ...start, issuer: "https://login.example.com", client_secret: "x" }, start))], ["", "", { issuer: "https://login.example.com", was: { issuer: "" } }], "the company sign-in draft");
    // Plant: apply draftFields(kept) as it is on restore.
    const mapped = { ...start, groups: [{ group: "admins", role: "admin" }] }, typedOn = unsaved({ ...mapped, issuer: "https://login.example.com", groups: [...mapped.groups, { group: "devs", role: "member" }] }, mapped);
    eq([stillUnsaved(typedOn, mapped), stillUnsaved(typedOn, start)], [{ issuer: "https://login.example.com", groups: [...mapped.groups, { group: "devs", role: "member" }] }, { issuer: "https://login.example.com" }], "a mapping removed since the draft was typed stays removed");
    // Plant: test only the encoded JSON for a secret, as write() did.
    const inForm = (what: string): boolean => st.keepable(JSON.stringify({ what }));
    eq([inForm('password: "Planted-Value-1"'), inForm('{"api_key":"planted123456"}'), inForm("password:\nPlanted-Value-1"), st.keepable(JSON.stringify({ groups: [{ group: 'token="planted123456"' }] })), inForm("run the report weekly")], [false, false, false, false, true], "secrets typed into a form kept as JSON are not stored");
    eq([st.draftFields(""), st.draftFields("{cut"), st.draftFields("[1]")], [{}, {}, {}], "a draft that cannot be read is no draft");
  });
  // Plant: put [a-z0-9_] back as the first character of the repository name in matchesGoalLookup.
  await leg("goal lookup: a finished assignment on a dot-named repository is taken, and . and .. are still refused", async () => {
    const api = await import(join(ui, "api.ts")), item = `q-${"a".repeat(8)}-${"b".repeat(4)}-${"c".repeat(4)}-${"d".repeat(4)}-${"e".repeat(12)}`;
    const found = (repo: string): boolean => api.matchesGoalLookup({ lookup_item: item, offers: [], recovery: [], recent_decisions: [], completed_assignment: { item_id: item, repo, program_id: "a".repeat(16), assignment_sha256: "b".repeat(64), result_sha256: "c".repeat(64), finished_at: "2026-12-01T00:00:00.000Z" } }, item);
    eq(["org/.github", "org/api", "org/.", "org/.."].map(found), [true, true, false, false], "the repository names taken");
  });
  await leg("start handoff clears the old brief and repository on scope changes", async () => {
    const st = await import(join(ui, "lib/started.ts"));
    const { StartedLine } = await import(join(ui, "components/Started.tsx"));
    const globals = globalThis as { LOKI_CONTROL_BASE?: string }, original = globals.LOKI_CONTROL_BASE;
    const saved = { text: "Fix the original totals", pick: "original/payments" };
    const note = { what: saved.text, where: saved.pick, kind: "idea" as const, phase: "queued" as const,
      folder: null, poll: null, run: null, said: null, at: 0 };
    try {
      globals.LOKI_CONTROL_BASE = "/origin-a";
      st.noteStarted(note);
      ok0(draw(StartedLine, {}).includes(saved.text), "same-session handoff remains visible");
      st.keepDraft(saved);
      globals.LOKI_CONTROL_BASE = "/origin-b";
      eq(st.takeDraft(), null, "a second Hub cannot consume the original draft");
      ok0(!draw(StartedLine, {}).includes(saved.text), "a second Hub cannot display the original acknowledgement");
      globals.LOKI_CONTROL_BASE = "/origin-a";
      st.keepDraft(saved); st.clearStartMemory();
      eq(st.takeDraft(), null, "the App scope-change reset drops a same-Hub draft");
      ok0(!draw(StartedLine, {}).includes(saved.text), "the App scope-change reset clears the acknowledgement");
    } finally { st.clearStartMemory(); globals.LOKI_CONTROL_BASE = original; }
  });
  // Plant: take "live" out of HUB_SET in lib/router.ts.
  await leg("frame: every address of the table opens its place, and every address href gives is one the router knows", async () => {
    const { parse, href } = await import(join(ui, "lib/router.ts"));
    type At = [hash: string, hub: string | null, state: string | null, tab: string | null, part: string | null, filter: string | null];
    const table: At[] = [
      ["", "home", null, null, null, null], ["#", "home", null, null, null, null], ["#home", "home", null, null, null, null], ["#nothing", "home", null, null, null, null], ["#needs", "home", null, null, null, null], ["#needs/answer?run=s/r", "home", null, null, null, null], ["#settings/start", "home", null, null, null, null],
      ["#work", null, "all", null, null, null], ["#all", null, "all", null, null, null], ["#work/needs", null, "needs", null, null, null], ["#work/running", null, "running", null, null, null], ["#running", null, "running", null, null, null],
      ["#work/done", null, "done", null, null, null], ["#work/delivered", null, "done", null, null, null], ["#delivered", null, "done", null, null, null], ["#work/ready", null, "needs", null, null, "ready"], ["#work/queued", null, "all", null, null, "queued"], ["#work/history", null, "all", null, null, "history"], ["#history", null, "all", null, null, "history"], ["#work/recurring", null, "all", null, null, null],
      ["#repos", "repos", null, null, null, null], ["#repo/a%2Fb/work", "repo", null, "work", null, null], ["#repo/a%2Fb/issues", "repo", null, "issues", null, null], ["#repo/a%2Fb/about", "repo", null, "about", null, null],
      ...([["guide", "guide"], ["book", "guide"], ["checks", "checks"], ["holes", "holes"], ["knowledge", "knowledge"], ["live", "live"], ["delivery", "live"]] as const).map(([w, part]): At => [`#repo/a%2Fb/${w}`, "repo", null, "about", part, null]),
      ...["move", "moves", "assessment"].map((w): At => [`#repo/a%2Fb/${w}`, "repo", null, "move", null, null]),
      ...["checks", "knowledge", "moves", "holes"].map((w): At => [`#${w}`, w, null, null, null, null]),
      ["#live", "deploys", null, null, null, null], ["#deploys", "deploys", null, null, null, null], ["#deploys/history", "deploys", null, "history", null, null], ["#deploys?tab=scorecard", "montrics", null, null, null, null], ["#montrics", "montrics", null, null, null, null],
      ["#settings", "settings", null, "hub", null, null], ["#settings/connections", "settings", null, "connections", null, null], ["#settings/runners", "settings", null, "connections", "runners", null], ["#runners", "settings", null, "connections", "runners", null],
      ["#settings/people", "settings", null, "people", null, null], ["#org", "settings", null, "people", null, null], ["#settings/access", "settings", null, "people", "access", null], ["#org/tokens", "settings", null, "people", "access", null], ["#settings/audit", "settings", null, "audit", null, null], ["#settings/about", "settings", null, "about", null, null], ["#settings/real", "settings", null, "about", null, null],
    ];
    for (const [hash, ...want] of table) { const r = parse(hash); eq([r.hub ?? null, r.state ?? null, r.tab ?? null, r.part ?? null, r.query?.state ?? null], want, `hash ${hash || "(empty)"}`); }
    eq([parse("#work/recurring").query, parse("#repo/a%2Fb").repo], [{ view: "jobs" }, "a/b"], "the recurring list, and a repository");
    const given = [...["all", "queued", "running", "needs", "ready", "delivered", "history", "recurring"].map((s) => href.state(s)), href.view("all"), href.run("s", "r"), href.work("c1"), href.org("members"), href.org("tokens"), href.repo("a/b"), ...["issues", "about", "move", "guide", "checks", "holes", "knowledge", "live"].map((x) => href.repo("a/b", x)), ...["repos", "deploys", "montrics", "settings", "checks", "knowledge", "moves", "holes", "runners"].map((x) => href.hub(x)), href.montrics(), href.settings("about"), href.goal("abc"), href.wide(), href.signin()];
    eq(given.filter((h) => parse(h).hub === "home"), [], "an address the router does not know");
    eq([href.home(), href.view("needs"), href.hub("home"), href.hub("deploys")], ["#home", "#home", "#home", "#live"], "Home and Live");
  });
  // Plant: add the "N promises: M proven" sentence back to WorkDetail.tsx.
  await leg("piece: what is left, then the change, then three tabs; the label is the server's, and a merged piece carries no delivery error", async () => {
    const { RunPage } = await import(join(ui, "components/WorkDetail.tsx"));
    const page = (label: string, over: Record<string, unknown> = {}, more: Record<string, unknown> = {}): string => {
      const d = { ...row({ verdict: label.replace(/ /g, "_"), effective_verdict: label.replace(/ /g, "_"), display_label: label, status: "completed", title: "Add paging" }), stages: [], stages_completed: [], receipt: null, acceptance: [{ line: "a", status: "met", checks: 1, reason: null }], not_proven: [], not_proven_plain: [], ...over };
      return draw(RunPage, { r: d, d, err: null, section: "overview", onGone: noop, result: { lines: { label, done: "the change is on its branch", left: "nothing", left_raw: null, who: "you", next: "Read it", command: null, left_items: [], left_count: 0, can_rerun: false, ended: "finished" }, odd: null, actions: [] }, ...more });
    };
    for (const [label, word] of [["VERIFIED", "Verified"], ["TESTED", "Tested"], ["NOT PROVEN", "Not proven"], ["FAILED", "Failed"]] as const) {
      const h = page(label), left = h.indexOf('class="lk-left1"'), card = h.indexOf('class="lk-rcard"'), tabs = h.indexOf('aria-label="Sections of this work"');
      ok0(left > 0 && card > left && tabs > card, `${label}: the order is ${[left, card, tabs].join()}`);
      ok0(h.includes(`data-proof="${word}"`) && !h.includes("detail-rail") && !/\d+ promises: \d+ proven/.test(h), `${label}: the label, the rail or a second sentence`);
      const nav = h.slice(tabs, h.indexOf("</nav>", tabs)); ok0(!/>(Promises|Activity|Record)</.test(nav), `${label}: an old tab`);
      ok0(!h.includes("lines added"), `${label}: the size of the change stands outside Details`);
    }
    const merged = page("VERIFIED", { pr_url: "https://github.com/o/r/pull/3", pr_state: { state: "merged" } }, { caps: { act: true, queue: false, repo_local: false, start: true, start_who: null } });
    ok0(!/No pull request was opened|This Hub has no copy|not on this computer/.test(merged), "a merged piece says something went wrong with its delivery");
  });
  await leg("work list: Needs you is waiting then ready, each piece once, and no state the server refuses is asked", async () => {
    const wl = await import(join(ui, "components/WorkList.tsx"));
    eq([wl.statesOf("needs"), wl.statesOf("needs", "ready"), wl.statesOf("all", "history"), wl.statesOf("done"), wl.statesOf("all", "nonsense")], [["waiting", "ready"], ["ready"], ["closed"], ["merged"], ["all"]], "states");
    eq(wl.joinRows([{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "c" }]).map((r: { id: string }) => r.id), ["a", "b", "c"], "one row a piece");
  });
  await leg("about: the guide shows reader chapters only, an assessment leads with a sentence, and a closed checks line asks GitHub nothing", async () => {
    const book = await import(join(ui, "lib/book.ts")), { leadOf } = await import(join(ui, "lib/assess.ts"));
    const chapter = (key: string) => ({ key, title: key, sections: [{ id: `${key}-1`, title: key, text: `Words of ${key}.`, sources: [], made_at: "" }] });
    const answer = (keys: string[]) => ({ repo: "o/r", chapters: keys.map(chapter), sections: [], edits: [], say: "", can: { make: false, edit: false, start: false } });
    eq(book.readerChapters(answer(["what", "built", "builders"])).map((c: { key: string }) => c.key), ["what"], "chapters");
    eq([book.introOf(answer(["built"])), book.proseOf("a\n```\nnpm run x\n```\n$ ls")], ["", "a"], "no product chapter, and commands");
    ok0(!src("components/Book.tsx").includes("export function Book(") && ["GuideLine", "GuideIntro"].every((n) => src("components/Book.tsx").includes(`export function ${n}`)), "the exports of Book.tsx");
    const expected = { minutes: [40, 60], usd: null };
    const a = { commit: "c", at: "", languages: [{ name: "TypeScript", files: 9, lines: 900, movable: true }, { name: "CSS", files: 1, lines: 10, movable: false }], parts: ["a", "b", "c"].map((name) => ({ name, files: 3, lines: 300, language: "TypeScript", expected })), total: expected, in_the_way: [], order: [], not_read: [] };
    eq(leadOf(a), "Mostly TypeScript. 3 parts can be moved now, about 40 to 60 minutes in all.", "the sentence");
    const page = src("components/Assessment.tsx"); ok0(!page.includes("Make again") && page.indexOf("Languages</h3>") > page.indexOf("How this was counted"), "the tables stand before the sentence");
    const checks = src("components/Checks.tsx"), at = checks.indexOf("export function ChecksLine"); ok0(at > 0 && !/\bread\(/.test(checks.slice(at, checks.indexOf("\n}\n", at))), "the closed line reads GitHub");
  });
  await leg("more: Settings has five tabs, Runners and Access open inside Connections and People, and Stop everything is one export", async () => {
    const se = await import(join(ui, "components/Settings.tsx")), rv = await import(join(ui, "components/Runners.tsx")), data = await import(join(ui, "lib/data.ts"));
    eq(se.SETTINGS_TABS.map((x: string[]) => x[1]), ["This Hub", "Connections", "People", "Audit log", "What is real today"], "tabs");
    ok0(!("SETTINGS_GROUPS" in se) && typeof se.SetUpFor === "function", "exports of Settings");
    const page = src("components/Settings.tsx"); ok0(page.includes('id="set-runners"') && page.includes('id="set-access"') && !page.includes("GetStarted"), "the two parts");
    ok0(typeof rv.StopEverything === "function" && typeof data.useStops === "function" && !src("components/Runners.tsx").includes("function StopDialog"), "one dialog");
    // Plant: setStops([]) on every failed read, or hubChanged after the refusal's return.
    const lib = src("lib/data.ts"), dialog = src("components/Runners.tsx");
    ok0(lib.includes("if (alive && notServed(e)) setStops([]);") && !/getStops\(\)[^\n]*\(\) => \{ if \(alive\) setStops\(\[\]\)/.test(lib), "a read that failed says nothing is stopped");
    ok0(dialog.indexOf("hubChanged(); // after a failure too") > 0 && dialog.indexOf("hubChanged(); // after a failure too") < dialog.indexOf("if (!ok) { setRefused(why); return; }"), "a stop whose answer was lost is not looked for");
    const d = { rows: [], thresholds: null, err: null, missing: false, fleet: null };
    ok0(!draw(rv.RunnersView, { d, origin: null, owner: false }).includes("More runner actions"), "a person who may not stop is offered it");
    const retry = (kind: string, target: string) => draw(rv.RunnersView, { d, origin: null, owner: false, org: { id: "acme", name: "Acme" }, onRetry: () => {},
      stops: [{ id: "stp_1111111111111111", kind, target, at: new Date().toISOString(), by: "Alex", lifted_at: null,
        reached: { gates: 1, items: 2, boxes: 0, not_reached: ["Cancellation pending"], still_alive: [] } }] });
    eq([retry("all", "*"), retry("org", "other"), retry("org", "acme")].map((s) => s.includes("Retry stop")), [false, false, true], "only the operator's own organisation");
    ok0(dialog.includes('scope?.kind === "org" ? "organisation"') && dialog.includes("Commits, pull requests and records are kept") && !dialog.includes('postStop("all", reason.trim())') && draw(rv.StopEverything, { onClose: () => undefined }).includes("Stop everything?"), "the one dialog stops one scope or everything");
    ok0(src("components/Deploys.tsx").includes('title: "Live"'), "the title of Live");
  });
}

await leg("book reads, never writes by itself", async () => {
  const page = readFileSync(join(ui, "components/Book.tsx"), "utf8");
  const lib = readFileSync(join(ui, "lib/book.ts"), "utf8");
  const css = readFileSync(join(ui, "styles/parts.css"), "utf8");
  ok0(!/makeBook|Make again|dangerouslySetInnerHTML/.test(page), "Book.tsx holds the old make or raw markup");
  eq(page.match(/writeBook\(repo[^)]*\)/g), ["writeBook(repo)", "writeBook(repo, true)"], "the calls that spend");
  ok0(/const writeTheBook = [^\n]*writeBook\(repo\)/.test(page) && /const goOnWriting = [^\n]*writeBook\(repo, true\)/.test(page), "a write outside the two presses");
  eq(page.match(/takeOverBook\(repo[^)]*\)/g), ["takeOverBook(repo, false)", "takeOverBook(repo, true)"], "the first press of Take over the writing only asks what it takes");
  ok0(!/makeBook/.test(lib) && /export const planBook = [^\n]*"\/v1\/book\/make", \{ repo \}\);/.test(lib), "planBook may start a write");
  ok0(/const planPart = [^\n]*\{ repo, \.\.\.part \}\);/.test(page) && (page.match(/yes: true/g) ?? []).length === 1, "a third call that spends");
  const rules = css.slice(css.lastIndexOf("@media print{")).split("\n}")[0]!.split("\n").slice(1);
  ok0(rules.length > 0 && rules.every((r) => r.split("{")[0]!.split(/,(?![^()]*\))/).every((s) => s.includes(".lk-book"))), "a print rule reaches another page");
  const { bookHtml, chaptersOf } = await import(join(ui, "lib/book.ts"));
  const old = { id: "wiki-architecture-1", title: "Architecture", text: "Old words.", sources: [], made_at: "" };
  eq(chaptersOf({ repo: "o/r", chapters: [], sections: [old], edits: [], say: "", can: { make: false, edit: false, start: false } }).length, 1, "a book made before chapters");
  const h = bookHtml({ repo: "o/r", sections: [{ id: "what-1", title: "What it is", text: "<script>x</script>", sources: [], made_at: "" }], edits: [], say: "", can: { make: false, edit: false, start: false } });
  ok0(h.includes("&lt;script&gt;") && !h.includes("<script"), "the saved file holds a script");
});

// Plant: Mark.tsx sets open to 0, or a Tested piece keeps the width of a proven one.
await leg("seal: only a proven piece is the heavy closed ring; tested is light, and nothing open, failed, running or without numbers looks closed", async () => {
  const { Mark } = await import(join(ui, "components/Mark.tsx"));
  const { LabelWord } = await import(join(ui, "components/LabelWord.tsx"));
  const draw = (p: Record<string, unknown>): string => renderToStaticMarkup(createElement(Mark, p));
  const heavy = (p: Record<string, unknown>): boolean => /<circle[^>]*stroke-width="3.8"/.test(draw(p));
  const all = { state: "merged", proven: 40, total: 40 };
  eq([heavy(all), heavy({ ...all, label: "verified" }), heavy({ ...all, label: "tested" })], [true, true, false], "all lines met");
  for (const p of [{ proven: 39 }, { label: "not_proven" }, { label: "failed" }, { label: "not_checked" }, { state: "running" }, { state: "failed" }, { failed: 1 }]) eq(heavy({ ...all, ...p }), false, JSON.stringify(p));
  for (const p of [{ state: "merged" }, { state: "merged", proven: 3 }, { state: "merged", total: 3 }, { state: "merged", proven: 0, total: 0 }]) ok0(draw(p).includes('stroke-dasharray="1 2.9"') && draw(p).includes("no record"), JSON.stringify(p));
  const word = (label: string | null): string => renderToStaticMarkup(createElement(LabelWord, { label, proven: 9, total: 10 }));
  ok0(["not_proven", "NOT PROVEN", "Not proven"].every((l) => word(l).includes("<b>Not proven</b>") && word(l).includes("9 of 10")), "the three spellings of one label");
  ok0([null, "VERIFIED_", "nonsense"].every((l) => word(l).includes("<b>No record</b>") && !word(l).includes("9/10")), "a word that is no label");
});

await leg("practice on past work stands on the About tab of a repository on a code host, not of a folder, and offers no start before its first answer", async () => {
  const ui = join(ROOT, "packages/control-plane/ui/src");
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
  const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const { RepoView } = await import(join(ui, "components/Repo.tsx"));
  const about = (name: string, folder: boolean): string => renderToStaticMarkup(createElement(RepoView, { name, tab: "about", folder, d: { work: [], workErr: null, know: null, knowErr: "none" }, onShowWork: () => {}, issues: null }));
  const page = about("acme/api", false);
  if (!page.includes("Practice on past work")) throw new Error("the section is not on About");
  if (/<button[^>]*>Start/.test(page)) throw new Error("a start before the first press");
  if (about("notes", true).includes("Practice on past work")) throw new Error("a folder offers practice");
});

await leg("imported: the repository page's answer lists an imported record apart, as said there, with what was checked here; this Hub's runs hold none of it", async () => {
  const { localRepos: lrT } = await import(join(ROOT, "packages/control-plane/src/db/schema.ts"));
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { spawnSync } = await import("node:child_process");
  const { recordDir, repoId } = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js")), { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const { RepoView } = await import(join(ui, "components/Repo.tsx"));
  const base = mkdtempSync(join(tmpdir(), "imp-")), repo = join(base, "moved");
  let rec = "";
  try {
    mkdirSync(repo); spawnSync("git", ["-C", repo, "init", "-q"]); spawnSync("git", ["-C", repo, "remote", "add", "origin", "https://ghe.example.com/team/imported-hub.git"]);
    rec = recordDir(repoId(repo)); mkdirSync(join(rec, "imported"), { recursive: true });
    const run = { run_id: "e10-x", asked: "add a limit", result: "VERIFIED", cost_usd: null, model: null, reasons: [], receipt: null };
    writeFileSync(join(rec, "imported", "e10-x.json"), JSON.stringify({ run, receipt: null, receipt_left_out: "it holds a home folder path", sha256: "0", from: { machine: "0123456789ab", file: "record.jsonl", exported_at: "2026-12-25T00:00:00Z", imported_at: "2026-12-25T00:00:00Z" } }));
    const t = createApp({ dbPath: ":memory:", repoDir: ROOT, loopbackOnly: true });
    t.db.insert(lrT).values({ sourceId: "i", realpath: repo, name: "moved", discoveredAt: "2026-12-25T00:00:00Z" }).run();
    const at = (path: string) => t.app.request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1" } }, peer);
    const got = (await (await at("/v1/repo/imported?repo=moved")).json()) as { runs: { run_id: string; signature: { state: string } }[] };
    eq(got.runs.map((r) => [r.run_id, r.signature.state]), [["e10-x", "no receipt"]], "the imported run");
    eq(((await (await at("/v1/runs")).json()) as { total: number }).total, 0, "not among this Hub's runs");
    const draw = (imported: unknown): string => renderToStaticMarkup(createElement(RepoView, { name: "moved", folder: true, d: { work: [], workErr: null, know: null, knowErr: null, imported }, onShowWork: () => {}, issues: null }));
    const h = draw(got.runs).replace(/<!-- -->/g, "");
    ok0(h.includes("Imported from another machine (1), not counted as work done here") && h.includes("Said VERIFIED there. Cost not measured") && h.includes("Here: no receipt."), `the fold: ${h.slice(0, 600)}`);
    ok0(!draw([]).includes("Imported from another machine"), "nothing when there is none");
  } finally { rmSync(base, { recursive: true, force: true }); if (rec) rmSync(rec, { recursive: true, force: true }); }
});

closeHubs();
console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
