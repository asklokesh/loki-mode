import "./home-guard.ts";
// Montrics through the real Hub app: 25 runs made by hand in three organisations, then the page, its rows, its split and its settings asked as each person would ask.
// What each leg holds to (a leg turns red only on its own plant):
//   M1 every figure the page shows has n equal to the total of the rows its address lists, for the owner and for each of the three organisations
//   M2 an organisation never sees another's rows, filters, or pieces; asking for another organisation by name is a 404
//   M3 by=person is refused until an admin turns names on, a member cannot turn them on, and turning them off refuses it again
//   M4 the run columns trace_id, goal_id and label_version come from run.started and stay when the run's events are deleted
//   M6 the five endings: a run whose queue item is held or unknown waits on a person, one that is not now waits on nobody and is not "not delivered", in Montrics and in Work alike; a
//      button puts a held one back; an item of another organisation, and a store without the endings columns, change nothing; a team and a silent machine are named, never an id
//   M7 Montrics says what the rest of the Hub says: a known revert or an override over an older card; a goal waits once and a Loki command typed as a task never, as in Work;
//      this checkout with no Hub counts the same logs as the Hub does; a run that arrives shows at once; an admin mends only their organisation's rows
//   M8 a person held to some repositories puts a held item of theirs back, and gets a 404 for another's
//   M9 a deploy, a take-back and a held build in this machine's ship record are counted once each, open their run and its trace, and stay in their organisation; a checkout counts the same
//   M10 the removed count covers only the shown period
//   M5 the page answers a store of 10,000 runs; its time is printed (the target is under 300 ms)
//   M11 a mark made on the run page is a line in labels.jsonl and counts in the agreement figure; a bad one and a member without the right write nothing
//   M12 two Loki versions over the same seeded work list exactly the pieces whose label differs
//   M13 holds are counted against and with by what the merged change did, by Loki version and kind, and a Verified that was taken back is counted; each count names its runs; a log with no seal of its end is in no count
//   M14 a run sealed twice shows the last seal, and the display label of a held run does not move when held_by is there
// Plants (each restored): routes/montrics.ts total taken from a second rowsOf with another period -> M1; viewFor() returning undefined for everyone -> M2; the names_off test removed -> M3;
// runs.ts projectRun without traceId -> M4; queueEnds without the organisation in its key, or withQueue returning plain -> M6.
// outcomesOf taking the card before the ledger, the order of the rows no longer the reverse of Work's, a piece per paused older try dropped, prReads without pr_outcomes, factsOf without the goals or without the hiddenRun filter, local.ts without waitingOf, app.ts without forgetFacts, drift.ts mending with true -> M7;
// unhold off auth.ts HELD_ROUTES -> M8. montrics_facts.ts: told never read, or ships without covers -> M9.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!;
const scratch = process.argv[3]!;
const cp = `${root}/packages/control-plane/src`;
const HOME = join(scratch, "home");
mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE_CODE|OPENROUTER|OPENCODE|GH_HOST|LOKI_CONTROL_URL|LOKI_CONTROL_TOKEN|LOKI_ENTERPRISE|_LOKI)/.test(k)) delete process.env[k];
process.env.HOME = HOME;
process.env.LOKI_CONTROL = "0";

const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const { createApp } = await import(`${cp}/server/app.ts`);
const tn = await import(`${cp}/db/tenancy.ts`);
const schema = await import(`${cp}/db/schema.ts`);
type App = ReturnType<typeof createApp>;
type Answer = { status: number; body: any };
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };

const ORGS = [["red", "red/api", ["ann", "bob"]], ["blue", "blue/api", ["cat"]], ["green", "green/api", ["dan"]]] as const;
function hub(more: Record<string, unknown> = {}, dbPath = ":memory:"): { a: App; tokens: Record<string, string> } {
  const a = createApp({ ...more, dbPath, token: "owner-token", tenancy: true, owner: "me", answerDir: join(scratch, `answers-${Math.random().toString(36).slice(2)}`) }) as App;
  const tokens: Record<string, string> = {};
  for (const [org, repo, people] of ORGS) {
    tn.createOrg(a.db, { id: org });
    tn.addProjectRepos(a.db, { orgId: org, repos: [repo] });
    for (const p of people) {
      tn.createUser(a.db, { id: p });
      tn.setMembership(a.db, { orgId: org, userId: p, role: p === "bob" ? "member" : "admin" });
      tokens[p] = tn.createToken(a.db, { orgId: org, name: p, userId: p }).token;
    }
  }
  return { a, tokens };
}
async function call(a: App, method: string, path: string, token: string, body?: unknown): Promise<Answer> {
  const r: Response = await a.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), LOOP);
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
}

const NOW = Date.now(), DAY = 86_400_000;
const at = (daysAgo: number, minutes = 0): string => new Date(NOW - daysAgo * DAY + minutes * 60_000).toISOString();
const ev = (run: string, seq: number, ts: string, type: string, data: Record<string, unknown>, stage: string | null = null) => ({ v: 1, seq, ts, run, type, stage, data });
type Kind = "merged_old" | "merged_new" | "open_pr" | "verified_no_pr" | "failed" | "running" | "failed_again" | "not_proven" | "retry";
/** One run of the hand store: where it came from, what it opened and how it ended, `daysAgo` days before now. */
function eventsOf(run: string, repo: string, kind: Kind, daysAgo: number, extra: Record<string, unknown> = {}) {
  const start = at(daysAgo), e = [ev(run, 0, start, "run.started", { provider: "claude", model: "haiku", task_source: "text", origin_repo: repo, ...extra })];
  e.push(ev(run, 1, at(daysAgo, 1), "stage.completed", { title: `Work ${run}`, task: `Work ${run}` }, "intake"));
  if (kind === "running") return e;
  const pr = kind === "merged_old" || kind === "merged_new" || kind === "open_pr" ? `https://github.com/${repo}/pull/${Math.abs([...run].reduce((n, c) => n * 31 + c.charCodeAt(0), 7)) % 9000}` : null;
  const verdict = kind === "failed" || kind === "failed_again" ? "FAILED" : kind === "not_proven" ? "NOT_PROVEN" : "VERIFIED";
  if (pr) e.push(ev(run, e.length, at(daysAgo, 8), "pr.opened", { url: pr, draft: false }));
  e.push(ev(run, e.length, at(daysAgo, 9), "receipt.sealed", { verdict, signed: false, receipt_sha256: "c".repeat(64), path: null, not_proven: [] }, "seal"));
  e.push(ev(run, e.length, at(daysAgo, 10), "run.completed", { verdict, not_proven: kind === "not_proven" ? ["a check did not run"] : [], ...(pr ? { pr_url: pr } : {}), cost_usd: 0.5, wall_s: 600 }));
  return e;
}
async function ingest(a: App, source: string, run: string, events: unknown[]): Promise<number> {
  const r = await a.app.fetch(new Request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", authorization: "Bearer owner-token" }, body: JSON.stringify({ source, run_id: run, events }) }), LOOP);
  return r.status;
}

// ---- M11 to M14: marks, two versions, holds against the outside, the last seal ----
{
  const { a: h, tokens: t } = hub();
  const url = (n: number): string => `https://github.com/red/api/pull/${n}`;
  const seal = (verdict: string, held: string[]) => ({ verdict, signed: false, receipt_sha256: "d".repeat(64), path: null, held_by: held.map((kind) => ({ kind, cause: null })) });
  // run, version, change, verdict, kinds, pull request
  const made: [string, string, string, string, string[], number | null][] = [
    ["v1-a", "13.1.0", "c-a", "NOT_PROVEN", ["open_note"], 1], ["v2-a", "13.2.0", "c-a", "VERIFIED", [], null],
    ["v1-b", "13.1.0", "c-b", "VERIFIED", [], 2], ["v2-b", "13.2.0", "c-b", "VERIFIED", [], null],
    ["v1-c", "13.1.0", "c-c", "NOT_PROVEN", ["open_note"], 3],
    ["v1-d", "13.1.0", "c-d", "VERIFIED", [], null], ["v2-d", "13.2.0", "c-d", "FAILED", [], null],
  ];
  const linesOf = ([run, version, change, verdict, held, pull]: (typeof made)[number]): any[] => {
    const day = version === "13.1.0" ? 6 : 4;
    const e: any[] = [ev(run, 0, at(day), "run.started", { provider: "claude", model: "haiku", origin_repo: "red/api", change_id: change, runner: { id: "rn_aaaaaaaaaaaaaaaa", version } })];
    e.push(ev(run, 1, at(day, 1), "stage.completed", { title: `Work ${change}`, task: `Work ${change}` }, "intake"));
    if (pull !== null) e.push(ev(run, e.length, at(day, 8), "pr.opened", { url: url(pull), draft: false }));
    e.push(ev(run, e.length, at(day, 9), "receipt.sealed", seal(verdict, held), "seal"));
    e.push(ev(run, e.length, at(day, 10), "run.completed", { verdict, not_proven: verdict === "NOT_PROVEN" ? ["open note: the helper is not used"] : [], ...(pull !== null ? { pr_url: url(pull) } : {}), wall_s: 60 }));
    return e;
  };
  // the seal of a run's end, by a key this Hub does not hold: its hash is over every line before it
  const ended = (e: any[]): any[] => [...e, ev(e[0].run, e.length, e.at(-1).ts, "log.sealed", { kid: "k".repeat(43), events_sha256: createHash("sha256").update(e.map((x) => `${JSON.stringify(x)}\n`).join("")).digest("hex"), tampered: false, sig: Buffer.alloc(64).toString("base64url") })];
  for (const m of made) await ingest(h, "src-two", m[0], ended(linesOf(m)));
  // merged and stood too, but nothing seals its end, and a line added after it names a hold
  const open = linesOf(["v1-e", "13.1.0", "c-e", "NOT_PROVEN", ["open_note"], 4]);
  await ingest(h, "src-two", "v1-e", [...open, ev("v1-e", open.length, at(6, 11), "receipt.sealed", seal("NOT_PROVEN", ["late_note"]), "seal")]);
  h.db.$client.query("update runs set tampered = 0, attested = 1, sig_checked = 1 where source_id = 'src-two'").run();
  const card = (n: number, reverted: boolean) => ({ pr_url: url(n), stayed: !reverted, outcome: { state: "merged", merged_at: at(3), read_at: at(0), reverted: reverted ? { sha: "a".repeat(40) } : false, edit: { kind: "as-delivered", commits: 0, base_merges: 0 }, review: { others: 1 }, later_fix: false } });
  for (const n of [1, 2, 3, 4]) h.db.insert(schema.prState).values({ prUrl: url(n), state: "merged", mergedAt: at(3), checkedAt: new Date(NOW).toISOString() }).run();
  // 1 stood (its hold is spoken against), 2 was Verified and taken back, 3 was taken back (its hold is agreed with)
  h.db.insert(schema.scorecards).values({ orgId: "red", repo: "red/api", body: JSON.stringify({ rows: [card(1, false), card(2, true), card(3, true), card(4, false)] }), sentAt: at(1), sentBy: "ann" }).run();

  const page = (await call(h, "GET", "/v1/montrics", "owner-token")).body;
  const cmp = page.compare;
  say("M12 two versions over the same work list exactly the pieces that read differently", cmp?.a === "13.1.0" && cmp.b === "13.2.0" && cmp.both === 3 && JSON.stringify(cmp.flipped.map((x: any) => x.a.run).sort()) === JSON.stringify(["v1-a", "v1-d"]), cmp);
  const hold = page.outside?.holds?.find((x: any) => x.kind === "open_note" && x.version === "13.1.0"), back = page.outside?.verified_taken_back?.find((x: any) => x.version === "13.1.0");
  say("M13 holds are counted against and with by version and kind, each count with its runs", hold?.judged === 2 && hold.against === 1 && hold.agreed === 1 && hold.against_runs[0]?.run === "v1-a" && hold.agreed_runs[0]?.run === "v1-c", hold ?? page.outside);
  say("M13 a Verified that was taken back is counted, n of N with its run", back?.n === 1 && back.of === 1 && back.runs[0]?.run === "v1-b", page.outside?.verified_taken_back);

  say("M13 a log with no seal of its end is in no count of holds, and a line added to it names nothing", page.outside?.holds?.length === 1 && !JSON.stringify(page.outside).includes("v1-e"), page.outside);

  const runsMod = await import(`${cp}/server/runs.ts`);
  const two = linesOf(["s-two", "13.2.0", "c-s", "NOT_PROVEN", ["open_note"], null]);
  two.splice(2, 0, ev("s-two", 0, at(4, 5), "receipt.sealed", seal("FAILED", []), "seal"));
  two.forEach((e, i) => (e.seq = i));
  await ingest(h, "src-two", "s-two", two);
  const detail = runsMod.runDetail(h.db, "src-two", "s-two");
  say("M14 a run sealed twice shows the last seal", detail?.receipt?.verdict === "NOT_PROVEN", detail?.receipt);
  const bare = linesOf(["s-bare", "13.2.0", "c-t", "NOT_PROVEN", ["open_note"], null]);
  delete bare[2].data.held_by;
  await ingest(h, "src-two", "s-bare", bare);
  const without = runsMod.runDetail(h.db, "src-two", "s-bare"), withIt = runsMod.runDetail(h.db, "src-two", "v1-c");
  say("M14 the display label of a held run is the same with held_by and without it", !!without?.display_label && without.display_label === withIt?.display_label, [without?.display_label, withIt?.display_label]);

  // the run page's mark, in a folder on this machine
  const dir = join(scratch, "marked"), run = "v1-c";
  execFileSync("git", ["init", "-q", dir]);
  mkdirSync(join(dir, ".loki", "runs", run), { recursive: true });
  writeFileSync(join(dir, ".loki", "runs", run, "events.jsonl"), linesOf(made[4]!).map((e) => JSON.stringify(e)).join("\n") + "\n");
  h.db.insert(schema.localRepos).values({ sourceId: "src-two", realpath: dir, name: "marked", discoveredAt: at(1) }).run();
  const before = (await call(h, "GET", `/v1/runs/src-two/${run}/why`, "owner-token")).body;
  const bad = await call(h, "POST", `/v1/runs/src-two/${run}/mark`, "owner-token", { item: "blame", mark: "maybe" });
  const files = (): string => { const at = join(dir, ".loki", "runs", run); return readdirSync(at).sort().map((f) => `${f}\n${readFileSync(join(at, f), "utf8")}`).join("\n"); }, label = (): unknown => runsMod.runDetail(h.db, "src-two", run)?.display_label;
  const filesBefore = files(), labelBefore = label();
  const marked = await call(h, "POST", `/v1/runs/src-two/${run}/mark`, "owner-token", { item: "blame", mark: "wrong" });
  const data = await import(`${root}/loki-ts/src/metrics/improve_data.ts`);
  const lines = data.readMarks(dir), agreed = data.agreementOf(dir);
  say("M11 a mark on the run page is a line in labels.jsonl and counts in the agreement figure", before.blame?.mark === null && bad.status === 400 && marked.status === 200 && marked.body.blame.mark === "wrong" && marked.body.agreement.blame.n === 1 && lines.length === 1 && lines[0].run_id === run && agreed.blame.all.wrong === 1, { before, bad: bad.status, marked: marked.body, lines });
  say("M11 a mark leaves the run's folder and its label as they were", files() === filesBefore && !!labelBefore && label() === labelBefore, [labelBefore, label()]);
  const member = await call(h, "POST", `/v1/runs/src-two/${run}/mark`, t.bob!, { item: "blame", mark: "right" });
  say("M11 a member without the right marks nothing", member.status === 403 && data.readMarks(dir).length === 1, member);
  const other = await call(h, "POST", `/v1/runs/src-two/${run}/mark`, t.cat!, { item: "blame", mark: "right" });
  say("M11 a person of another organisation marks nothing", other.status === 404 && data.readMarks(dir).length === 1, other);
}

// ---- the 25-run hand store ----
const KINDS: Kind[] = ["merged_old", "merged_new", "open_pr", "verified_no_pr", "failed", "running", "failed_again", "not_proven", "merged_old"];
const { a, tokens } = hub();
let made = 0, bad = 0;
const kindOf = new Map<string, Kind>();
const plan: [string, string, Kind, number][] = [];
for (const [oi, [org, repo]] of ORGS.entries()) for (let i = 0; i < (org === "red" ? 9 : 8); i++) plan.push([org, repo, KINDS[i % KINDS.length]!, 3 + i + oi]);
for (const [org, repo, kind, daysAgo] of plan) {
  const run = `${org}-${made}`;
  kindOf.set(run, kind);
  const status = await ingest(a, `src-${org}`, run, eventsOf(run, repo, kind, daysAgo, made === 0 ? { trace_id: "a".repeat(32), goal_id: "goal-1" } : {}));
  if (status !== 200) bad++;
  made++;
}
// what GitHub said of the pull requests the runs opened
for (const r of a.db.select().from(schema.runs).all()) {
  if (!r.prUrl) continue;
  const k = kindOf.get(r.runId)!, merged = k === "merged_old" || k === "merged_new";
  a.db.insert(schema.prState).values({ prUrl: r.prUrl, state: merged ? "merged" : "open", mergedAt: merged ? at(k === "merged_old" ? 20 : 2) : null, checkedAt: new Date(NOW).toISOString() }).onConflictDoNothing().run();
}
say("M0 the hand store holds 25 runs, every one ingested", made === 25 && bad === 0 && a.db.select().from(schema.runs).all().length === 25, { made, bad });

// ---- M1: n equals the rows total, for the owner and for each organisation ----
const figuresIn = (v: unknown, out: any[] = []): any[] => {
  if (Array.isArray(v)) { for (const x of v) figuresIn(x, out); return out; }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.rows === "string" && o.rows.startsWith("/v1/montrics/rows") && typeof o.n === "number") out.push(o);
    for (const x of Object.values(o)) figuresIn(x, out);
  }
  return out;
};
const askers: [string, string][] = [["owner", "owner-token"], ["red", tokens.ann!], ["blue", tokens.cat!], ["green", tokens.dan!]];
for (const [who, token] of askers) {
  const page = await call(a, "GET", "/v1/montrics", token);
  const figs = figuresIn(page.body);
  const off: unknown[] = [];
  for (const f of figs) {
    const rows = await call(a, "GET", f.rows, token);
    if (rows.status !== 200 || rows.body.total !== f.n) off.push([f.id, f.n, rows.status, rows.body.total]);
  }
  say(`M1 ${who}: every figure on the page (${figs.length}) counts the rows its address lists`, page.status === 200 && figs.length >= 9 && off.length === 0, { status: page.status, figs: figs.length, off });
  if (who === "owner") {
    const csv = await a.app.fetch(new Request("http://127.0.0.1/v1/montrics.csv", { headers: { host: "127.0.0.1", authorization: `Bearer ${token}` } }), LOOP);
    const text = await csv.text();
    say("M1 the CSV opens with its header and holds a line per measure", csv.status === 200 && text.startsWith("measure,name,value,text,from,to,definition") && text.trim().split("\n").length > 7, text.slice(0, 200));
  }
}

