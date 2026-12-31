import "./home-guard.ts";
// Fixture for the Hub part of 13.3.0 "Safe at scale": an agent's own credential (lka_) reads and nothing else, a run paused by the watch is a hold that
// ends when the run resumes, and the safety read sums a run's network.summary events. Prints "ok <leg>" or "bad <leg>: <why>"; exit 1 on any bad.
// New file: each lane of the train owns one safe-<lane>.ts. In-process on a throwaway HOME and a SQLite file under it: nothing is bound or spawned.
// Usage: bun tests/min/fixtures/safe-hub.ts   (run from the repository root)
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const ROOT = process.cwd();
const T = mkdtempSync(join(realpathSync(tmpdir()), "loki-safe-hub."));
process.env["HOME"] = T;
process.env["LOKI_WORKSPACE_FILE"] = join(T, "workspace.json");
const CP = join(ROOT, "packages/control-plane/src");
const { createApp } = await import(join(CP, "server/app.ts"));
const { apiGuard, actorLabel, ROUTE_SCOPES } = await import(join(CP, "server/auth.ts"));
const { actorStore } = await import(join(CP, "server/actor.ts"));
const { rebuildRun } = await import(join(CP, "server/runs.ts"));
const { mintAgentToken } = await import(join(ROOT, "loki-ts/src/util/agent_identity.ts"));
const { Hono } = await import(Bun.resolveSync("hono", CP));
void actorStore;