// ---- K8: the one number on the route ----
{
  const page = (await call(a, "GET", "/v1/montrics", "owner-token")).body, split = (await call(a, "GET", "/v1/montrics/split?by=repo", "owner-token")).body;
  say("K8 six[1] is kept, cost_per_kept is there, every week and split row carries it", page.six?.[1]?.id === "kept" && typeof page.cost_per_kept === "string" && page.weeks.every((w: any) => typeof w.settled === "number" && typeof w.kept === "number") && split.rows.length > 0 && split.rows.every((r: any) => r.kept?.id === "kept"), [page.six?.[1], page.cost_per_kept]);
}

// ---- M2: one organisation never sees another's rows ----
{
  const seen: Record<string, Set<string>> = {};
  for (const [who, token] of askers.slice(1)) {
    const page = await call(a, "GET", "/v1/montrics", token);
    const rows = await call(a, "GET", "/v1/montrics/rows?measure=sessions", token);
    seen[who] = new Set((rows.body.rows ?? []).map((r: any) => r.org));
    const filters = page.body.filters;
    say(`M2 ${who} sees its own organisation's rows and filters only`, rows.status === 200 && rows.body.total > 0 && seen[who]!.size === 1 && seen[who]!.has(who) && JSON.stringify(filters?.orgs) === JSON.stringify([who]) && (filters?.repos ?? []).every((r: string) => r.startsWith(`${who}/`)), { status: rows.status, orgs: [...seen[who]!], filters });
  }
  const other = await call(a, "GET", "/v1/montrics?org=blue", tokens.ann!);
  const ownerAll = await call(a, "GET", "/v1/montrics/rows?measure=sessions", "owner-token");
  say("M2 asking for another organisation by name is a 404, and the owner's session rows are the three organisations' together", other.status === 404 && new Set(ownerAll.body.rows.map((r: any) => r.org)).size === 3, [other.status, ownerAll.body.total]);
}

// ---- M2: the target is of one organisation, for the owner too. Plant: targets.ts measure() with an empty scope for the owner ----
{
  const own = tn.ownerOrg(a.db) as string;
  const put = async (token: string) => call(a, "PUT", "/v1/montrics/target", token, { speed: "time_to_delivered", goal_ms: 3_600_000 });
  const member = await put(tokens.bob!), ann = await put(tokens.ann!), cat = await call(a, "GET", "/v1/montrics/target", tokens.cat!), mine = await put("owner-token");
  const kept = a.db.$client.query("select org_id o, base_n n from targets order by org_id").all() as { o: string; n: number }[];
  say("M2 a target belongs to one organisation: a member cannot set it, another does not see it, and the owner's baseline counts the owner's organisation only",
    member.status === 403 && ann.body.set === true && ann.body.base.n > 0 && cat.body.set === false && mine.status === 200 && kept.find((x) => x.o === own)?.n === 0 && kept.length === 2, [member.status, ann.body, cat.body, kept]);
  const gone = await call(a, "DELETE", "/v1/montrics/target", tokens.ann!, {});
  say("M2 removing a target removes that organisation's only", gone.body.set === false && (await call(a, "GET", "/v1/montrics/target", "owner-token")).body.set === true, gone.body);
  await call(a, "DELETE", "/v1/montrics/target", "owner-token", {});
}

// ---- M3: names ----
{
  const asked = async (token: string) => call(a, "GET", "/v1/montrics/split?by=person", token);
  const before = await asked(tokens.ann!);
  const member = await call(a, "PUT", "/v1/montrics/settings", tokens.bob!, { people_names: true });
  const turned = await call(a, "PUT", "/v1/montrics/settings", tokens.ann!, { people_names: true });
  const after = await asked(tokens.ann!);
  const elsewhere = await asked(tokens.cat!);
  await call(a, "PUT", "/v1/montrics/settings", tokens.ann!, { people_names: false });
  const again = await asked(tokens.ann!);
  say("M3 by=person is refused until an admin turns names on, a member cannot, another organisation is not affected, and off refuses it again",
    before.status === 403 && before.body.code === "names_off" && member.status === 403 && turned.status === 200 && after.status === 200 && elsewhere.status === 403 && again.status === 403,
    [before.status, member.status, turned.status, after.status, elsewhere.status, again.status]);
}

// ---- M4: the run columns come from run.started ----
{
  const row = a.db.select().from(schema.runs).all().find((r: any) => r.runId === "red-0");
  const ok1 = row?.traceId === "a".repeat(32) && row?.goalId === "goal-1";
  a.db.$client.query("delete from events where run_id = 'red-0'").run();
  const kept = a.db.select().from(schema.runs).all().find((r: any) => r.runId === "red-0");
  say("M4 trace_id and goal_id come from run.started and the run row keeps them when its events are deleted", ok1 && kept?.traceId === "a".repeat(32) && kept?.goalId === "goal-1" && (row?.labelVersion === null || typeof row?.labelVersion === "number"), [row?.traceId, row?.goalId, kept?.traceId]);
}

// ---- M6: the five endings, and names ----
{
  const { a: h, tokens: t } = hub(), sql = h.db.$client;
  const plan6: [string, string, Kind, string, string | null][] = [["held", "red", "failed", "Loki may not write to red/api.", "access_refused"], ["unknown", "red", "failed", "Loki cannot tell whether it arrived.", "unknown_act"], ["later", "red", "failed", "", null], ["silent", "red", "running", "", null], ["plain", "red", "failed", "", null], ["merged", "red", "merged_new", "Held after the merge.", "access_refused"], ["other", "blue", "failed", "Not yours.", "access_refused"]];
  for (const [i, [run, org, kind]] of plan6.entries()) await ingest(h, `src-${run}`, run, eventsOf(run, `${org}/api`, kind, 3, { trace_id: String(i + 1).repeat(32), runner: { id: `rn_${run}`, name: `pod-${run}`, where: "pod" } }));
  h.db.insert(schema.prState).values({ prUrl: h.db.select().from(schema.runs).all().find((r: any) => r.runId === "merged").prUrl, state: "merged", mergedAt: at(1), checkedAt: at(0) }).run();
  const put = (id: string, trace: string, org: string, reason: string | null, cause: string | null, since: string | null): void => void sql.query(`insert into queue_items (id, kind, repo, ref, request, state, priority, attempts, max_attempts, created_at, updated_at, org_id, trace_id, held_reason, held_cause, held_at, not_now_since) values (?, 'start', ?, ?, '{}', 'queued', 0, 1, 3, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, `${org}/api`, `${org}/api#1`, at(3), at(1), org, trace, reason, cause, reason ? at(1) : null, since);
  for (const [i, [run, , , why, cause]] of plan6.entries()) if (why && run !== "other") put(`q-${run}`, String(i + 1).repeat(32), "red", why, cause, null);
  put("q-later", "3".repeat(32), "red", null, null, at(1)); put("q-silent", "4".repeat(32), "red", null, null, at(1));
  put("q-blue-claims-plain", "5".repeat(32), "blue", "A stranger's reason.", "access_refused", null); // another organisation's item with this run's trace id
  sql.query("update events set received_at = ?").run(at(3)); // nothing was heard from the open run for days
  const says = async (run: string): Promise<string | undefined> => (await call(h, "GET", "/v1/montrics/rows?measure=waiting", t.ann!)).body.rows.find((r: any) => r.run_id === run)?.result;
  const rows = async (m: string, token = t.ann!): Promise<string[]> => ((await call(h, "GET", `/v1/montrics/rows?measure=${m}`, token)).body.rows ?? []).map((r: any) => r.run_id).sort();
  const got = { waiting: await rows("waiting"), not_now: await rows("not_now"), not_delivered: await rows("not_delivered"), delivered: await rows("delivered"), lost: await rows("lost"), running: await rows("running") };
  // the plain failed run waits as Work says it does (Loki's turn or a decision), never as held
  say("M6 held and unknown wait on a person, not now is its own count, none of them is not delivered, lost or running", got.waiting.includes("held") && got.waiting.includes("unknown") && !got.waiting.includes("later") && (await says("merged")) !== "Held after the merge." && JSON.stringify([got.not_now, got.delivered, got.lost, got.running]) === JSON.stringify([["later", "silent"], ["merged"], [], []]) && !["held", "unknown", "later", "silent"].some((r) => got.not_delivered.includes(r)), got);
  const page = (await call(h, "GET", "/v1/montrics", t.ann!)).body, work = (await call(h, "GET", "/v1/work?full=1", t.ann!)).body.work as any[], w = (r: string): any => work.find((x) => x.latest.run_id === r);
  say("M6 the waits name both, and Work says the same", ["held", "unknown"].every((on) => page.waits.some((x: any) => x.on === on && x.n === 1)) && page.activity.not_now.n === 2 && w("held").bucket === "needs" && w("held").waiting.on === "held" && w("held").waiting.why === "Loki may not write to red/api." && w("unknown").waiting.on === "unknown" && w("later").bucket === "running" && w("later").waiting === null && w("later").queue.ending === "not_now" && w("silent").queue.ending === "not_now", [page.waits, w("held")?.waiting, w("later")?.bucket]);
  say("M6 another organisation's item says nothing here, and its own run is untouched", w("plain").queue === null && w("plain").waiting?.on !== "held" && !JSON.stringify([page, work]).includes("stranger"), w("plain"));
  const needs = (await call(h, "GET", "/v1/needs", "owner-token")).body, card = needs.items?.find((x: any) => x.run?.run_id === "held"), ids = (card?.actions ?? []).map((x: any) => x.id);
  say("M6 Needs you offers to put it back or take it out, and says the held reason", JSON.stringify(ids) === JSON.stringify(["put_back", "stop", "open", "seen"]) && card.why === "Loki may not write to red/api." && card.actions[0].path === "/v1/queue/items/q-held/unhold", card);
  const L = (r: string): any => w(r).lines;
  say("M6 the four lines say the queue's reason and whose turn it is", L("held").next === "Loki may not write to red/api." && L("held").who === "you" && L("later").who === "loki" && L("later").next === w("later").queue.why && L("plain").next !== L("held").next, [L("held"), L("later")]);
  // names
  sql.query("insert into teams (org_id, id, name, created_at) values ('red', 't-1', 'Payments', ?)").run(at(3)); sql.query("insert into team_repos (org_id, team_id, repo) values ('red', 't-1', 'red/api')").run();
  sql.query("delete from queue_items where id = 'q-silent'").run(); sql.query("update runs set runner_name = 'pod-silent' where run_id = 'silent'").run();
  const mf = await import(`${cp}/server/montrics_facts.ts`), f = mf.factsOf(h.db, { orgs: ["red"], repos: null }, NOW), comp = await import(`${root}/loki-ts/src/measures/compute.ts`), per = { from: at(30), to: at(-1) };
  const sp = comp.split(f, {}, per, "team", () => "");
  say("M6 a team reads as its name, a silent machine as its runner and repository", f.names.teams["t-1"] === "Payments" && sp[0].key === "t-1" && sp[0].name === "Payments" && JSON.stringify(f.late.map((x: any) => x.what)) === JSON.stringify(["pod-silent (red/api)"]), [f.names, sp.map((x: any) => [x.key, x.name]), f.late]);
}

// ---- M7: the same as the rest of the Hub ----
{
  const { a: h, tokens: t } = hub(), sql = h.db.$client, mf = await import(`${cp}/server/montrics_facts.ts`), work = await import(`${cp}/server/routes/work.ts`), comp = await import(`${root}/loki-ts/src/measures/compute.ts`);
  const per = { from: at(60), to: at(-1) }, ids = (f: unknown, m: string): string[] => comp.rowsOf(m, f, {}, per).map((r: any) => r.run_id ?? r.piece_id).sort();
  // what became of a pull request: the card was made before the revert, or is overruled by a person
  const card = (n: number, reverted: boolean, stayed: boolean) => ({ pr_url: `https://github.com/red/api/pull/${n}`, outcome: { state: "merged", reverted }, stayed });
  h.db.insert(schema.scorecards).values({ orgId: "red", repo: "red/api", body: JSON.stringify({ rows: [card(1, false, true), card(2, true, false), card(3, false, true), card(4, false, false)] }), sentAt: at(5), sentBy: "ann" }).run();
  for (const [n, revert, override] of [[1, "reverted", null], [2, "reverted", "not_reverted"], [3, "none", "reverted"], [4, "none", null]] as const) {
    const url = `https://github.com/red/api/pull/${n}`;
    await ingest(h, "src-pr", `pr-${n}`, [...eventsOf(`pr-${n}`, "red/api", "verified_no_pr", 30, {}).slice(0, -1), ev(`pr-${n}`, 3, at(30, 10), "run.completed", { verdict: "VERIFIED", pr_url: url, cost_usd: 1 })]);
    h.db.insert(schema.prState).values({ prUrl: url, state: "merged", mergedAt: at(28), checkedAt: at(0) }).run();
    h.db.insert(schema.prOutcomes).values({ prUrl: url, repo: "red/api", state: "merged", mergedAt: at(28), revert, override, overrideAt: override ? at(1) : null, revertCheckedAt: at(1), checkedAt: at(1) }).run();
  }
  const f1 = mf.factsOf(h.db, undefined, NOW);
  say("M7 a known revert or a person's override decides over an older card, and a card's rollback still counts", JSON.stringify([ids(f1, "standing"), ids(f1, "taken_back")]) === JSON.stringify([["pr-2"], ["pr-1", "pr-3", "pr-4"]]), f1.pieces.map((x: any) => [x.pr?.url, x.pr?.reverted, x.pr?.stayed]));
  // planted faults: outcomesOf gives a merge it knows no review of as reviewed; merged_unreviewed and its note count different rows
  const k9 = (id: string): any => comp.figure(id, f1, {}, per, () => ""), settled = comp.rowsOf("settled", f1, {}, per);
  say("K9 kept is the length of its rows; a merge with no review read says so and is not kept; the not reviewed rows are the note's count", k9("kept").n === comp.rowsOf("kept", f1, {}, per).length && comp.rowsOf("kept", f1, {}, per).length === 0 && settled.some((r: any) => r.result === "merged, reviews not read") && !k9("kept").note.includes("merged, not reviewed") && comp.rowsOf("merged_unreviewed", f1, {}, per).length === 0, [k9("kept"), settled.map((r: any) => r.result)]);
  // a long goal with three failed parts, and a Loki command typed as a task
  const { a: g } = hub(), gid = "ab".repeat(8);
  for (const n of [1, 2, 3]) await ingest(g, "src-goal", `part-${n}`, eventsOf(`part-${n}`, "red/api", "failed", 2, { change_id: `program-${gid}`, issue_ref: `red/api#${n}` }));
  const cmd = [ev("cmd", 0, at(2), "run.started", { provider: "claude", model: "haiku", task_source: "text", origin_repo: "red/api" }), ev("cmd", 1, at(2, 1), "stage.completed", { title: "doctor --json", task: "doctor --json" }, "intake"), ev("cmd", 2, at(2, 2), "run.completed", { verdict: "FAILED" })];
  await ingest(g, "src-cmd", "cmd", cmd);
  const goalRow = (bucket: string, o: Record<string, unknown> = {}): any => ({ program_id: gid, goal: "Let teams share one account", bucket, repo: "api", origin: "red/api", ...o });
  const both = (goals: any[]): unknown[] => { const f = mf.factsOf(g.db, undefined, NOW, goals), w = work.listWork(g.db, { goals }); return [ids(f, "waiting").length, w.counts.needs, ids(f, "not_delivered").length, ids(f, "sessions").length]; };
  const seen = [both([]), both([goalRow("running")]), both([goalRow("needs", { questions: [{ run_id: "part-1", question: "Which one?" }] })]),
    both([goalRow("needs", { plan_waits: true, ledger: { asks: { open: [{ id: "a1", kind: "plan", text: "Look at the plan before the build starts" }] }, lines: [] } })]),
    both([goalRow("needs", { questions: [{ run_id: "part-1", question: "Which one?" }], ledger: { asks: { open: [{ id: "a1", text: "Which currency?" }, { id: "a2", kind: "drop", text: "Leave L2 out?" }] }, lines: [{ id: "L2", text: "The export has a PDF", proposed_drop: "no library for it" }] } })])];
  say("M7 a goal waits once for each thing it asks, as in Needs you, and its failed parts are not work that was not delivered; a command typed as a task is no session", JSON.stringify(seen) === JSON.stringify([[3, 3, 0, 3], [0, 0, 0, 3], [1, 1, 0, 3], [1, 1, 0, 3], [3, 3, 0, 3]]), seen);
  const timed = mf.factsOf(g.db, undefined, NOW, [goalRow("needs", { plan_waits: true, asked_at: { plan: at(1) }, ledger: { asks: { open: [{ id: "a1", kind: "plan", text: "Look at the plan before the build starts" }] }, lines: [] } })]);
  say("M7 a goal that waits has waited since it asked, not since a part of it ended", timed.pieces.find((x: any) => x.waiting && x.goal_id === gid)?.waiting?.since === at(1), timed.pieces.filter((x: any) => x.waiting));
  // an older try that is still paused, two tries that began in the same moment, and a merge only the accuracy ledger knows
  const { a: o } = hub(), oddly = async (): Promise<number[]> => { const f = mf.factsOf(o.db, undefined, NOW); return [ids(f, "waiting").length, work.listWork(o.db, {}).counts.needs]; };
  await ingest(o, "src-p", "p-old", [...eventsOf("p-old", "red/api", "running", 3, { issue_ref: "red/api#9" }), ev("p-old", 2, at(3, 2), "watch.paused", { why: "It asked for a place" })]);
  await ingest(o, "src-p", "p-new", eventsOf("p-new", "red/api", "failed", 2, { issue_ref: "red/api#9" }));
  const o1 = await oddly(), sess = ids(mf.factsOf(o.db, undefined, NOW), "sessions").length;
  for (const [id, kind] of [["t-a", "failed"], ["t-b", "verified_no_pr"]] as const) await ingest(o, "src-t", id, eventsOf(id, "red/api", kind, 4, { issue_ref: "red/api#10" }));
  o.db.$client.query("update runs set attested = 1, sig_checked = 1 where run_id = 't-b'").run();
  const o2 = await oddly();
  await ingest(o, "src-l", "l-pr", [...eventsOf("l-pr", "red/api", "verified_no_pr", 5).slice(0, -1), ev("l-pr", 3, at(5, 10), "run.completed", { verdict: "VERIFIED", pr_url: "https://github.com/red/api/pull/77", cost_usd: 1 })]);
  o.db.$client.query("update runs set attested = 1, sig_checked = 1 where run_id = 'l-pr'").run();
  o.db.insert(schema.prOutcomes).values({ prUrl: "https://github.com/red/api/pull/77", repo: "red/api", state: "merged", mergedAt: at(4), revert: null, checkedAt: at(1) }).run();
  const o3 = await oddly();
  say("M7 an older paused try, two tries of one moment and a merge read by the ledger count the same in Montrics and in Work", JSON.stringify([o1, sess, o2, o3]) === JSON.stringify([[2, 2], 2, [3, 3], [3, 3]]), [o1, sess, o2, o3]);
  // one word for a run that has not ended, on every page that names or counts it; one that was answered and continued works until it ends once more
  {
    const { a: d } = hub({ queue: true }), dq = d.db.$client, asks = eventsOf("again", "red/api", "failed", 0.01).slice(0, 2), one = { runner: { id: "rn_AAAAAAAAAAAAAAAAAAAAAA", name: "pod-1", where: "pod" } };
    const open: [string, any[]][] = [["go", eventsOf("go", "red/api", "running", 0.01, one)], ["paused", [...eventsOf("paused", "red/api", "running", 0.01, one), ev("paused", 2, at(0.01, 2), "watch.paused", { why: "It asked for a place" })]],
      ["held", eventsOf("held", "red/api", "running", 0.01, { ...one, trace_id: "1".repeat(32) })], ["later", eventsOf("later", "red/api", "running", 0.01, { ...one, trace_id: "2".repeat(32) })],
      ["again", [{ ...asks[0]!, data: { ...asks[0]!.data, ...one } }, asks[1]!, ev("again", 2, at(0.01, 5), "run.completed", { verdict: "SPEC_CONFLICT" }), ev("again", 3, at(0.01, 6), "run.resumed", { answered: true, answer: "yes" })]]];
    for (const [id, evs] of open) await ingest(d, "src-d", id, evs);
    for (const [id, trace, why] of [["q-held", "1", "Loki may not write there."], ["q-later", "2", null]] as const) dq.query("insert into queue_items (id, kind, repo, ref, request, state, priority, attempts, max_attempts, created_at, updated_at, org_id, trace_id, held_reason, held_cause, held_at) values (?, 'start', 'red/api', 'red/api#1', '{}', 'queued', 0, 1, 3, ?, ?, 'red', ?, ?, ?, ?)").run(id, at(2), at(1), trace.repeat(32), why, why && "access_refused", why && at(1));
    const list = (await call(d, "GET", "/v1/work?bucket=all", "owner-token")).body.work as any[], words = Object.fromEntries(list.map((w) => [w.latest.run_id, [w.label, w.runs[0].label, w.bucket]]));
    const works = ids(mf.factsOf(d.db, undefined, NOW), "running").length, holds = (await call(d, "GET", "/v1/runners?include_gone=1", "owner-token")).body.runners.find((r: any) => r.id === "rn_AAAAAAAAAAAAAAAAAAAAAA");
    say("M7 Work, Montrics and Runners say the same of a run at work, paused, held, waiting its turn or continued after an answer", JSON.stringify([words["go"], words["paused"], words["held"], words["later"], words["again"], works, holds?.runs?.running ?? holds?.running]) === JSON.stringify([["RUNNING", "RUNNING", "running"], ["PAUSED", "PAUSED", "needs"], ["HELD", "HELD", "needs"], ["WAITING", "WAITING", "running"], ["RUNNING", "RUNNING", "running"], 2, 2]), [words, works, holds]);
    const paused = work.listWork(d.db, { withOdd: true }).odd_list.find((x: any) => x.run.run_id === "paused")?.at, card = (await call(d, "GET", "/v1/needs", "owner-token")).body.items.find((x: any) => x.run?.run_id === "paused")?.at;
    say("M7 a paused run waits since it was paused, in the list of odd ones and in Needs you alike, not since it began", paused === at(0.01, 2) && card === paused, [paused, card, at(0.01, 2)]);
    // its process is gone: the question it was continued from is asked again, and a run that never ended is stopped
    const home = join(scratch, "dead"), { reconcileDeadRuns } = await import(`${root}/packages/control-plane/src/server/reconcile.ts`); mkdirSync(join(home, ".loki/runs"), { recursive: true });
    d.db.insert(schema.localRepos).values({ sourceId: "src-d", realpath: home, name: "dead", discoveredAt: at(1) }).run();
    reconcileDeadRuns(d.db, { now: NOW + DAY, verify: () => ({ ok: false }) });
    const ends = Object.fromEntries((dq.query("select run_id r, verdict v from runs where run_id in ('go', 'again')").all() as any[]).map((x) => [x.r, x.v]));
    say("M7 a continued run whose process is gone asks its question again; one that never ended is stopped", JSON.stringify([ends["again"], ends["go"]]) === JSON.stringify(["SPEC_CONFLICT", "STOPPED"]), ends);
  }
  // a run that waits for its provider says why, and only while the wait is its newest event
  {
    const { a: w } = hub(), soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const waits = (id: string, reason: string) => [...eventsOf(id, "red/api", "running", 0.01), ev(id, 2, at(0.01, 2), "session.waiting", { reason, resets_at: soon }, "implement")];
    const open: [string, any[]][] = [["limit", waits("limit", "usage_limit")], ["went-on", [...waits("went-on", "usage_limit"), ev("went-on", 3, at(0.01, 3), "stage.started", {}, "verify")]],
      ["ended", [...waits("ended", "usage_limit"), ev("ended", 3, at(0.01, 3), "run.completed", { verdict: "FAILED" })]], ["pause", waits("pause", "paused")]];
    for (const [id, evs] of open) await ingest(w, "src-w", id, evs);
    const list = (await call(w, "GET", "/v1/work?bucket=all", "owner-token")).body.work as any[], by = Object.fromEntries(list.map((x) => [x.latest.run_id, x]));
    const said = work.waitingRuns(w.db).map((x: any) => x.run_id);
    say("says-why a run that waits for its provider reads WAITING with the time left; one that went on, ended or paused does not", by["limit"]?.label === "WAITING" && by["limit"]?.queue?.why === "Waiting for your AI provider's usage limit. It goes on by itself in about 2 hours." && by["went-on"]?.label === "RUNNING" && by["pause"]?.label === "RUNNING" && JSON.stringify(said) === JSON.stringify(["limit"]), [by["limit"]?.label, by["limit"]?.queue?.why, by["went-on"]?.label, by["pause"]?.label, said]);
  }
  // the same logs with no Hub
  const repo = join(scratch, "checkout"), { a: l } = hub(), local = await import(`${root}/loki-ts/src/measures/local.ts`);
  const unsigned = eventsOf("l-ok", "red/api", "verified_no_pr", 2), conflict = [...eventsOf("l-ask", "red/api", "failed", 2).slice(0, -2), ev("l-ask", 2, at(2, 5), "run.completed", { verdict: "SPEC_CONFLICT" })];
  const logs: Record<string, any[]> = { "l-ok": unsigned, "l-ask": conflict, "l-failed": eventsOf("l-failed", "red/api", "failed", 2), "l-open": eventsOf("l-open", "red/api", "not_proven", 2), "l-stop": [...eventsOf("l-stop", "red/api", "failed", 2).slice(0, -2), ev("l-stop", 2, at(2, 5), "outcome", { ended: "stopped", who: "you" }), ev("l-stop", 3, at(2, 6), "run.completed", { verdict: "CANCELLED" })], cmd };
  for (const [id, evs] of Object.entries(logs)) { const d = join(repo, ".loki/runs", id); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "events.jsonl"), `${evs.map((e) => JSON.stringify(e)).join("\n")}\n`); await ingest(l, "src-local", id, evs); }
  const here = local.localFacts(repo, NOW), there = mf.factsOf(l.db, undefined, NOW), MS = ["waiting", "not_delivered", "finished_no_pr", "sessions", "spent"];
  say("M7 this checkout with no Hub counts the same logs as the Hub", MS.every((m) => JSON.stringify(ids(here, m)) === JSON.stringify(ids(there, m))) && ids(here, "waiting").length > 0 && !ids(here, "sessions").includes("cmd"), MS.map((m) => [m, ids(here, m), ids(there, m)]));
  // a long goal's part run names its goal only in its change id. Plant: local.ts without goalOfChange: null.
  const goalDir = join(scratch, "goal-checkout"), part = join(goalDir, ".loki/runs/part-l"), goal = "cd".repeat(8);
  mkdirSync(part, { recursive: true });
  writeFileSync(join(part, "events.jsonl"), `${eventsOf("part-l", "red/api", "failed", 2, { change_id: `program-${goal}` }).map((e) => JSON.stringify(e)).join("\n")}\n`);
  const parts = local.localFacts(goalDir, NOW).pieces;
  say("M7 with no Hub a long goal's part run is counted under its goal", parts.length === 1 && parts[0].goal_id === goal, parts.map((p: any) => p.goal_id));
  // a run that arrives shows at once, in Needs you and here
  const waitsNow = async (): Promise<[number, number]> => [(await call(h, "GET", "/v1/montrics", "owner-token")).body.six[2].n, (await call(h, "GET", "/v1/needs", "owner-token")).body.total];
  const w0 = await waitsNow(); await ingest(h, "src-new", "new-1", eventsOf("new-1", "red/api", "failed", 1)); const w1 = await waitsNow();
  say("M7 a run that arrives shows in Montrics as soon as in Needs you", w0[0] === w0[1] && w1[0] === w0[0] + 1 && w1[1] === w1[0], [w0, w1]);
  // the check mends only what the caller may write
  await ingest(h, "0123456789abcdef", "blue-1", eventsOf("blue-1", "blue/api", "failed", 1)); await ingest(h, "0123456789abcdef", "red-1", eventsOf("red-1", "red/api", "failed", 1));
  sql.query("update runs set cost_usd = 9 where run_id in ('blue-1', 'red-1')").run();
  const cost = (): unknown => sql.query("select run_id r, cost_usd c from runs where run_id in ('blue-1', 'red-1') order by run_id").all(), mended = await call(h, "POST", "/v1/montrics/check", t.ann!, {}), c1 = cost(); await call(h, "POST", "/v1/montrics/check", "owner-token", {});
  say("M7 an admin's check mends their own organisation's rows and leaves another's to its own", mended.status === 200 && JSON.stringify([c1, cost()]) === JSON.stringify([[{ r: "blue-1", c: 9 }, { r: "red-1", c: 0.5 }], [{ r: "blue-1", c: 0.5 }, { r: "red-1", c: 0.5 }]]), [mended.status, c1, cost()]);
}