let bad = 0;
const say = (good: boolean, leg: string, why = ""): void => { if (!good) bad++; process.stdout.write(`${good ? "ok" : "bad"} ${leg}${good ? "" : `: ${why}`}\n`); };
const OWNER = "owner-token-for-safe-hub-fixture", SHA = createHash("sha256").update(OWNER).digest("hex");
const SRC = "s1", RUN = "r1";
const { app, db, close } = createApp({ dbPath: join(T, "hub.db"), token: OWNER, owner: "owner", repoDir: T });
const sqlite = db.$client;
let seq = 0;
const put = (type: string, data: Record<string, unknown>, stage: string | null = null): void => {
  seq++;
  sqlite.query("insert into events (source_id, run_id, seq, ts, type, stage, data, line_sha256, received_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(SRC, RUN, seq, new Date(Date.UTC(2026, 11, 21, 10, 0, seq)).toISOString(), type, stage, JSON.stringify(data), `x${seq}`, "2026-12-21T10:00:00.000Z");
};
const counts = { refused_hosts: 2, refused_requests: 3, denied_commands: 0, credential_reads: 0, far_edits: 0 };
put("run.started", { trace_id: "a".repeat(32) });
put("session.started", { agent_id: `${RUN}/it1`, role: "builder", acts_for: "ada" }, "implement");
put("network.summary", { session_id: "it1", agent_id: `${RUN}/it1`, reached: [{ host: "api.example.com", count: 2, bytes: 100 }], refused: [{ host: "bad.example.net", count: 1 }], commands: 3, denied: 1, log_n: 4, log_sha256: "1".repeat(64), source: "proxy" });
put("session.ended", { agent_id: `${RUN}/it1`, role: "builder", acts_for: "ada" }, "implement");
put("session.started", { agent_id: `${RUN}/it2`, role: "checker", acts_for: "ada" }, "verify");
put("network.summary", { session_id: "it2", agent_id: `${RUN}/it2`, reached: [{ host: "api.example.com", count: 5, bytes: 50 }, { host: "registry.example.org", count: 1, bytes: 9 }], refused: [{ host: "bad.example.net", count: 2 }], commands: 1, denied: 0, log_n: 9, log_sha256: "2".repeat(64), source: "proxy" });
put("session.ended", { agent_id: `${RUN}/it2`, role: "checker", acts_for: "ada" }, "verify");
rebuildRun(db, SRC, RUN);

const req = (path: string, init: { method?: string; bearer?: string; body?: unknown } = {}): Promise<Response> =>
  Promise.resolve(app.request(path, { method: init.method ?? "GET", headers: { authorization: `Bearer ${init.bearer ?? OWNER}`, "content-type": "application/json", host: "localhost" }, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }));
const claim = (over: Record<string, unknown> = {}) => ({ v: 1, run: RUN, session: "it1", role: "builder", for: "ada", exp: Math.floor(Date.now() / 1000) + 600, ...over });
const AGENT = mintAgentToken(SHA, claim());

try {
  // the agent's credential reads its run, and is refused every write
  const got = await req(`/v1/runs/${SRC}/${RUN}`, { bearer: AGENT });
  say(got.status === 200, "agent token reads a run", `status ${got.status}`);
  for (const [name, method, path, body] of [["answer", "POST", `/v1/runs/${SRC}/${RUN}/answer`, { answer: "yes" }], ["decisions", "POST", `/v1/runs/${SRC}/${RUN}/decisions`, { item: "x", decision: "fair" }], ["grants", "POST", "/v1/grants", { goal: "g" }], ["grant check", "POST", "/v1/grants/check", { goal: "g" }], ["distrust", "POST", `/v1/runs/${SRC}/${RUN}/distrust`, { why: "no" }]] as const) {
    const r = await req(path, { method, bearer: AGENT, body });
    say(r.status === 403, `agent token is refused on ${name}`, `status ${r.status}`);
  }
  const expired = mintAgentToken(SHA, claim({ exp: Math.floor(Date.now() / 1000) - 5 }));
  say((await req(`/v1/runs/${SRC}/${RUN}`, { bearer: expired })).status === 401, "an expired agent token is refused", "not 401");
  say((await req(`/v1/runs/${SRC}/${RUN}`, { bearer: mintAgentToken(createHash("sha256").update("other").digest("hex"), claim()) })).status === 401, "an agent token of another owner is refused", "not 401");

  // the audit label of a request made with it starts with agent:
  const probe = new Hono();
  let label = "";
  probe.use("/v1/*", apiGuard({ db, token: OWNER, owner: "owner" }));
  probe.get("/v1/runs/:source/:run", (c) => { label = actorLabel(); return c.json({}); });
  await probe.request(`/v1/runs/${SRC}/${RUN}`, { headers: { authorization: `Bearer ${AGENT}`, host: "localhost" } });
  say(label.startsWith("agent:") && label.includes(`${RUN}/it1`) && !label.startsWith("user:"), "audit label starts with agent:", label);

  // the commands of a run: the vouched log's lines, else the event's rows, and null when no event holds a total
  const { commandsOf } = await import(join(CP, "server/routes/safety.ts"));
  const row = (type: string, data: Record<string, unknown>): Record<string, unknown> => ({ type, ts: "2026-12-24T00:00:00Z", stage: null, seq: 0, data });
  const cmd = (what: string): Record<string, unknown> => ({ kind: "command", ts: "2026-12-24T00:00:00Z", session: "c1", agent: "r1/c1", what, seconds: 2 });
  const ranTwo = [row("session.started", { session_id: "c1", agent_id: "r1/c1" }), row("session.commands", { session_id: "c1", total: 2, commands: [{ tool: "Bash", seconds: 2, what: "npm test" }] })];
  say(commandsOf([row("session.commands", { session_id: "c1", commands: [] })], null) === null, "commands with no total read as not recorded");
  const all = commandsOf(ranTwo, [cmd("npm test"), cmd("ls")]);
  say(all?.total === 2 && all.shown.length === all.total, "a vouched log shows every command", JSON.stringify(all));
  const five = commandsOf(ranTwo, null);
  say(five?.total === 2 && five.shown.length === 1 && five.shown[0].agent === "r1/c1", "with no vouched log the event's rows are shown with their agent", JSON.stringify(five));
  // safety sums the two network.summary events
  const safety = await (await req(`/v1/runs/${SRC}/${RUN}/safety`)).json() as { trace: { id: string }; agents: unknown[]; network: { reached: { host: string; count: number; bytes: number }[]; refused: { host: string; count: number }[]; commands: number; denied: number; sessions: number; log_sha256: string; source: string }; trust: { state: string } };
  const api = safety.network.reached.find((h) => h.host === "api.example.com");
  say(safety.network.sessions === 2 && api?.count === 7 && api.bytes === 150, "safety sums reached hosts over sessions", JSON.stringify(safety.network));
  say(safety.network.refused[0]?.host === "bad.example.net" && safety.network.refused[0].count === 3, "safety sums refused hosts", JSON.stringify(safety.network.refused));
  say(safety.network.commands === 4 && safety.network.denied === 1 && safety.network.log_sha256 === "2".repeat(64) && safety.network.source === "proxy", "safety sums commands and keeps the newest log head", JSON.stringify(safety.network));
  say(safety.trace.id === "a".repeat(32) && safety.agents.length === 2 && safety.trust.state === "trusted", "safety names the trace, the agents and the trust", JSON.stringify(safety));
  say((await req(`/v1/runs/${SRC}/${RUN}/safety`, { bearer: AGENT })).status === 200, "an agent reads the safety of its own run", "not 200");

  // a run paused by the watch is a hold, and leaves the list after run.resumed
  const needsHave = async (): Promise<{ why: string; title: string; about?: string } | null> => ((await (await req("/v1/needs")).json()) as { items: { id: string; why: string; title: string; kind: string }[] }).items.find((n) => n.id === `watch:${SRC}/${RUN}`) ?? null;
  say((await needsHave()) === null, "a run not paused is not a hold");
  put("stage.completed", { title: "Add a rate limit", source: "text" }, "intake");
  put("watch.paused", { session_id: "it1", agent_id: `${RUN}/it1`, why: "It asked two hosts it may not reach", counts, decided_by: "rule", rule: "refused_hosts" });
  const held = await needsHave();
  say(held !== null && held.title === "Loki paused this run" && held.why === "It asked two hosts it may not reach." && held.about === "Add a rate limit", "a paused run is a hold with the watch's sentence, and names its task", JSON.stringify(held));
  const after = await (await req(`/v1/runs/${SRC}/${RUN}/safety`)).json() as { watch: { kind: string }[] };
  say(after.watch.length === 1 && after.watch[0]!.kind === "paused", "safety lists what the watch saw", JSON.stringify(after.watch));
  put("stage.started", {}, "verify");
  say((await needsHave()) === null, "the hold leaves when the run goes on to its next stage");
  put("watch.paused", { session_id: "it2", agent_id: `${RUN}/it2`, why: "Again", counts, decided_by: "model" });
  say((await needsHave()) !== null, "a second pause is a hold again");
  put("run.resumed", {});
  say((await needsHave()) === null, "the hold leaves after run.resumed");
  put("watch.paused", { session_id: "it2", agent_id: `${RUN}/it2`, why: "Once more", counts, decided_by: "model" });
  sqlite.query("update runs set ended_at = ? where source_id = ? and run_id = ?").run("2026-12-21T11:00:00.000Z", SRC, RUN);
  say((await needsHave()) === null, "a paused run whose process is gone is not offered to go on");
  // the four lines never say more than the record shows: an unsigned success is not a success, and an edited record is never one to merge
  put("receipt.sealed", { verdict: "VERIFIED", not_proven: [] });
  put("run.completed", { verdict: "VERIFIED", not_proven: [] });
  rebuildRun(db, SRC, RUN);
  const { resultLines } = await import(join(CP, "server/result_lines.ts"));
  const read = (tampered: number, attested: number, signed: number): { label: string; sig: string; can_rerun: boolean } | null => {
    sqlite.query("update runs set tampered = ?, attested = ?, sig_checked = ? where source_id = ? and run_id = ?").run(tampered, attested, signed, SRC, RUN);
    return resultLines(db, SRC, RUN);
  };
  const said = [read(0, 1, 1), read(0, 1, 0), read(0, 0, 0), read(1, 0, 0)];
  say(said[0]?.label === "VERIFIED" && said[1]?.label === "VERIFIED" && said[1]?.sig === "not_checked" && said[2]?.label === "UNVERIFIED" && said[3]?.label === "TAMPERED" && said[2]?.can_rerun === false && said[3]?.can_rerun === false, "the four lines carry the label the record supports", JSON.stringify(said));
  // What an independent check ran and printed (#931): the owner reads it on the run; no route an agent's credential may read gives it, by any name. Every GET
  // route of one run is walked, so a new one is held to it. Planted defect: runs.ts saidToPerson without its actor check.
  const repo = join(T, "withheld"), dir = join(repo, ".loki/runs", RUN), MARK = "wanted 2 but got 3"; mkdirSync(dir, { recursive: true });
  const line = `not proved: 1 + 1 is 2: exit 1: ${MARK}`;
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ verdict: "NOT_PROVEN", not_proven: [line], held_by: [{ kind: "ask_not_proved", detail: line }], issue_acceptance: [{ line: "1 + 1 is 2", status: "unmet", reason: `a check failed in Loki's own run: ${MARK}` }], prove: { asks: [{ id: "1", text: "1 + 1 is 2", result: "not proved", cmd_line: "bash ask-1.sh", reason: `exit 1: ${MARK}` }] } }));
  sqlite.query("insert into local_repos (source_id, realpath, name, discovered_at) values (?, ?, ?, ?)").run(SRC, repo, "withheld", "2026-12-21T10:00:00.000Z");
  const mine = await (await req(`/v1/runs/${SRC}/${RUN}`)).json() as { checks_said?: { about: string; ran: string; printed: string }[] }, one = mine.checks_said?.[0];
  say(one?.about === "1 + 1 is 2" && one.ran === "bash ask-1.sh" && one.printed.includes(MARK), "a person reads what the independent check ran and printed", JSON.stringify(mine.checks_said ?? null));
  sqlite.query("update runs set ended_at = ? where source_id = ? and run_id = ?").run("2026-12-21T12:00:00.000Z", SRC, RUN); read(0, 1, 1); // finished, at a new time: the result route reads the receipt
  const told: string[] = []; let answered = 0;
  for (const [m, pattern] of ROUTE_SCOPES) {
    if (m !== "GET" || !pattern.startsWith("/v1/runs/:source/:run") || pattern.endsWith("/stream")) continue; // the stream sends the events route's rows and never ends
    const paths = pattern.endsWith("/*") ? ["receipt.json", "receipt.md"].map((n) => pattern.replace("*", n)) : [pattern];
    for (const p of paths) {
      const r = await req(p.replace(":source", SRC).replace(":run", RUN), { bearer: AGENT }), text = await r.text();
      if (r.status === 200) answered++;
      if (text.includes(MARK) || text.includes("ask-1.sh")) told.push(p);
    }
  }
  say(answered >= 5 && told.length === 0, "no route an agent's credential can read gives what the independent check ran or printed", `${answered} answered, told by ${told.join(" ")}`);
  // 13.53.0: the safety answer says what a host allowance needs, and the press sends the allowance first
  type Allow = { repo: string | null; paused: boolean; again: boolean };
  const allow = async (): Promise<Allow> => (await (await req(`/v1/runs/${SRC}/${RUN}/safety`)).json()) as Allow;
  sqlite.query("update runs set ended_at = null, origin_repo = null where source_id = ? and run_id = ?").run(SRC, RUN);
  put("watch.paused", { session_id: "it2", agent_id: `${RUN}/it2`, why: "Allow", counts, decided_by: "model" });
  const held2 = await allow();
  say(held2.paused && !held2.again && held2.repo === null, "safety of a paused run: paused, not to start again, no repository", JSON.stringify(held2));
  sqlite.query("update runs set origin_repo = ? where source_id = ? and run_id = ?").run("acme/app", SRC, RUN);
  say((await allow()).repo === "acme/app", "safety names the run's repository", "not acme/app");
  put("run.completed", { verdict: "NOT_PROVEN", not_proven: ["not proved: a"] });
  sqlite.query("update runs set ended_at = ?, verdict = 'NOT_PROVEN' where source_id = ? and run_id = ?").run("2026-12-21T13:00:00.000Z", SRC, RUN);
  const over = await allow();
  say(!over.paused && over.again === (resultLines(db, SRC, RUN)?.can_rerun === true) && over.again, "safety of an ended run that can be started again: again", JSON.stringify(over));
  const ui = join(ROOT, "packages/control-plane/ui/src/components/Safety.tsx");
  const { pressAllow, SafetyView, RefusedHosts, AllowedRows, hostShows, readSince } = await import(ui);
  const sent: [string, unknown][] = [], press = { source: SRC, run: RUN, repo: "acme/app", host: "api.example.com", until: "2027-01-06T00:00:00.000Z", why: "tests" };
  const ok = async (_m: string, path: string, body: unknown): Promise<unknown> => { sent.push([path, body]); return {}; };
  await pressAllow(ok, { ...press, then: null });
  say(sent.length === 1 && JSON.stringify(sent[0]) === JSON.stringify(["/v1/grants", { actions: ["host.reach"], repos: ["acme/app"], targets: ["api.example.com"], until: press.until, why: "tests" }]), "the press sends the five fields and no second call", JSON.stringify(sent));
  const refused = await pressAllow(async (_m: string, path: string): Promise<unknown> => { if (path.endsWith("/resume")) throw new Error("Everything is stopped."); return {}; }, { ...press, then: "go_on" });
  say(refused === "Allowed until 2027-01-06. It was not started: Everything is stopped.", "a refused second call leaves the allowance and says both", refused);
  const queued = await pressAllow(async (_m: string, path: string): Promise<unknown> => (path.endsWith("/retry") ? { ok: true, state: "queued" } : {}), { ...press, then: "again" });
  say(queued === "Allowed until 2027-01-06. It is in the queue again and waits for a runner.", "a start that waits in the queue is not called started", queued);
  const before = await pressAllow(async (): Promise<unknown> => ({ ok: true, note: "This host is already allowed for acme/app until 2026-12-30." }), { ...press, then: null });
  say(before === "This host is already allowed for acme/app until 2026-12-30.", "a host that was allowed before is said with the end that stands", before);
  const { createElement } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react/index.js"));
  const { renderToStaticMarkup } = await import(join(ROOT, "packages/control-plane/ui/node_modules/react-dom/server.js"));
  const view = (source: string, repo: string | null): string => renderToStaticMarkup(createElement(SafetyView, { error: null, source: SRC, run: RUN, onChanged: () => {}, x: { trace: { id: null, link: null }, agents: [], watch: [], trust: { state: "trusted", why: null, by: null, at: null }, network: { reached: [], refused: [{ host: "bad.example.net", count: 1 }], commands: 0, denied: 0, sessions: 1, log_sha256: null, source }, repo, paused: true, again: false } }));
  // The safety part offers no Allow until the repository's allowances are read; this render never reads them, so the button itself is asked of the list, read and empty.
  const list = (repo: string | null): string => renderToStaticMarkup(createElement(RefusedHosts, { source: SRC, run: RUN, repo, rows: [{ host: "bad.example.net", count: 1 }], then: null, grants: [], onDone: () => {} }));
  say(list("acme/app").includes(">Allow</button>") && !list(null).includes(">Allow</button>") && !view("none", "acme/app").includes(">Allow</button>") && !view("none", "acme/app").includes("Hosts refused") && view("none", "acme/app").split("bad.example.net").length === 1 && !view("proxy", null).includes(">Allow</button>") && view("proxy", null).includes("1 host was refused 1 time") && !view("proxy", null).includes("Reading what is allowed"), "a button only with a recorded network and a repository", list("acme/app") + view("proxy", null));
  say(!view("proxy", "acme/app").includes(">Allow</button>"), "no button while the allowed hosts are not read", view("proxy", "acme/app"));
  say(view("proxy", "acme/app").includes("Reading what is allowed for this repository"), "an unread list of allowed hosts is not shown as none", view("proxy", "acme/app"));
  const ended = renderToStaticMarkup(createElement(AllowedRows, { onDone: () => {}, rows: [{ id: "g1", targets: ["api.example.com"], until: "2020-01-01T00:00:00.000Z", given_by: "ada", taken_back_at: null, why: "old" }] }));
  say(ended.includes("api.example.com") && !ended.includes("Take back"), "an ended row has no Take back", ended);
  const shown = (pressed: boolean, readAgain: boolean, live: boolean): string => Object.entries(hostShows(pressed, readAgain, live)).filter(([, on]) => on).map(([k]) => k).join(" ");
  const seen = [shown(true, true, false), shown(true, false, false), shown(true, true, true), shown(false, false, true)];
  say(JSON.stringify(seen) === JSON.stringify(["button", "sentence", "sentence row", "row"]), "a host taken back shows the button again", JSON.stringify(seen));
  const rows: never[] = [], since = [readSince(rows, null), readSince(rows, rows), readSince(rows, []), readSince(null, [])];
  say(JSON.stringify(since) === "[false,false,true,false]", "a read of the allowed hosts that failed does not bring the button back after a press", JSON.stringify(since));
  // with organisations on, an agent's credential names none: its own run answers, no other run and no list does
  const tenant = new Hono();
  tenant.use("/v1/*", apiGuard({ db, token: OWNER, owner: "owner", tenancy: true }));
  tenant.all("*", (c) => c.json({}));
  const as = async (path: string): Promise<number> => (await tenant.request(path, { headers: { authorization: `Bearer ${AGENT}`, host: "localhost" } })).status;
  say((await as(`/v1/runs/${SRC}/${RUN}`)) === 200 && (await as(`/v1/runs/${SRC}/other`)) === 404 && (await as("/v1/runs")) === 403 && (await as("/v1/grants")) === 403, "with organisations on an agent reads its own run and no list");
} catch (e) {
  say(false, "fixture ran to the end", (e as Error).message);
} finally {
  close();
  rmSync(T, { recursive: true, force: true });
}
process.exit(bad > 0 ? 1 : 0);