// ---- counts-since: a lowered run is counted by the word every page uses, and the count says from which day ----
// Planted fault: a reader in computeStats that drops `reread` -> "counts-since one word" fails on rule.lowered.
{
  const { a: h, tokens } = hub(), sql = h.db.$client, stats = await import(`${cp}/server/routes/stats.ts`), { readFileSync } = await import("node:fs");
  await ingest(h, "src-since", "since-1", eventsOf("since-1", "red/api", "verified_no_pr", 1));
  await call(h, "GET", "/v1/work", "owner-token"); // the work index makes work_meta
  const quiet = (await call(h, "GET", "/v1/stats", "owner-token")).body;
  say("counts-since quiet: with no lowered run the rule counts 0", quiet.rule?.lowered === 0, quiet.rule);
  sql.query("update runs set verdict = 'NOT_PROVEN', reread = 'sealed VERIFIED; its receipt says NOT_PROVEN: a reviewer finding is still open' where run_id = 'since-1'").run(); // as underReceipt leaves it
  sql.query("insert into work_meta (k, v) values ('receipts_lowered_since', '2026-12-24') on conflict(k) do update set v = excluded.v").run();
  const got = (await call(h, "GET", "/v1/stats", "owner-token")).body;
  const ended = sql.query("select ended_at from runs where run_id = 'since-1'").get() as { ended_at: string };
  const lowered = async (token: string, query = "") => (await call(h, "GET", "/v1/montrics" + query, token)).body.rule?.lowered;
  const visible = [await lowered(tokens.ann!, "?from=" + ended.ended_at), await lowered(tokens.ann!, "?to=" + ended.ended_at), await lowered(tokens.cat!)];
  sql.query("update runs set tampered = 1 where run_id = 'since-1'").run();
  visible.push(await lowered(tokens.ann!));
  say("counts-since respects tenant, time boundaries and tamper evidence", JSON.stringify(visible) === "[1,0,0,0]", visible);
  const want = "A run with an open reviewer finding, or without a check that stands, no longer counts as verified, a rule since 2026-12-24. 1 earlier run reads lower because of it.";
  say("counts-since one word: a lowered run is in no VERIFIED count and is named with its day", !Object.keys(got.by_verdict).some((k) => k.startsWith("VERIFIED")) && got.rule?.lowered === 1 && got.rule?.since === "2026-12-24" && stats.ruleSay(got.rule) === want, [got.by_verdict, got.rule]);
  const text = (f: string): string => readFileSync(join(root, f), "utf8"), SERVER = "packages/control-plane/src/server";
  const sentence = (f: string): string => text(f).split("\n").filter((l) => /no longer counts as verified|const from = rule\.since/.test(l)).join("\n");
  const two = [sentence(`${SERVER}/routes/stats.ts`), sentence("packages/control-plane/ui/src/lib/montrics.ts")];
  say("counts-since same text: the Hub and the page write one sentence", two[0] !== "" && two[0] === two[1], two);
  const own = [`${SERVER}/routes/stats.ts`, `${SERVER}/montrics_facts.ts`, `${SERVER}/routes/metrics.ts`, `${SERVER}/routes/cost_ledger.ts`, "loki-ts/src/commands/stats.ts", "loki-ts/src/measures/local.ts"].filter((f) => /effectiveVerdict\(|readVerdict/.test(text(f)));
  say("counts-since no own reader: no count works a word out by itself", own.length === 0, own);
}

// ---- M8: a person held to some repositories ----
{
  const { a: h } = hub({ queue: true }), sql = h.db.$client;
  tn.addProjectRepos(h.db, { orgId: "red", repos: ["red/web"] });
  tn.createTeam(h.db, { orgId: "red", id: "api", name: "Api" }); tn.addTeamRepos(h.db, { orgId: "red", teamId: "api", repos: ["red/api"] });
  tn.createUser(h.db, { id: "eve" }); tn.setMembership(h.db, { orgId: "red", userId: "eve", role: "operator" });
  (await import(`${cp}/db/company.ts`)).holdTo(h.db, { org: "red", userId: "eve", teams: ["api"], repos: [], by: "ann" });
  const eve = tn.createToken(h.db, { orgId: "red", name: "eve", userId: "eve" }).token;
  for (const [id, repo] of [["q-mine", "red/api"], ["q-web", "red/web"]]) sql.query("insert into queue_items (id, kind, repo, ref, request, state, priority, attempts, max_attempts, created_at, updated_at, org_id, held_reason, held_cause, held_at) values (?, 'start', ?, ?, '{}', 'queued', 0, 1, 3, ?, ?, 'red', 'Loki may not write there.', 'access_refused', ?)").run(id!, repo!, `${repo}#1`, at(2), at(1), at(1));
  const mine = await call(h, "POST", "/v1/queue/items/q-mine/unhold", eve, {}), web = await call(h, "POST", "/v1/queue/items/q-web/unhold", eve, {});
  const held = sql.query("select id, held_reason is null free from queue_items order by id").all();
  say("M8 a person held to a repository puts its held item back, and another repository's item is not there for them", mine.status === 200 && web.status === 404 && JSON.stringify(held) === JSON.stringify([{ id: "q-mine", free: 1 }, { id: "q-web", free: 0 }]), [mine.status, mine.body.code, web, held]);
}

// ---- M9: what was put where on this machine ----
{
  const ledger = await import(`${root}/loki-ts/src/ship/ledger.ts`), rr = await import(`${root}/loki-ts/src/util/repo_record.ts`), git = (d: string, ...x: string[]) => execFileSync("git", ["-C", d, ...x], { stdio: "ignore" });
  const here = (repo: string): { dir: string; rec: string } => { const dir = join(scratch, `ship-${repo.replace("/", "-")}`); mkdirSync(dir, { recursive: true }); git(dir, "init", "-q"); git(dir, "remote", "add", "origin", `https://github.com/${repo}.git`); return { dir, rec: rr.repoRecord(dir, { env: process.env }).dir }; };
  const red = here("red/api"), blue = here("blue/api"), C = ["a", "b", "c", "d", "e"].map((x) => x.repeat(40)), tid = "cd".repeat(16);
  let k = 0;
  const put = (rec: string, kind: string, commit: string, when: string, environment: string, end: string, now: { commit: string; state: string } | null, more: Record<string, unknown> = {}, exact?: string): void =>
    void ledger.appendShip(rec, { id: `ship-${++k}`, ...(exact ? { id: exact } : {}), kind, at: when, target: "web", environment, commit, by: null, data: { end, now: now ? { ...now, healthy: true, url: null } : null, ids: { goal: null, work: null, run: null, session: null }, trace_id: null, ...more } });
  const live = (c: string) => ({ commit: c, state: "live" }), held = (c: string) => ({ commit: c, state: "held" });
  const exact = "ship-20300101T000000Z-001234";
  put(red.rec, "deploy", C[0]!, at(9), "production", "accepted", live(C[0]!), { ids: { goal: null, work: null, run: "ship-run", session: null }, trace_id: tid }, exact);
  put(red.rec, "deploy", C[1]!, at(8), "production", "rolled back", live(C[0]!), { rolled_back: { ok: true } });
  put(red.rec, "deploy", C[2]!, at(7), "production", "accepted", live(C[2]!)); put(red.rec, "rollback", C[2]!, at(6), "production", "rolled back", live(C[0]!));
  put(red.rec, "deploy", C[3]!, at(5), "staging", "held", held(C[3]!)); put(red.rec, "deploy", C[4]!, at(4), "staging", "held", held(C[4]!));
  put(red.rec, "deploy", C[4]!, at(3), "preview", "accepted", live(C[4]!), { rehearsal: true });
  ledger.appendShip(red.rec, { id: "ship-prog", kind: "program", at: at(2), target: "web", environment: "production", commit: null, by: "ann", data: { program: "g1", moved: [], rolled_back: [], ok: true } });
  put(blue.rec, "deploy", C[0]!, at(5), "production", "accepted", live(C[0]!));
  const { a: h, tokens: t } = hub({ repoDir: red.dir }); rr.registerCheckout(blue.rec, blue.dir, "user");
  await ingest(h, "src-ship", "ship-run", eventsOf("ship-run", "red/api", "verified_no_pr", 10, { trace_id: tid }));
  // Change projections without independent scope stay unclassified, including
  // a timestamp-only match and a report on a known local preview.
  const told = (changeId: string, deployStatus: string, deployAt: string) => ({ changeId, orgId: "red", repo: "red/api", status: "deployed", runCount: 1, tampered: 0, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, decisionCount: 0, approvalCount: 0, deployStatus, deployEnv: "production", deployAt });
  h.db.insert(schema.changes).values([told("chg-known", "rolled_back", at(6)), told("chg-far", "succeeded", at(1)),
    { ...told("chg-local-preview", "succeeded", at(3)), deployEnv: "preview" }]).run();
  const page = async (tok: string): Promise<any> => (await call(h, "GET", "/v1/montrics", tok)).body.deploys, red1 = await page(t.ann!), n = (d: any) => [d.made.n, d.taken_back.n, d.held.n];
  say("M9 only confirmed deployment records count as deploys, take-backs and holds", JSON.stringify(n(red1)) === JSON.stringify([5, 2, 1]), red1);
  const rows = (await call(h, "GET", red1.made.rows, t.ann!)).body, of = (r: string) => rows.rows.filter((x: any) => x.result === r).length, back = (await call(h, "GET", red1.taken_back.rows, t.ann!)).body, wait = (await call(h, "GET", red1.held.rows, t.ann!)).body;
  say("M9 each number is its rows, with what became of each, and the deploy of a run opens that run and its trace", rows.total === 5 && back.total === 2 && wait.total === 1 && of("accepted") === 1 && of("taken back") === 2 && of("held for a yes") === 1 && of("replaced") === 1 && rows.rows.some((x: any) => x.run_id === "ship-run" && x.trace_id === tid), rows);
  say("M9 scoped signed deployment exposes exact history identity, while a legacy Change cannot impersonate it or promote rehearsal",
    JSON.stringify(rows.rows.find((x: any) => x.id === exact)?.deployment) === JSON.stringify({ repo: "github.com/red/api", environment: "production", id: exact }) &&
      !rows.rows.some((x: any) => x.id === "chg-far" || x.id === "chg-local-preview"), rows);
  const cat = await page(t.cat!), dan = await page(t.dan!);
  say("M9 an organisation counts only its own, and one with nothing held says 0 only where a record was read", JSON.stringify(n(cat)) === JSON.stringify([1, 0, 0]) && !JSON.stringify((await call(h, "GET", cat.made.rows, t.cat!)).body).includes("red/api") && dan.made.n === 0, [n(cat), n(dan)]);
  const tr = (await call(h, "GET", "/v1/runs/src-ship/ship-run/trace", t.ann!)).body;
  const { traceOf } = await import(`${root}/packages/control-plane/src/server/routes/safety.ts`), paid = (costUsd: number | null): string => traceOf([], { sourceId: "s", runId: "r", costUsd, traceId: tid, changeId: null, originRepo: null, issueRef: null, taskSource: "text" } as any, "r", {}).missing.join(" ");
  say("M9 a run whose cost is known is not said to have called no model", paid(1.2).includes("its cost is known, but its calls were not recorded one by one") && paid(null).endsWith("No model calls were recorded for this run."), [paid(1.2), paid(null)]);
  say("M9 the run's trace on its page ends with the deploy of its build", tr.trace_id === tid && tr.spans.filter((x: any) => x.name === "Deploy (production)").length === 1 && !JSON.stringify(tr).includes("ship-2"), tr);
  say("M9 the trace reports event continuity separately from tool coverage", tr.recording?.sequence === "continuous" && tr.recording.ended && tr.recording.tool_source === "none" && tr.recording.tools_reported === null, tr.recording);
  const local = await import(`${root}/loki-ts/src/measures/local.ts`), comp = await import(`${root}/loki-ts/src/measures/compute.ts`), lf = local.localFacts(red.dir, NOW), per = { from: at(30), to: at(-1) };
  say("M9 this checkout with no Hub counts the same ship record", JSON.stringify(["deploys", "rollbacks", "deploys_held"].map((x) => comp.rowsOf(x, lf, {}, per).length)) === JSON.stringify([5, 2, 1]), lf.deploys);
  await ingest(h, "foreign-ship", "ship-run", eventsOf("ship-run", "blue/api", "verified_no_pr", 2, { trace_id: tid }));
  const owned = await page("owner-token"), ownedRows = (await call(h, "GET", owned.made.rows, "owner-token")).body.rows;
  const redMove = ownedRows.find((row: { id: string }) => row.id === exact);
  say("M9 identical foreign run and trace identifiers cannot take over a signed public deployment",
    redMove?.repo === "red/api" && redMove.source_id === "src-ship" && redMove.run_id === "ship-run", redMove);
  say("M9 unclassified Change reports preserve their scoped count and exact date range outside signed counts",
    red1.coverage?.state === "partial" && red1.coverage.reasons.includes("change_unconfirmed") && red1.made.change === null &&
    red1.coverage.signed === 5 && red1.coverage.attributed_legacy === 0 &&
    JSON.stringify(red1.coverage.unclassified) === JSON.stringify({ count: 3, first_at: at(6), last_at: at(1), reason: "change_unconfirmed" }), red1);
  const reader = await page(t.bob!);
  say("M9 admin and ordinary member see unclassified history separately from signed deployments and only in scope",
    reader.coverage?.signed === 5 && reader.coverage.unclassified?.count === 3 && !cat.coverage?.unclassified, reader);
  const csv = await call(h, "GET", "/v1/montrics.csv", t.ann!);
  say("M9 CSV preserves the dated unclassified summary without adding any deployment rows",
    csv.status === 200 && typeof csv.body === "string" && csv.body.includes(`unclassified_change_activity,Unclassified Change reports,3,Excluded from deployment and recovery counts,${at(6)},${at(1)},`) &&
      csv.body.includes("deploys,Deploys,5,5 recorded,"), csv.body);

  // Read the same production record and its subsequent rollback through both projections.
  const { newRecord, projectDeliveryFacts, writeRecord } = await import(`${root}/loki-ts/src/ship/deliver.ts`);
  const { shipRecords } = await import(`${cp}/server/routes/ship.ts`);
  const repo = "release/clock", clock = here(repo), run = "clock-run", commit = C[0]!;
  const events = eventsOf(run, repo, "merged_old", 5, { trace_id: tid });
  const url = String(events.find(e => e.type === "pr.opened")!.data.url);
  const folder = join(clock.dir, ".loki/runs", run);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "events.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n");
  rr.appendOutcome(clock.rec, { v: 1, run_id: run, pr_url: url, read_at: at(1), verdict: "VERIFIED", state: "merged",
    merged_at: at(4), delivered_head: commit, final_head: commit, reverted: false, checks: null, later_fix: false,
    edit: { kind: "as-delivered", commits: 0, base_merges: 0, files: 0, added: 0, deleted: 0, names: [] },
    review: { others: 1, approvals: 1, asked: 0, rounds: 0, own: 0, open_minutes: 60 } });
  const ids = { goal: null, work: "clock-work", run, session: null }, pins = { ids, trace_id: tid };
  const delivery = newRecord({ repo: "github.com/" + repo, change: url.split("/").pop(), pr_url: url, branch: "feature", base: "main",
    title: "Clock", head: commit, run_id: run, ...pins, targets: ["web", "api"], now: new Date(at(5)) });
  const liveRecord = { ...delivery, state: "taken_back", merged_at: at(4), merge_commit: commit, live_at: at(4, 20),
    ended_at: at(4, 25), done: [`deploy_production:web:${commit}`] };
  const uncertain = (minutes: number, target = "web", environment = "production", build = commit, link = pins) =>
    ledger.appendShip(clock.rec, { id: "gitops-clock-" + minutes, kind: "deploy", at: at(4, minutes), target, environment,
      commit: build, by: null, data: { ...link, provider: "gitops", end: "held", checks: {}, now: held(build) } });
  uncertain(-1);
  uncertain(1, "api");
  uncertain(2, "web", "staging");
  uncertain(3, "web", "production", C[1]!);
  uncertain(4, "web", "production", commit, { ...pins, trace_id: "77".repeat(16) });
  uncertain(6, "web", "production", commit, { ...pins, ids: { ...ids, work: "other-work" } });
  put(clock.rec, "deploy", commit, at(4, 20), "production", "accepted", live(commit), pins, "clock-original");
  put(clock.rec, "rollback", commit, at(4, 25), "production", "rolled back", live(C[1]!), { ...pins, rolled_back_deploy: "clock-original" });
  uncertain(30);
  const observe = () => ({
    fact: shipRecords().find((s: { repo: string | null }) => s.repo === repo)?.delivered[0],
    stage: local.localStages(clock.dir, 30, NOW).rows.find((s: { key: string }) => s.key === "merged_to_live"),
  });
  const manual = observe();
  say("M9 a manual acceptance retains its first-live time after rollback without a delivery record",
    !manual.fact && manual.stage?.median_ms === 20 * 60_000, manual);
  writeRecord(clock.rec, { ...liveRecord, production_attempts: undefined });
  const prior = observe();
  say("M9 unrelated GitOps attempts preserve production acceptance time and rollback in the same run",
    prior.fact?.live_at === at(4, 20) && prior.fact.taken_back && prior.stage?.median_ms === 20 * 60_000, prior);
  const legacy = { ...liveRecord, production_attempts: undefined };
  const retained = (rows: typeof legacy[]) => projectDeliveryFacts(legacy.repo, rows, ledger.readShipJournal(clock.rec).lines)
    .map((fact: { live_at: string | null; taken_back: boolean }) => [fact.live_at, fact.taken_back]);
  const second = { ...legacy, change: "second" };
  const ambiguous = retained([legacy, second]);
  const partial = retained([legacy, { ...second, done: [...second.done, `deploy_production:api:${commit}`] }]);
  const foreign = retained([legacy, { ...second, repo: "github.com/foreign/api" }]);
  const heldPair = [[null, true], [null, true]];
  say("M9 one legacy deployment cannot satisfy two overlapping delivery records even with an unproved sibling target",
    JSON.stringify(ambiguous) === JSON.stringify(heldPair) && JSON.stringify(partial) === JSON.stringify(heldPair) &&
      JSON.stringify(foreign) === JSON.stringify([[legacy.live_at, true], [null, true]]), [ambiguous, partial, foreign]);
  // A late journal entry describes an earlier uncertain attempt on this exact build and target.
  uncertain(5);
  const uncertainFirst = observe();
  say("M9 a matching earlier GitOps attempt withholds first-live timing without erasing the known rollback",
    uncertainFirst.fact?.live_at === null && uncertainFirst.fact.taken_back && uncertainFirst.stage?.n === 0 &&
    uncertainFirst.stage.median_ms === null, uncertainFirst);

  // A frozen attempt selects one journal chain, even among same-build attempts.
  const pin = (n: number, minute: number, target = "web") => ({ target, commit,
    attempt: `12345678-1234-4abc-abcd-${String(n).padStart(12, "0")}`, deploy: ledger.newShipId(new Date(at(4, minute))) });
  type Pin = ReturnType<typeof pin>;
  const append = (p: Pin, minute: number, end: "started" | "accepted", provider = "command", extra: Record<string, unknown> = {}) =>
    ledger.appendShip(clock.rec, { id: p.deploy, kind: "deploy", at: at(4, minute), target: p.target,
      environment: "production", commit, by: "operator", data: { ...pins, provider, rehearsal: false,
        target_sha256: "e".repeat(64), delivery_attempt: p.attempt, end, ...extra,
        now: { commit, state: end === "accepted" ? "live" : "unknown", healthy: end === "accepted", url: null } } });
  const check = (name: string, attempts: Pin[], expectLive: number | false = false, both = false, observedAt = liveRecord.live_at) => {
    writeRecord(clock.rec, { ...liveRecord, live_at: observedAt, production_attempts: attempts,
      done: both ? [...liveRecord.done, `deploy_production:api:${commit}`] : liveRecord.done });
    const seen = observe();
    say("M9 production attempt " + name, seen.fact?.taken_back === true &&
      seen.fact.live_at === (expectLive === false ? null : at(4, expectLive)) &&
      seen.stage?.median_ms === (expectLive === false ? null : expectLive * 60_000), seen);
  };
  const original = pin(1, 10), reported = pin(2, 12), newer = pin(3, 31), peer = pin(4, 13, "api");
  append(original, 10, "started");
  append(reported, 12, "started", "gitops"); append(reported, 14, "accepted", "gitops");
  append(newer, 31, "started"); append(newer, 32, "accepted");
  check("missing terminal cannot borrow another deployment", [original]);
  check("an accepted GitOps label alone is unconfirmed", [reported]);
  check("a later verified deployment cannot move first-live backwards", [newer]);
  append(original, 15, "started"); append(original, 18, "accepted");
  check("exact signed placement survives independent attempts and rollback", [original], 18);
  check("delayed worker discovery retains the original signed acceptance time", [original], 18, false, at(4, 45));
  const pinned = { ...liveRecord, production_attempts: [original] };
  const modernConflict = retained([pinned, { ...pinned, change: second.change }]);
  const modernAndLegacy = retained([pinned, second]);
  say("M9 modern placements require unique pins and cannot be borrowed by legacy delivery",
    JSON.stringify(modernConflict) === JSON.stringify(heldPair) &&
    JSON.stringify(modernAndLegacy) === JSON.stringify([[at(4, 18), true], [null, true]]),
    [modernConflict, modernAndLegacy]);
  check("empty pins cannot fall back to ordinary history", []);
  check("a swapped deployment cannot inherit an accepted attempt", [{ ...original, deploy: newer.deploy }]);
  check("a changed merge cannot inherit the original proof", [{ ...original, commit: C[1]! }]);
  const changed = pin(5, 11);
  append(changed, 11, "started"); append(changed, 18, "accepted", "command", { target_sha256: "1".repeat(64) });
  check("changed target policy cannot corroborate the start", [changed]);
  check("all production targets need proof", [original], false, true);
  append(peer, 13, "started"); append(peer, 19, "accepted");
  check("a different target cannot reuse the web placement", [{ ...original, target: "api" }, { ...peer, target: "web" }], false, true);
  check("both original production placements corroborate first-live", [original, peer], 19, true);
  append(original, 19, "accepted");
  check("duplicate signed terminal leaves the outcome unknown", [original]);
}

// Two isolated team histories. Use the existing signed ship fixture and seed
// the run projection's attestation flags to exercise the metrics read alone.
{
  const { a: h, tokens } = hub();
  const ledger = await import(`${root}/loki-ts/src/ship/ledger.ts`), rr = await import(`${root}/loki-ts/src/util/repo_record.ts`);
  const put = async (org: string, team: string, lead: number[], failure: number) => {
    const repo = org + "/baseline", dir = join(scratch, org + "-baseline");
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["-C", dir, "init", "-q"]);
    execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/" + repo + ".git"]);
    const rec = rr.repoRecord(dir).dir;
    tn.addProjectRepos(h.db, { orgId: org, repos: [repo] });
    tn.createTeam(h.db, { orgId: org, id: team, name: team, at: new Date(at(60)) });
    tn.addTeamRepos(h.db, { orgId: org, teamId: team, repos: [repo] });
    for (const [i, day] of [15, 5].entries()) {
      const id = org + "-run-" + i, source = org + "-worker";
      const events = eventsOf(id, repo, "verified_no_pr", day);
      events.splice(2, 0, ev(id, 2, at(day, 5), "stage.completed", { risk: { tier: "high" } }, "verify"));
      await ingest(h, source, id, events.map((e, seq) => ({ ...e, seq })));
      h.db.$client.query("update runs set attested=1, sig_checked=1 where source_id=? and run_id=?").run(source, id);
      const commit = (i ? "a" : "b").repeat(40), bad = i === failure;
      ledger.appendShip(rec, { id: org + "-deploy-" + i, at: at(day, lead[i]!), kind: "deploy", target: "web", environment: "production",
        commit, by: null, data: { end: "accepted", verified: true, ids: { run: id },
          now: { commit, state: "live", healthy: true, url: null } } });
      if (bad) {
        const observed = at(day, lead[i]! + 2);
        ledger.appendShip(rec, { id: org + "-incident-" + i, at: observed, kind: "journey", target: "web", environment: "production",
          commit, by: null, data: { act: "reported", deploy: org + "-deploy-" + i, observed_at: observed, boundary_sha256: "1".repeat(64), sha256: "2".repeat(64),
            payment_failure: { team, orders: ["3".repeat(64)] } } });
        if (org === "blue") {
          const later = at(day, lead[i]! + 3);
          ledger.appendShip(rec, { id: org + "-second-incident-" + i, at: later, kind: "journey", target: "web", environment: "production",
            commit, by: null, data: { act: "reported", deploy: org + "-deploy-" + i, observed_at: later,
              boundary_sha256: "4".repeat(64), sha256: "5".repeat(64), payment_failure: { team, orders: ["6".repeat(64)] } } });
        }
      }
    }
    return rec;
  };
  const redRecord = await put("red", "alpha", [45, 15], 0);
  const blueRecord = await put("blue", "beta", [15, 45], 1);
  ledger.appendShip(blueRecord, { id: "synthetic-blue-move", at: at(4), kind: "deploy", target: "web", environment: "production",
    commit: "a".repeat(40), by: null, data: { end: "accepted", scope: "offline_simulation", verified: true, ids: { run: "blue-run-1" } } });
  const read = async (team: string, token: string) => (await call(h, "GET",
    `/v1/montrics?team=${team}&from=${at(10)}&to=${at(1)}`, token)).body.delivery_baseline;
  const a = (await read("alpha", tokens.ann!))?.comparisons[0], b = (await read("beta", tokens.cat!))?.comparisons[0];
  say("team baseline keeps opposite trends separate", a?.delta?.delivery_minutes === -30 && b?.delta?.delivery_minutes === 30 &&
    a?.cohort.repo === "red/baseline" && b?.cohort.repo === "blue/baseline", [a, b]);
  say("two signed open incidents on one accepted deployment count as one failed deployment", b?.current.failures.n === 1 && b?.current.failures.value === 1, b);
  say("a rehearsal scope cannot add to the real deployment cohort even without a rehearsal flag", b?.current.deployments === 1, b);
  say("unfinished incidents supply no recovery time", b?.current.recovery_minutes.missing === 1 &&
    b?.current.recovery_minutes.value === null && b?.delta?.recovery_minutes === null, b);
  say("no foreign comparison", await read("beta", tokens.ann!) === null && await read("alpha", tokens.bob!) === null);
  const peerCheckout = join(scratch, "same-slug-enterprise");
  mkdirSync(peerCheckout, { recursive: true });
  execFileSync("git", ["-C", peerCheckout, "init", "-q"]);
  execFileSync("git", ["-C", peerCheckout, "remote", "add", "origin", "https://github.enterprise.test/red/baseline.git"]);
  rr.registerCheckout(redRecord, peerCheckout, "user");
  const collisionOnly = await read("alpha", tokens.ann!);
  say("a known same-slug enterprise checkout invalidates hostless comparison even without its own ship record",
    collisionOnly?.partial && collisionOnly.missing.history === 1 && collisionOnly.comparisons.length === 0, collisionOnly);
  const generalCollision = (await call(h, "GET", "/v1/montrics?repo=red%2Fbaseline", tokens.ann!)).body.deploys;
  say("an ambiguous same-slug deployment rollup is explicitly unmeasured even without an enterprise ship journal",
    generalCollision?.coverage?.state === "unavailable" && generalCollision.coverage.reasons.includes("repository_scope") &&
    generalCollision.made.n === 0 && generalCollision.made.value === null, generalCollision);
  execFileSync("git", ["-C", peerCheckout, "remote", "set-url", "origin", "https://github.com/red/baseline.git"]);
  const collision = await ingest(h, "blue-worker", "blue-run-0",
    [ev("blue-run-0", 1, at(15, 1), "stage.completed", { title: "Different intake" }, "intake")]);
  const conflicted = await read("beta", tokens.cat!);
  say("conflicting source events invalidate the team comparison without changing another team",
    collision === 409 && conflicted?.missing.links === 1 && conflicted.comparisons[0]?.delta === null &&
    (await read("alpha", tokens.ann!))?.comparisons[0]?.delta?.delivery_minutes === -30, [collision, conflicted]);
  h.db.$client.query("update runs set sig_checked=0 where run_id='red-run-0'").run();
  const partial = await read("alpha", tokens.ann!);
  say("no inference from an unchecked baseline", partial?.missing.links === 1 && partial.comparisons[0]?.delta === null, partial);
  ledger.appendShip(redRecord, { id: "wrong-host-deploy", at: at(4), kind: "deploy", target: "web", environment: "production",
    commit: "a".repeat(40), by: null, data: { end: "accepted", verified: true,
      incident_scope: { enrollment_id: "enterprise", host: "github.enterprise.test", repo: "red/baseline", org: "red",
        team: "alpha", project: "project", app_id: 1, installation_id: 2, account_id: 3, repository_id: 4 } } });
  const mixed = await read("alpha", tokens.ann!);
  say("enrolled evidence in a public journal cannot silently become a healthy hostless comparison",
    mixed?.partial && mixed.missing.history === 1 && mixed.comparisons.length === 0, mixed);
  const generalMixed = (await call(h, "GET", "/v1/montrics?repo=red%2Fbaseline", tokens.ann!)).body.deploys;
  say("general deployment rollup keeps enrolled lines out of the hostless public counts",
    generalMixed?.coverage?.state === "unavailable" && generalMixed.made.value === null, generalMixed);
  const appendBlue = (id: string, target: string, extra = {}) => ledger.appendShip(blueRecord, { id, at: at(4), kind: "deploy", target,
    environment: "production", commit: "a".repeat(40), by: null, data: { end: "accepted", verified: true,
      ids: { run: "blue-run-1" }, now: { commit: "a".repeat(40), state: "live", healthy: true, url: null }, ...extra } });
  appendBlue("blue-foreign-trace", "web", { trace_id: "9".repeat(32) });
  const wrongTrace = await read("beta", tokens.cat!);
  say("a signed deployment naming a different trace cannot borrow the verified run of the same ID",
    wrongTrace?.missing.links === 2 && wrongTrace.comparisons[0]?.current.deployments === 1, wrongTrace);
  const forBlue = async () => (await call(h, "GET", `/v1/montrics?repo=blue%2Fbaseline&from=${at(19)}&to=${at(1)}`, tokens.cat!)).body.deploys;
  const beforeDuplicate = await forBlue();
  appendBlue("ambiguous-blue-move", "first-target");
  appendBlue("ambiguous-blue-move", "second-target");
  const duplicateBaseline = await read("beta", tokens.cat!), duplicateRollup = await forBlue();
  say("duplicate signed terminal identity withdraws both target claims without hiding other deployments",
    duplicateBaseline?.missing.history === 1 && duplicateBaseline.comparisons.length === 1 &&
    duplicateRollup?.coverage?.reasons.includes("journal_unconfirmed") && duplicateRollup.made.n === beforeDuplicate?.made.n,
    [duplicateBaseline, duplicateRollup]);
  h.close();
}

// Enterprise rollups use the same enrolled viewer and exact repository as the
// incident reader; the provider seam answers only with a synthetic identity.
{
  const ledger = await import(`${root}/loki-ts/src/ship/ledger.ts`), rr = await import(`${root}/loki-ts/src/util/repo_record.ts`);
  const dir = join(scratch, "enterprise-montrics"), repo = "red/payments", host = "github.enterprise.test";
  const scope = { enrollment_id: "approved-read", org: "red", project: "payments", team: "billing", host, repo,
    app_id: 1, installation_id: 2, account_id: 3, repository_id: 4 };
  const key = `${host}/${repo}`;
  mkdirSync(join(dir, ".loki"), { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", `https://${key}.git`]);
  writeFileSync(join(dir, ".loki/policies.json"), JSON.stringify({ scope: { team: "billing" }, production: { targets: [] } }));
  let revoked = false, changed = false, probes = 0;
  const { a: h, tokens } = hub({ repoDir: dir, loopbackOnly: true,
    incidentEnrollment: (viewer: { host: string; repo: string; org: string | null; user: string | null }) =>
      !revoked && viewer.host === host && viewer.repo === repo &&
      (viewer.org === null && viewer.user === null || viewer.org === "red" && ["ann", "bob"].includes(viewer.user ?? "")) ? scope : null,
    incidentProvider: async (expected: typeof scope) => {
      probes++;
      return changed ? { ...expected, repository_id: expected.repository_id + 1 } : expected;
    },
  });
  try {
    tn.addProjectRepos(h.db, { orgId: scope.org, projectId: scope.project, repos: [repo] });
    tn.createTeam(h.db, { orgId: scope.org, id: scope.team });
    tn.addTeamRepos(h.db, { orgId: scope.org, teamId: scope.team, repos: [repo] });
    tn.addTeamMember(h.db, { orgId: scope.org, teamId: scope.team, userId: "ann" });
    tn.addTeamMember(h.db, { orgId: scope.org, teamId: scope.team, userId: "bob" });
    const rootDir = rr.repoRecord(dir).dir, commit = "b".repeat(40);
    const put = (when: string, enrollment: typeof scope, wrong = false) => {
      const id = ledger.newShipId(new Date(when));
      ledger.appendShip(rootDir, { kind: "deploy", id, at: when, target: "orders", environment: "staging", commit, by: null,
        data: { end: "accepted", rehearsal: false, provider: "pipeline", statement: `deploys/${id}.json`, incident_scope: enrollment } });
      ledger.writeStatement(rootDir, id, { kind: "deploy", id, end: "accepted", target: "orders", destination: "staging", head_sha: commit,
        provider: "pipeline", rehearsal: false, finished_at: when, recorded_at: when,
        incident_scope: wrong ? { ...enrollment, repository_id: enrollment.repository_id + 1 } : enrollment });
    };
    put(at(3), scope);
    put(at(2), { ...scope, enrollment_id: "other-enrollment", repository_id: 40 });
    const read = (token: string, requested = key) =>
      call(h, "GET", `/v1/montrics/installation?repo=${encodeURIComponent(requested)}&from=${at(5)}&to=${at(1)}`, token);
    const selected = await read(tokens.ann!), member = await read(tokens.bob!);
    say("installation metrics report the same scoped signed count to an authorized administrator and member",
      selected.status === 200 && member.status === 200 && selected.body.state === "recorded" && selected.body.counts.total === 1 &&
      selected.body.counts.staging === 1 && JSON.stringify(selected.body) === JSON.stringify(member.body) &&
      !JSON.stringify(selected.body).includes(scope.enrollment_id), selected.body);
    const before = probes;
    const foreign = await read(tokens.cat!), wrongHost = await read(tokens.ann!, "elsewhere.example.test/" + repo), hostless = await read(tokens.ann!, repo);
    say("foreign tenant, different host and hostless selection cannot reveal installation counts or call the configured provider",
      foreign.status === 403 && wrongHost.status === 403 && hostless.status === 400 && probes === before, [foreign.status, wrongHost.status, hostless.status]);
    put(at(2, 1), scope, true);
    const partial = await read(tokens.ann!);
    say("a signed statement from another immutable repository does not qualify and explicitly limits coverage",
      partial.status === 200 && partial.body.state === "partial" && partial.body.counts.total === 1, partial.body);
    changed = true;
    const providerChanged = await read(tokens.ann!);
    changed = false; revoked = true;
    const enrollmentRemoved = await read(tokens.ann!);
    say("changed provider identity or withdrawn enrollment holds the same selection",
      providerChanged.status === 403 && enrollmentRemoved.status === 403 && !providerChanged.body.counts && !enrollmentRemoved.body.counts);
  } finally { h.close(); }
}

// ---- a removal is told in the period it happened in ----
{
  const { a: h } = hub();
  for (const days of [200, 2]) h.db.$client.query("insert into audit (ts, action, actor, detail, org_id) values (?, 'run.remove', 'me', '{}', 'red')").run(at(days));
  const said = (await call(h, "GET", "/v1/montrics", "owner-token")).body.removed as string | null;
  say("M10 a run removed before the period shown is not counted on the page", said?.startsWith("1 run was removed from this Hub in this period."), said);
}

// ---- M5: a store of 10,000 runs ----
{
  const big = hub();
  const rows = Array.from({ length: 10_000 }, (_, i) => {
    const [org, repo] = ORGS[i % 3]!;
    const start = new Date(NOW - ((i % 28) + 1) * DAY - (i % 1440) * 60_000).toISOString();
    return { sourceId: `big-${i % 7}`, runId: `r-${i}`, originRepo: repo, issueRef: `${repo}#${(i % 4000) + 1}`, taskSource: "issue", provider: "claude", model: i % 2 ? "haiku" : "sonnet", startedAt: start, endedAt: i % 50 === 0 ? null : new Date(Date.parse(start) + 600_000).toISOString(),
      verdict: i % 50 === 0 ? null : i % 3 === 0 ? "FAILED" : "VERIFIED", prUrl: i % 3 === 0 ? null : `https://github.com/${repo}/pull/${i}`, costUsd: 0.4, partialUsd: 0.4, measuredSessions: 3, totalSessions: 3, inputTokens: 1000, outputTokens: 500, lastSeq: 5, tampered: 0, changeId: `issue:${repo}#${(i % 4000) + 1}`, orgId: org };
  });
  for (let i = 0; i < rows.length; i += 500) big.a.db.insert(schema.runs).values(rows.slice(i, i + 500)).run();
  const t0 = performance.now();
  const page = await call(big.a, "GET", "/v1/montrics", "owner-token");
  const ms = Math.round(performance.now() - t0);
  const t1 = performance.now();
  await call(big.a, "GET", "/v1/montrics", "owner-token");
  console.log(`TIME GET /v1/montrics on 10000 runs: ${ms} ms first answer, ${Math.round(performance.now() - t1)} ms with the facts kept`);
  say("M5 the page answers a store of 10,000 runs under its 300 ms target (the time is printed above)", page.status === 200 && ms < 300, { status: page.status, ms });
  say("M5 the timed response retains all sessions and their known cost", page.body.activity?.sessions?.n === rows.length &&
    page.body.weeks?.reduce((sum: number, w: { spent_usd: number }) => sum + w.spent_usd, 0).toFixed(2) === "4000.00");
}
// patch 13.23.1: the sentence over the tiles and the Needs you tile are one number
{
  const { oneWait } = await import(`${root}/packages/control-plane/ui/src/components/Montrics.tsx`), text = "Loki delivered 4 pieces. 17 wait on people; the oldest has waited 29 hours. 5 were not delivered.";
  const all = oneWait(text, 23, false), some = oneWait(text, 23, true), none = oneWait("Nothing waits on people.", 2, false);
  say("patch 13.23.1: one number waits on people on Montrics", all.includes("23 wait on people; the oldest") && some.includes("17 wait on people in this choice") && none === "2 wait on people.", [all, some, none]);
}
// left behind on Montrics: a refusal drops the numbers, a small share is no percent, Remove only where the Hub allows it, and a printed copy says and shows the whole
{
  const m = await import(`${root}/packages/control-plane/ui/src/components/Montrics.tsx`);
  const { renderToStaticMarkup } = await import(`${root}/packages/control-plane/ui/node_modules/react-dom/server.js`), { createElement } = await import(`${root}/packages/control-plane/ui/node_modules/react/index.js`);
  const gone = [m.refused({ status: 404, code: "org_not_found" }), m.refused({ status: 403 }), m.refused({ status: 404 }), m.refused({ status: 500 })];
  say("an organisation that left the company takes its numbers off the page", JSON.stringify(gone) === "[true,true,false,false]", gone);
  const shares = [m.labelShare({ verified: 1, label_n: 2, label_rate: 0.5 }), m.labelShare({ verified: 5, label_n: 10, label_rate: 0.5 })];
  say("a version's VERIFIED share of under 10 runs is no percent", JSON.stringify(shares) === JSON.stringify(["1 of 2 VERIFIED", "5 of 10 VERIFIED (50%)"]), shares);
  const fig = (id: string) => ({ id, name: id, value: 1, n: 1, of: null, text: "1", note: "", change: null, rows: `/v1/montrics/rows?measure=${id}`, unmeasured: null });
  const number = (org: string) => ({ org, goal: `g-${org}`, goal_name: null, metric: "sign-ups", source: "billing", value: 1, unit: "", measured_at: "2026-12-01T00:00:00Z", received_at: "2026-12-01T00:00:00Z", loki: null });
  const page = { period: { from: "2026-11-22T00:00:00.000Z", to: "2026-12-22T00:00:00.000Z" }, days: 30, scope: { goal: "g-1" }, read_at: { now: "2026-12-21T12:00:00.000Z", runs: "2026-12-20T08:30:00.000Z", prs: null }, late: [], say: "",
    six: ["delivered", "kept", "waiting", "not_delivered", "time_to_delivered", "spent"].map(fig), cost_per_delivered: "", cost_per_kept: "", activity: { sessions: fig("sessions"), pieces: 1, running: fig("running"), lost: fig("lost"), repositories: 1, people: 1 }, weeks: [],
    causes: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ cause: `cause ${n}`, whose: "not known", n: 1, rows: "" })), waits: [], deploys: { made: fig("deploys"), taken_back: fig("rollbacks"), held: fig("held") }, time_buckets: [], removed: null,
    check: { checked_at: null, differences: null, say: "" }, filters: { orgs: ["mine", "theirs"], teams: [], repos: [] }, people_names: false, definitions: [],
    company: { rows: [number("mine"), number("theirs")], can: { remove: true } } };
  const draw = (who: unknown): string => renderToStaticMarkup(createElement(m.MontricsView, { page, who, needs: null, asked: m.askedOf({}), q: m.questionOf(m.askedOf({})), here: {}, onOpen() {}, onFilter() {}, said: null, share() {}, csv() {} }));
  const offers = (h: string): number => h.match(/>Remove<\/button>/g)?.length ?? 0;
  const mine = draw({ kind: "user", org: "mine" }), owner = draw({ kind: "owner" }), one = offers(mine), all = offers(owner);
  // a period with no work: the company's own numbers are still shown, under the words that say nothing happened; a choice with no number sent has no such table
  const idle = { ...page, six: page.six.map((f: any) => ({ ...f, n: 0, value: 0, text: "0" })), activity: { ...page.activity, sessions: { ...fig("sessions"), n: 0, value: 0, text: "0" } } };
  const quiet = (company: unknown): string => renderToStaticMarkup(createElement(m.MontricsView, { page: { ...idle, company }, needs: { count: 0, items: [] }, asked: m.askedOf({}), q: m.questionOf(m.askedOf({})), here: {}, onOpen() {}, onFilter() {}, said: null, share() {}, csv() {} }));
  const shown = quiet(page.company), bare = quiet({ rows: [], can: { remove: true } });
  say("with no work in the period the company's numbers are still shown", shown.includes("No work activity in this period") && shown.includes('data-testid="montrics-company"') && shown.includes("sign-ups: 1") && bare.includes("No work activity in this period") && !bare.includes('data-testid="montrics-company"'), [shown.includes("No work activity"), shown.includes("montrics-company"), bare.includes("montrics-company")]);
  say("Remove is offered to an organisation's admin for its own numbers only", one > 0 && all === one * 2 && offers(draw({ kind: "user", org: "else" })) === 0, [one, all]);
  say("a number whose goal this Hub does not know says so", mine.includes("Goal not on this Hub"));
  say("the printed copy names the goal filter and the newest run data", m.printLine(page).includes(", one goal or wide change") && mine.includes("Newest run data 2026-12-20 08:30 UTC."), m.printLine(page));
  const none = renderToStaticMarkup(createElement(m.MontricsView, { page: { ...page, read_at: { ...page.read_at, runs: page.read_at.now } }, needs: null, asked: m.askedOf({}), q: m.questionOf(m.askedOf({})), here: {}, onOpen() {}, onFilter() {}, said: null, share() {}, csv() {} }));
  say("with no run data the time of the read is not called the newest run data", !none.includes("Newest run data"));
  say("five causes of seven are called the top five", mine.includes("Top 5 of 7 causes."));
  const blocks = [{ open: false }, { open: false }], shut = m.openForPrint({ querySelectorAll: () => blocks });
  const during = blocks.map((b) => b.open); shut();
  say("printing opens the folded sections and closes them after", during.every(Boolean) && blocks.every((b) => !b.open), [during, blocks]);
}

// Metrics by the week: the bounds, the five answers and the order of people.
{
  const m = await import(`${root}/packages/control-plane/ui/src/components/Montrics.tsx`);
  const week = (a: Record<string, string>, iso: string): string[] => Object.values(m.periodOf(m.askedOf(a), Date.parse(iso))).map((x: any) => x.slice(0, 10));
  say("week bounds: a Sunday night is still the week of its Monday, and Monday starts the next", JSON.stringify([week({ period: "week" }, "2026-12-27T23:59:59Z"), week({ period: "week" }, "2026-12-28T00:00:00Z")]) === JSON.stringify([["2026-12-21", "2026-12-28"], ["2026-12-28", "2027-01-04"]]), week({ period: "week" }, "2026-12-27T23:59:59Z"));
  const bad = ["2026-12-15", "2026-13-01", "last", "2027-02-01"].map((w) => week({ period: "week", week: w }, "2026-12-30T12:00:00Z")[0]);
  say("a week that is no Monday, no date or later than now is this week, and an earlier Monday is kept", bad.every((d) => d === "2026-12-28") && week({ period: "week", week: "2026-12-14" }, "2026-12-30T12:00:00Z")[0] === "2026-12-14" && m.askedOf({ period: "week", week: "2026-12-15" }).week === undefined, bad);
  say("an old period=7 link still reads 7 days", JSON.stringify(week({ period: "7" }, "2026-12-30T12:00:00Z")) === JSON.stringify(["2026-12-24", "2026-12-31"]), week({ period: "7" }, "2026-12-30T12:00:00Z"));
  const fig = (id: string, value: number | null, text: string, change: string | null = null) => ({ id, name: id, value, n: value ?? 0, of: null, text, note: "", change, rows: `/v1/montrics/rows?measure=${id}`, unmeasured: null });
  const page = { six: [fig("delivered", 4, "4", "2 more"), fig("kept", 1, "1"), fig("waiting", 0, "0"), fig("not_delivered", 0, "0"), fig("time_to_delivered", null, "Not measured"), fig("spent", null, "$0.00")], cost_per_kept: "Not measured", activity: { sessions: fig("sessions", 7, "7 sessions"), pieces: 6 }, causes: [], waits: [] };
  const rows = m.weekRows(page, { needs: null, filtered: false, soFar: false }), text = m.weekText(rows);
  say("with no account the first answer is Worked on, from the sessions", rows.length === 5 && rows[0].q === "Worked on" && text.startsWith("Worked on 7 sessions. Started on 6 pieces of work."), text);
  say("a null spend reads Not measured, never a zero", text.includes("What did it cost? Not measured.") && !text.includes("$0.00"), text);
  say("a week in progress prints no change", m.weekText(rows).includes("2 more") && !m.weekText(m.weekRows(page, { needs: null, filtered: false, soFar: true })).includes("2 more"));
  const part = m.weekText(m.weekRows({ ...page, six: page.six.map((f: any) => (f.id === "spent" ? { ...f, value: 4, text: "$4.00", note: "failed work included; 2 without a full price", unmeasured: "What these sessions cost beyond their known part." } : f)) }, { needs: null, filtered: false, soFar: false }));
  say("a spend with sessions left out reads as at least that much, with how many", part.includes("What did it cost? at least $4.00. Failed work included; 2 without a full price."), part);
  const none = m.weekText(m.weekRows({ ...page, six: page.six.map((f: any) => (f.id === "spent" ? { ...f, unmeasured: "Sessions with no price are in it only for their known part." } : f)) }, { needs: null, filtered: false, soFar: false }));
  say("a spend with no total at all keeps the server's sentence as it is", none.includes("What did it cost? Not measured. Sessions with no price are in it only for their known part."), none);
  const failedRead = m.weekText(m.weekRows(page, { cost: null, needs: null, filtered: false, soFar: false }));
  say("an accepted cost that could not be read is not said as not measured", failedRead.includes("Cost per accepted change could not be read"), failedRead);
  const waits = m.weekText(m.weekRows({ ...page, waits: [{ on: "answer", n: 1, oldest: "2026-12-29T00:00:00Z", rows: "" }, { on: "decide", n: 1, oldest: null, rows: "" }] }, { needs: null, filtered: false, soFar: false, now: Date.parse("2026-12-30T00:00:00Z") }));
  say("with a wait of unknown age the oldest is only the oldest with a known start", waits.includes("The oldest with a known start began waiting"), waits);
  const soFarSay = m.sayOfWeekSoFar("Loki delivered 4 pieces of work in the last 7 days, 2 more than the 7 days before. Nothing waits on people.", "2 more than the 7 days before");
  say("the Hub's sentence for a week in progress compares with nothing", soFarSay === "Loki delivered 4 pieces of work in this week so far. Nothing waits on people.", soFarSay);
  const counted = m.weekText(m.weekRows({ ...page, account: { asked: { ...fig("asked", 3, "3"), unmeasured: "Some starts are not recorded" }, stands: [], came_back: { ...fig("came_back", 1, "1"), note: "2 pull requests not read" } } }, { needs: null, filtered: false, soFar: false }));
  say("the counts the Hub sends keep what was not read beside them, and waiting says it is counted now", counted.includes("Some starts are not recorded") && counted.includes("Came back: 1 (2 pull requests not read).") && counted.includes("Counted now, not over the period."), counted);
  say("a copy of one goal's numbers says so", m.printLine({ period: { from: "2026-12-21T00:00:00Z", to: "2026-12-28T00:00:00Z" }, scope: { goal: "g1" }, read_at: { runs: "2026-12-30T00:00:00Z" } }).includes("one goal or wide change"));
  const people = m.splitRows([{ key: "b", name: "Zed" }, { key: "a", name: "Amy" }], "person").map((r: any) => r.name);
  say("people are listed by name", JSON.stringify(people) === JSON.stringify(["Amy", "Zed"]), people);
}

// ---- ends one-story: the page, the list and Montrics tell a piece of work by the same run ----
{
  const rl = await import(`${cp}/server/result_lines.ts`), wi = await import(`${cp}/server/work_index.ts`), mf = await import(`${cp}/server/montrics_facts.ts`), comp = await import(`${root}/loki-ts/src/measures/compute.ts`), { readFileSync } = await import("node:fs");
  const r = (id: string, endedAt: string | null = at(1)) => ({ id, endedAt }), pick = (o: Record<string, unknown>): string => rl.shownOf({ latest: r("latest"), prRun: r("pr"), prState: "merged", bucket: "delivered", distrust: false, ...o }).id;
  say("ends one-story 1 the merged run is shown only when it and the newest ended, the piece is delivered and it is trusted", pick({}) === "pr" && [{ distrust: true }, { prRun: r("pr", null) }, { bucket: "needs" }, { prRun: null }].every((o) => pick(o) === "latest"));

  const { a: h } = hub(), url = (n: number): string => `https://github.com/red/api/pull/${n}`;
  const attempt = async (run: string, daysAgo: number, change: string, pull: number | null, state: "merged" | "closed", file: string): Promise<void> => {
    const e: any[] = eventsOf(run, "red/api", "verified_no_pr", daysAgo, { change_id: change });
    e.push(ev(run, e.length, at(daysAgo, 11), "stage.completed", { changed_files: [file] }, "verify"));
    if (pull !== null) {
      e.push(ev(run, e.length, at(daysAgo, 12), "pr.opened", { url: url(pull), draft: false }));
      h.db.insert(schema.prState).values({ prUrl: url(pull), state, mergedAt: state === "merged" ? at(2) : null, checkedAt: new Date(NOW).toISOString() }).run();
    }
    await ingest(h, "src-one", run, e);
  };
  await attempt("one-a", 6, "one-a", 901, "merged", "README.md");
  await attempt("one-b", 4, "one-a", null, "merged", "src/server/db.ts");
  await attempt("two-a", 6, "two-a", 902, "merged", "README.md");
  await attempt("two-b", 4, "two-a", 903, "closed", "README.md");
  h.db.$client.query("update runs set tampered = 0, attested = 1, sig_checked = 1 where source_id = 'src-one'").run(); // signed runs: an unsigned one that says Verified waits for a person
  const work = (await call(h, "GET", "/v1/work", "owner-token")).body.work as any[], pieces = mf.factsOf(h.db, undefined, NOW).pieces as any[];
  const of = (list: any[], run: string): any => list.find((x) => (x.runs ?? x.tries).some((t: any) => t.run_id === run));
  const want = comp.kindOfRun([{ changed_files: ["README.md"] }]);
  say("ends one-story 2 a merged piece tried again is shown and counted by the merged run", of(work, "one-a")?.shown.run_id === "one-a" && of(pieces, "one-a")?.kind === want, [of(work, "one-a")?.shown, of(pieces, "one-a")?.kind, want]);
  say("ends one-story 3 a closed newest pull request does not take away an earlier merged one, on Montrics as in Work", of(pieces, "two-a")?.pr?.state === "merged" && of(work, "two-a")?.pr?.state === "merged", [of(pieces, "two-a")?.pr, of(work, "two-a")?.pr]);

  const row = (source: string, run: string) => ({ proofLabel: "not_proven", proofProven: 1, proofTotal: 1, latestSource: source, latestRun: run }), told = (source: string, run: string): string => wi.proofSaid("not_proven", 1, 1, "checked", wi.proofMissing(h.db, row(source, run)));
  const gone: any[] = eventsOf("gone-a", "red/api", "not_proven", 3);
  gone.at(-1)!.data.not_proven = [];
  await ingest(h, "src-gone", "gone-a", gone);
  const end = h.db.select().from(schema.runs).all().find((x: any) => x.runId === "gone-a")!.endedAt!;
  say("ends one-story 4 a run whose folder is gone says what the store still knows", told("src-gone", "gone-a") === `Not proven: 1 of 1 met, but the run's folder cannot be read any more. The store has: Not proven, ended ${end.slice(0, 16).replace("T", " ")} UTC, last step seal.`, told("src-gone", "gone-a"));
  say("ends one-story 4 with nothing known it says so", told("src-gone", "no-such-run") === "Not proven: 1 of 1 met, but the run's folder cannot be read any more and the store holds nothing about how it ended.", told("src-gone", "no-such-run"));

  const src = (f: string): string => readFileSync(`${cp}/server/${f}`, "utf8"), files = ["routes/work.ts", "montrics_facts.ts", "work_index.ts"];
  say("ends one-story 5 one rule picks the run a piece is told by, and no sentence gives up", files.every((f) => src(f).includes("shownOf(") && !src(f).includes("does not say why")) && !src("routes/work.ts").includes("? prRun! : latest"));
}

// A single ledger read supplies both the Work list and Montrics, even beyond the usual query parameter limit.
{
  const { prSnapshot } = await import(`${cp}/server/routes/work.ts`);
  const h = hub(), urls = Array.from({ length: 1200 }, (_, i) => `https://github.com/red/api/pull/${i + 1}`);
  const first = urls[0]!, last = urls[1199]!;
  h.a.db.insert(schema.prState).values({ prUrl: first, state: "open", draft: 1, mergedAt: null, checkedAt: at(0) }).run();
  for (const prUrl of [first, last, "https://github.com/blue/other/pull/1"]) {
    h.a.db.insert(schema.prOutcomes).values({ prUrl, repo: "red/api", state: "merged", mergedAt: at(4), revert: null, checkedAt: at(1) }).run();
  }
  const { prs, outcomes } = prSnapshot(h.a.db, [...urls, first]), empty = prSnapshot(h.a.db, []);
  say("M5 PR state wins over history, a missing merge date and a missing PR both use history", prs.size === 2 && prs.get(first)?.state === "open" && prs.get(first)?.draft && prs.get(first)?.merged_at === at(4) && prs.get(last)?.state === "merged");
  say("M5 the ledger contains each requested URL once and never widens an empty selection", outcomes.length === 2 && outcomes.every((o: any) => urls.includes(o.prUrl)) && !empty.prs.size && !empty.outcomes.length);
}

{
  const { a, tokens } = hub();
  const path = `/v1/montrics/accepted-cost?from=${at(7)}&to=${at(0)}`;
  const read = async (token: string) => (await call(a, "GET", path, token)).body;
  const issue = { issue_ref: "red/api#95" };
  await ingest(a, "src-cost", "first", eventsOf("first", "red/api", "failed", 10, issue));
  const empty = await read(tokens.ann!);
  say("9.5 failed work alone has no unit cost", empty.accepted === 0 && empty.per_accepted_usd === null, empty);

  const retry = eventsOf("retry", "red/api", "running", 3, issue);
  const invoice = { session_id: "build", invoice_id: "bill-1", usd: 2 };
  const pr = "https://github.com/red/api/pull/95";
  retry.push(
    ev("retry", 2, at(3, 2), "cost", invoice, "implement"),
    ev("retry", 3, at(3, 3), "cost", invoice, "implement"),
    ev("retry", 4, at(3, 4), "cost", { session_id: "read", usd: 1 }, "review"),
    ev("retry", 5, at(3, 5), "review.cost", { cost_iteration: "read", usd: 1 }),
    ev("retry", 6, at(3, 6), "cost", { session_id: "repair", usd: null }, "fix"),
    ev("retry", 7, at(3, 7), "receipt.sealed", { verdict: "VERIFIED", signed: false, receipt_sha256: "c".repeat(64), path: null, not_proven: [] }, "seal"),
    ev("retry", 8, at(3, 8), "run.completed", { verdict: "VERIFIED", pr_url: pr, cost_usd: 5 }),
  );
  await ingest(a, "src-cost", "retry", retry);
  a.db.insert(schema.prOutcomes).values({ prUrl: pr, repo: "red/api", state: "merged", mergedAt: at(2), checkedAt: at(1) }).run();
  (await import(`${cp}/server/montrics_facts.ts`)).forgetFacts(a.db);
  const result = await read(tokens.ann!);
  say("9.5 one merge includes the earlier failure, one invoice and one review, with repair unpriced",
    result.accepted === 1 && result.tries === 2 && result.known_usd === 3.5 && result.missing === 1 &&
    result.total_usd === null && result.per_accepted_usd === null && result.stages.some((s: any) => s.stage === "Repair" && s.missing === 1), result);
  a.db.$client.query("update runs set cost_usd=null, partial_usd=5 where source_id='src-cost' and run_id='retry'").run();
  (await import(`${cp}/server/montrics_facts.ts`)).forgetFacts(a.db);
  const period = (await call(a, "GET", `/v1/montrics?from=${at(7)}&to=${at(0)}`, tokens.ann!)).body;
  say("9.5 incomplete period spend cannot quote full unit cost",
    period.six.some((m: any) => m.id === "delivered" && m.n === 1) && period.cost_per_delivered === "Not measured in full", period.cost_per_delivered);
  const { a: isolated, tokens: users } = hub();
  const partial = eventsOf("partial", "red/api", "running", 3, issue);
  partial.push(
    ev("partial", 2, at(3, 2), "cost", invoice, "implement"),
    ev("partial", 3, at(3, 3), "receipt.sealed", { verdict: "VERIFIED", signed: false, receipt_sha256: "c".repeat(64), path: null, not_proven: [] }, "seal"),
    ev("partial", 4, at(3, 4), "run.completed", { verdict: "VERIFIED", pr_url: pr }),
  );
  await ingest(isolated, "src-cost", "partial", partial);
  isolated.db.update(schema.runs).set({ costUsd: null, partialUsd: 2 }).run();
  isolated.db.insert(schema.prOutcomes).values({ prUrl: pr, repo: "red/api", state: "merged", mergedAt: at(2), checkedAt: at(1) }).run();
  const incomplete = (await call(isolated, "GET", path, users.ann!)).body;
  say("9.5 a priced stage with an incomplete run has no unit cost",
    incomplete.accepted === 1 && incomplete.known_usd === 2 && incomplete.missing === 1 &&
    incomplete.total_usd === null && incomplete.per_accepted_usd === null, incomplete);
  const collision = await ingest(a, "src-cost", "retry",
    [ev("retry", 2, at(3, 2), "cost", { ...invoice, usd: 20 }, "implement")]);
  const disputed = await read(tokens.ann!);
  say("a conflicting invoice contributes no trusted dollars and preserves the earlier attempt",
    collision === 409 && disputed.accepted === 1 && disputed.tries === 2 && disputed.known_usd === 0.5 &&
    disputed.missing === 1 && disputed.per_accepted_usd === null, [collision, disputed]);
  {
    // The disputed record is the earlier failed try: its money is unknown, so the Change has no full cost.
    const { a: h, tokens: t } = hub();
    const failed = eventsOf("first", "red/api", "failed", 10, issue);
    await ingest(h, "src-cost", "first", failed);
    const merged = eventsOf("later", "red/api", "merged_new", 3, issue);
    await ingest(h, "src-cost", "later", merged);
    h.db.insert(schema.prOutcomes).values({ prUrl: merged.find((e) => e.type === "pr.opened")!.data.url as string, repo: "red/api", state: "merged", mergedAt: at(2), checkedAt: at(1) }).run();
    const clash = await ingest(h, "src-cost", "first", [{ ...failed[1]!, data: { title: "other", task: "other" } }]);
    const after = (await call(h, "GET", path, t.ann!)).body;
    say("9.5 a disputed earlier attempt stays in its Change and leaves no full cost",
      clash === 409 && after.accepted === 1 && after.tries === 2 && after.missing === 1 && after.total_usd === null && after.per_accepted_usd === null, [clash, after]);
  }
  const other = await read(tokens.cat!);
  say("9.5 costs stay inside the caller's organisation", other.accepted === 0 && other.known_usd === 0, other);
  const invalid = await call(a, "GET", "/v1/montrics/accepted-cost", tokens.ann!);
  say("9.5 a missing period is rejected", invalid.status === 400, invalid.body);
  const earlier = (await call(a, "GET", `/v1/montrics/accepted-cost?from=${at(12)}&to=${at(4)}`, tokens.ann!)).body;
  say("9.5 a period before the merge has no accepted work", earlier.accepted === 0 && earlier.per_accepted_usd === null, earlier);
}

{
  const { a, tokens } = hub();
  const pr = "https://github.com/red/api/pull/199", issue_ref = "red/api#199";
  for (const [run, days, merge] of [["retry-a", 4, false], ["retry-b", 3, true]] as const) {
    const own = eventsOf(run, "red/api", "running", days, { issue_ref });
    own.push(
      ev(run, 2, at(days, 2), "cost", { session_id: "build", invoice_id: "exact-provider-charge", usd: 2 }, "implement"),
      ...(merge ? [ev(run, 3, at(days, 3), "receipt.sealed", { verdict: "VERIFIED", signed: false, receipt_sha256: "c".repeat(64), path: null, not_proven: [] }, "seal")] : []),
      ev(run, merge ? 4 : 3, at(days, 4), "run.completed", { verdict: merge ? "VERIFIED" : "FAILED", cost_usd: 2, ...(merge ? { pr_url: pr } : {}) }),
    );
    await ingest(a, "src-cost", run, own);
  }
  a.db.insert(schema.prState).values({ prUrl: pr, state: "merged", draft: 0, mergedAt: at(2), checkedAt: at(1) }).run();
  const perRun = await call(a, "GET", "/v1/cost/run?source=src-cost&run=retry-b", tokens.ann!);
  const perChange = await call(a, "GET", `/v1/montrics/accepted-cost?from=${at(7)}&to=${at(0)}`, tokens.ann!);
  say("9.5 the run detail and company metrics count an invoice once across two tries",
    perRun.body.bought?.tries === 2 && perRun.body.bought?.per_merged_usd === 2 &&
    perChange.body.tries === 2 && perChange.body.per_accepted_usd === 2, [perRun.body.bought, perChange.body]);
  a.db.$client.query("update runs set cost_usd=null, partial_usd=0, measured_sessions=1 where source_id='src-cost' and run_id='retry-b'").run();
  const missing = await call(a, "GET", "/v1/cost/run?source=src-cost&run=retry-b", tokens.ann!);
  say("9.5 no retained subtotal does not become measured zero",
    missing.body.spent_usd === null && missing.body.spend_coverage === "partial" && missing.body.bought?.per_merged_usd === null, missing.body);
}

// ---- A company's own numbers (PUT and DELETE /v1/montrics/business): removal, redaction, and who sees them ----
{
  const { a, tokens } = hub(), goal = "g-1";
  const send = (who: string, metric: string, source: string, value: number, measured_at: string) => call(a, "PUT", "/v1/montrics/business", tokens[who]!, { source, numbers: [{ goal, metric, value, measured_at }] });
  const seen = async (who: string) => ((await call(a, "GET", "/v1/montrics", tokens[who]!)).body.company?.rows ?? []) as { metric: string; source: string; value: number }[];
  const drop = (who: string, metric: string, source: string) => call(a, "DELETE", "/v1/montrics/business", tokens[who]!, { goal, metric, source });
  await send("ann", "signups", "crm", 1, "2026-01-01");
  await send("ann", "signups", "crm", 2, "2026-01-02");
  const gone = await drop("ann", "signups", "crm"), after = await seen("ann"), unknown = await drop("ann", "signups", "crm");
  await send("ann", "signups", "crm", 3, "2026-01-01");
  const again = await seen("ann");
  say("numbers 1: a removal takes away every earlier send, a later send shows again, an unknown number is 404",
    gone.status === 200 && after.length === 0 && unknown.status === 404 && again.length === 1 && again[0]!.value === 3, [gone, after, unknown, again]);
  await drop("ann", "signups", "crm");
  const secret = "ghp_" + "Z9".repeat(18), long = "x".repeat(84) + " token=a"; // 92 characters sent, 101 once redacted
  await send("ann", long, `crm ${secret}`, 1, "2026-01-01");
  const shown = (await seen("ann"))[0]!, kept = JSON.stringify(a.db.$client.query("select detail from actions").all());
  const removed = await drop("ann", shown.metric, shown.source);
  say("numbers 2: a secret in a metric or source is stored redacted, and the number can still be removed by what is shown",
    !JSON.stringify(shown).includes(secret) && !kept.includes(secret) && shown.metric.includes("token=[REDACTED]") && removed.status === 200 && (await seen("ann")).length === 0, [shown, removed]);
  const { createCompany, holdTo, placeOrg, setCompanyMember } = await import(`${cp}/db/company.ts`);
  await send("ann", "mrr", "billing", 5, "2026-01-03");
  await send("cat", "mrr", "billing", 9, "2026-01-03");
  const values = async (who: string) => (await seen(who)).map((r) => r.value).sort();
  const red = await values("ann"), blue = await values("cat");
  createCompany(a.db, { id: "co" }); placeOrg(a.db, "red", "co"); placeOrg(a.db, "blue", "co");
  setCompanyMember(a.db, { company: "co", userId: "ann", role: "viewer" });
  const both = await values("ann");
  holdTo(a.db, { org: "red", userId: "bob", teams: [], repos: ["red/api"], by: "ann" });
  const heldPage = await call(a, "GET", "/v1/montrics", tokens.bob!);
  say("numbers 3: one organisation reads no other's, a company reader reads each, a held person gets no company field",
    JSON.stringify(red) === "[5]" && JSON.stringify(blue) === "[9]" && JSON.stringify(both) === "[5,9]" && heldPage.status === 200 && !("company" in heldPage.body), [red, blue, both, heldPage.status]);
  const sendBatch = (source: string | undefined, numbers: unknown[]) => call(a, "PUT", "/v1/montrics/business", tokens.ann!, { source, numbers });
  const good = { goal, metric: "batch", value: 1, measured_at: "2026-01-01" };
  const bad = [{ ...good, measured_at: new Date(Date.now() + 86_400_000).toISOString() }, { ...good, measured_at: "2026-01-01T10:00:00" }, { ...good, value: "5" }, { ...good, goal: undefined }];
  const answers = [await sendBatch(undefined, [good]), ...(await Promise.all(bad.map((n) => sendBatch("crm", [good, n]))))];
  say("numbers 5: a batch with one bad number (future, no zone, not a number, no source, no goal) records nothing",
    answers.every((r) => r.status === 400 && r.body.code === "bad_number") && !(await seen("ann")).some((r) => r.metric === "batch"), answers);
  const order = async () => (await seen("ann")).filter((r) => r.metric === "order").map((r) => `${r.source} ${r.value}`).sort();
  await send("ann", "order", "crm", 2, "2026-01-02");
  await send("ann", "order", "crm", 1, "2026-01-01");
  const older = await order();
  await send("ann", "order", "crm", 3, "2026-01-02");
  await send("ann", "order", "web", 4, "2026-01-01");
  const equal = await order();
  say("numbers 6: an older measured time sent later does not replace a newer one, an equal one takes the later send, and two sources are two rows",
    JSON.stringify(older) === '["crm 2"]' && JSON.stringify(equal) === '["crm 3","web 4"]', [older, equal]);
  const asGoal = await sendBatch("crm", [good, { ...good, goal: secret }]);
  await sendBatch("crm", [{ ...good, metric: "unit", unit: secret }]);
  const stored = (a.db.$client.query("select target, detail from actions where kind like 'montrics.%'").all() as { target: string; detail: string }[]).map((r) => `${r.target} ${r.detail}`).join("\n");
  const worded = await sendBatch("crm", [{ ...good, goal: "risk-reduction-program-2026", metric: "worded" }]);
  say("numbers 7b: a goal id whose words hold sk- is taken", worded.status === 200, [worded]);
  say("numbers 7: the goal and unit of a sent number are checked before it is kept",
    asGoal.status === 400 && !stored.includes(secret) && stored.includes('"unit":"[REDACTED') && !(await seen("ann")).some((r) => r.metric === "batch"), [asGoal, stored.includes(secret)]);
}

// ---- A goal's figures beside a company's number: a long goal (program- changes) and a wide change (wc-) count their work; an unknown goal has none ----
{
  const { a, tokens } = hub(), long = "0123456789abcdef", wide = "wc-0123456789ab";
  for (const [i, change] of [`program-${long}`, `${wide}.ba9876543210`].entries()) await ingest(a, "src-goals", `goal-run-${i}`, eventsOf(`goal-run-${i}`, "red/api", "merged_new", 3, { change_id: change }));
  for (const r of a.db.select().from(schema.runs).all()) if (r.prUrl) a.db.insert(schema.prState).values({ prUrl: r.prUrl, state: "merged", mergedAt: at(2), checkedAt: new Date(NOW).toISOString() }).onConflictDoNothing().run();
  await call(a, "PUT", "/v1/montrics/business", tokens.ann!, { source: "crm", numbers: [long, wide, "0000000000000000"].map((goal) => ({ goal, metric: "signups", value: 1, measured_at: "2026-01-01" })) });
  const got: unknown[] = [];
  let same = true;
  for (const who of [tokens.ann!, "owner-token"]) {
    const rows = ((await call(a, "GET", "/v1/montrics", who)).body.company?.rows ?? []) as { goal: string; loki: Record<"delivered" | "spent", { n: number; value: number | null; rows: string }> | null }[];
    for (const goal of [long, wide]) {
      const loki = rows.find((r) => r.goal === goal)?.loki;
      for (const f of loki ? [loki.delivered, loki.spent] : []) {
        const listed = (await call(a, "GET", f.rows, who)).body.total;
        got.push([goal, f.n, listed, f.rows]);
        same &&= f.n > 0 && listed === f.n && f.rows.includes(`goal=${goal}`);
      }
      same &&= !!loki;
    }
    same &&= rows.find((r) => r.goal === "0000000000000000")?.loki === null;
  }
  say("numbers 4: delivered and spent per goal equal their rows, for a long goal and a wide change, asked by an admin and by the owner, and an unknown goal has none", same, got);
}

// Load (tests/night/load.ts times it at 10,000 runs): the facts behind every Montrics page are read in as many statements for 40 more
// runs as for none, and events by run and type, and actions by kind and target, are read through their own index.
{
  const mf = await import(`${cp}/server/montrics_facts.ts`);
  const { a } = hub(), client = a.db.$client as any;
  const add = async (from: number, to: number) => { for (let i = from; i < to; i++) await ingest(a, "src-load", `load-${i}`, eventsOf(`load-${i}`, "red/api", "merged_new", 2)); };
  const reads = (): number => {
    mf.factsOf(a.db, undefined); // whatever the first read after a write brings up to date is not counted
    mf.forgetFacts(a.db);
    let n = 0;
    const seen: { s: any; own: Record<string, unknown> }[] = [], real = { query: client.query, prepare: client.prepare };
    for (const how of ["query", "prepare"] as const) client[how] = function (...args: unknown[]) {
      const s = (real[how] as any).apply(client, args);
      if (seen.some((x) => x.s === s)) return s;
      const own: Record<string, unknown> = {};
      for (const run of ["all", "get", "values"]) { const f = s[run]; own[run] = f; s[run] = (...p: unknown[]) => { n++; return f.apply(s, p); }; }
      seen.push({ s, own });
      return s;
    };
    try { mf.factsOf(a.db, undefined); } finally { Object.assign(client, real); for (const x of seen) Object.assign(x.s, x.own); }
    return n;
  };
  await add(0, 5);
  const few = reads();
  await add(5, 45);
  const many = reads();
  say("load: the Montrics facts take no more statements for 45 runs than for 5", few > 0 && many <= few + 2, { few, many });
  // Plants: db/reads.ts changeMark returning one fixed text (another program's write stays unseen); keeper never keeping (the second read asks again);
  // routes/needs.ts readCards not called (statements grow with the cards).
  {
    const file = join(scratch, "kept.db"), { a: h, tokens: t } = hub({}, file), sq = h.db.$client as any;
    const statements = async (ask: () => unknown): Promise<number> => {
      let n = 0;
      const seen: { s: any; own: Record<string, unknown> }[] = [], real = { query: sq.query, prepare: sq.prepare };
      for (const how of ["query", "prepare"] as const) sq[how] = function (...args: unknown[]) {
        const s = (real[how] as any).apply(sq, args);
        if (seen.some((x) => x.s === s)) return s;
        const own: Record<string, unknown> = {};
        for (const run of ["all", "get", "values"]) { const f = s[run]; own[run] = f; s[run] = (...p: unknown[]) => { n++; return f.apply(s, p); }; }
        seen.push({ s, own });
        return s;
      };
      try { await ask(); } finally { Object.assign(sq, real); for (const x of seen) Object.assign(x.s, x.own); }
      return n;
    };
    // a run the watch paused asks for a person by itself, one card for each
    const fail = async (from: number, to: number) => { for (let i = from; i < to; i++) { const run = `kept-${i}`; await ingest(h, "src-kept", run, [...eventsOf(run, "red/api", "running", 0), ev(run, 2, at(0, -1), "watch.paused", { why: `it stood out ${i}` })]); } };
    await fail(0, 2);
    const facts = () => mf.factsOf(h.db, undefined, Date.now());
    facts();
    const changed = await statements(() => { h.db.$client.query("update orgs set name = 'first' where id = 'red'").run(); facts(); });
    const same = await statements(facts);
    say("kept reads: the facts are not read again while the store stands still", same > 0 && same * 2 < changed, { changed, same });
    const name = async (): Promise<unknown> => (await call(h, "GET", "/v1/montrics", t.ann!)).body.names?.orgs?.red;
    const before = await name(), { openDb } = await import(`${cp}/db/migrate.ts`), other = openDb(file);
    other.sqlite.query("update orgs set name = 'Renamed elsewhere' where id = 'red'").run();
    other.sqlite.close();
    const after = await name();
    say("kept reads: a change written by another program shows in the next answer", before === "first" && after === "Renamed elsewhere", { before, after });
    const needs = async (): Promise<[number, number]> => {
      await call(h, "GET", "/v1/needs", t.ann!);
      let cards = 0;
      const n = await statements(async () => { cards = (await call(h, "GET", "/v1/needs", t.ann!)).body.queue.length; });
      return [cards, n];
    };
    const [few, a1] = await needs();
    await fail(2, 14);
    const [many, a2] = await needs();
    say("needs: a page of many cards takes no more statements than a page of two", few >= 2 && many >= few + 8 && a2 <= a1 + 4, { few, a1, many, a2 });
  }
  const plan = (sql: string): string => JSON.stringify(client.query(`explain query plan ${sql}`).all());
  const byRun = plan("select data from events where run_id in ('a', 'b') and type = 'cost'"), byTarget = plan("select id from actions where kind = 'x' and target = 'y'");
  say("load: events by run and type, and actions by kind and target, use their index", byRun.includes("events_run_type") && byTarget.includes("actions_kind_target"), { byRun, byTarget });
}
