import "./home-guard.ts";
// Drives what a company with several organisations uses of the Hub (tests/min/control-ui.sh), in-process with made-up people, repositories and endpoints:
//   endpoints  #997: a run to a model endpoint an admin did not list does not start, a listed one does, a Hub that is away opens nothing, Loki's own
//              judges are held to the same list, and a statement says when the checker's model has no held-out count.
//   knowledge  #998: on a Hub other machines reach, a signed-in person asks for what their own organisation knows and was shared with them; nobody else,
//              no service and no old permission snapshot gets an answer, and every read is in the audit stream.
//   pushes     #1027: a push event marks a repository unread at once, only what changed is read again, a fact the push made wrong is never served as current,
//              and an organisation's receiver moves its own repositories only.
//   company    #1028: two organisations under one company. A person of the company reads the runs of both and no fact, member or setting of the other; a member
//              held to a team or a repository sees that and nothing else, in every list, in one run, in the queue and in what is known.
//   figures    #1029: the company's figures are the scorecard's and the work list's own counts over more rows, each figure's address lists exactly what it
//              counts, and nobody sends a card for, or reads the figures of, an organisation that is not theirs.
//   phone      the owner signed in on a phone answers, starts again and starts work on a Hub on one computer; nobody else does, and a stop holds.
//   two people #1030: two different answers to one ask stop there, both see both, and the run gets the one that is chosen; two people direct one run, on this
//              machine and on a runner, each under their own name.
// Usage: bun control-scale.ts <repo root> <scratch dir>   Prints PASS or FAIL lines.
//
// Planted defects, not yet planted (the suites are run after the release):
//   E1 company_endpoints.ts listed(): a port is ignored -> E2; E2 budget_cap.ts companyStart: a Hub that is away means no list -> E4; E3 credential_env.ts
//   claudeCallEnv without endpointRefusal -> E5; E4 company_endpoints.ts passes(): any count passes -> E6. E5 issues_run.ts: d.hold is not asked -> E10.
//   K1 routes/knowledge.ts asked(): the store of the owner's organisation for everybody -> K2, K3; K2 no getProvider check -> K1; K3 knowledge.ts
//   codeReaders: every checkout shared with org -> K2; K4 access.ts snapshotStale returns false -> K4; K5 knowledge.ts recorded() writes no row -> K5.
//   P1 knowledge.ts factRows without agedBy -> P2; P2 knowledge.ts brief() without the waiting filter -> P2; P3 code_index.ts index(): since ignored -> P3;
//   P4 pushes.ts settle() without commit_sha -> P5; P5 routes/knowledge.ts push: the owner's organisation for every caller -> P6; P6 knowledge.ts readPushes
//   without look() -> P7, P8; P7 pushes.ts whereNow: a checkout with edits is read -> P8; P8 pushes.ts dueForLook without the time -> P7; P9 knowledge.ts look():
//   a silent host is not remembered -> P9; P10 store.ts STATE_NOW is i.state alone -> P10.
//   C1 auth.ts runInOrg without who.company -> C2; C2 auth.ts runInOrg allows the company to write -> C3; C3 company.ts within() without repos -> C5; C4
//   auth.ts scopeRefusal without HELD_ROUTES -> C6; C5 access.ts outside() returns false -> C7; C6 company.ts heldTo keeps a repository that left -> C8.
//   F1 routes/montrics.ts viewFor without the company -> F1; F2 its rows route over another period -> F2; F3 PUT /v1/scorecards without the
//   organisation check -> F3; F4 measures/defs.ts sessionRow leaves out partial_usd -> F4.
//   A1 answers.ts differ() returns false -> A1; A2 answers.ts settle: no withdraw on a conflict -> A1, A5; A3 answers.ts gone() returns false -> A4; A4
//   queue.ts hubAnswerItem without `again` in the key -> A5; A5 routes/queue.ts beatWithNotes: notes of every item -> A7; A6 steer_inbox.ts deliverNote without the
//   test of intent-revisions.jsonl -> A8; A7 routes/control.ts resume without the conflict test -> A3.
//   Found by the lane's reader: R1 budget_cap.ts told(): any answer under 500 -> E8; R2 routes/company.ts change() without the ROLE_SCOPES test -> C10; R3
//   tenancy.ts removeMembership without endCompanyRoles -> C11; R4 routes/company.ts added() without currentLabel -> F5; R5 beatWithNotes: the oldest 200
//   directions of every run -> A10; R6 routes/work.ts: goals beside a list asked for by organisation -> F6.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!;
const scratch = process.argv[3]!;
const cp = `${root}/packages/control-plane/src`;
const ts = `${root}/loki-ts/src`;
const HOME = join(scratch, "home");
mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE_CODE|OPENROUTER|OPENCODE|GH_HOST|LOKI_CONTROL_URL|LOKI_CONTROL_TOKEN|LOKI_ENTERPRISE|_LOKI)/.test(k)) delete process.env[k];
process.env.HOME = HOME;

const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const git = (dir: string, ...a: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();

const { createApp } = await import(`${cp}/server/app.ts`);
const tn = await import(`${cp}/db/tenancy.ts`);
const { addCodeFact } = await import(`${ts}/knowledge/facts.ts`);
type App = ReturnType<typeof createApp>;

/** A Hub with two organisations, and a person with a token in each. */
function hub(o: Record<string, unknown> = {}): { a: App; tokens: Record<string, string> } {
  const a = createApp({ dbPath: ":memory:", token: "owner-token", tenancy: true, owner: "me", answerDir: join(scratch, `answers-${Math.random().toString(36).slice(2)}`), ...o }) as App;
  const tokens: Record<string, string> = {};
  for (const [org, repo, people] of [["red", "red/api", ["ann", "bob"]], ["blue", "blue/api", ["cat"]]] as const) {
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
type Answer = { status: number; body: any };
async function call(a: App, method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const r: Response = await a.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { requestIP: () => ({ address: "127.0.0.1" }) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
}

// ---- endpoints (#997) ----
{
  const { a, tokens } = hub();
  const { budgetStart } = await import(`${ts}/e10ext/budget_cap.ts`);
  const ce = await import(`${ts}/util/company_endpoints.ts`);
  const repo = join(scratch, "red-api");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "remote", "add", "origin", "https://github.com/red/api.git");
  let away = false;
  const fetchImpl = (async (u: string, init?: RequestInit) => {
    if (away) throw new Error("refused");
    return a.app.fetch(new Request(u, init), { requestIP: () => ({ address: "127.0.0.1" }) });
  }) as unknown as typeof fetch;
  const own = { LOKI_OPENCODE_MODEL: "own/coder", OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { own: { options: { baseURL: "https://llm.red.example:8443/v1", apiKey: "k" } } } }) };
  const start = async (token: string, provider: string, more: Record<string, string> = {}): Promise<{ rc: number | null; env: Record<string, string | undefined> }> => {
    const env: Record<string, string | undefined> = { HOME, PATH: process.env.PATH, LOKI_CONTROL_URL: "http://127.0.0.1", LOKI_CONTROL_TOKEN: token, ...more };
    return { rc: await budgetStart(repo, "e10-x", { usd: 0, source: "none" }, env, { fetchImpl, provider }), env };
  };
  const free = await start("owner-token", "claude");
  const none = JSON.parse(free.env[ce.COMPANY_ENV] ?? "{}"); // the organisation's empty answer goes with the run, so a yes that was only ever said on this machine does not count in its place
  say("E1 with no list every endpoint is allowed, and the run is told that this organisation has no list and said no yes", free.rc === null && none.hosts === null && none.checkers?.length === 0 && none.stand_in_yes === undefined, free);
  const put = await call(a, "PUT", "/v1/org/endpoints", tokens.ann!, { host: "llm.red.example:8443" });
  const denied = await call(a, "PUT", "/v1/org/endpoints", tokens.bob!, { host: "elsewhere.example" });
  const [listed, port, other] = [await start(tokens.bob!, "opencode", own), await start(tokens.bob!, "opencode", { ...own, OPENCODE_CONFIG_CONTENT: own.OPENCODE_CONFIG_CONTENT.replace("8443", "9443") }), await start("owner-token", "claude")];
  say("E2 an admin lists an endpoint; a run to it starts, and one to another host or port does not", put.status === 200 && denied.status === 403 && listed.rc === null && port.rc === 3 && other.rc === 3, [put.status, denied.status, listed.rc, port.rc, other.rc]);
  const blue = await call(a, "GET", "/v1/org/endpoints", tokens.cat!);
  say("E3 another organisation has no list and does not see this one's", blue.body.company_mode === false && !JSON.stringify(blue.body).includes("red"), blue.body);
  away = true;
  const [kept, keptOther] = [await start(tokens.bob!, "opencode", own), await start(tokens.bob!, "claude")];
  say("E4 with the Hub away the list it gave last holds", kept.rc === null && keptOther.rc === 3, [kept.rc, keptOther.rc]);
  away = false;
  const refused = [await start("lkt_ended", "opencode", own), await start("lkt_ended", "claude")];
  git(repo, "remote", "set-url", "origin", "https://github.com/red/never-asked.git");
  const unknown = await start("lkt_ended", "claude", { LOKI_ENTERPRISE: "true" });
  const hubOff = [await start("owner-token", "claude", { LOKI_ENTERPRISE: "true", LOKI_CONTROL: "0" }), await start("owner-token", "claude", { LOKI_CONTROL: "0" })]; // LOKI_CONTROL=0 turns the Hub off for this start; it must not turn off the company refusal
  git(repo, "remote", "set-url", "origin", "https://github.com/red/api.git");
  say("E8 a token the Hub refuses opens nothing: the last list holds, and a company install with no list does not start", refused[0]!.rc === null && refused[1]!.rc === 3 && unknown.rc === 3, [refused.map((r) => r.rc), unknown.rc]);
  say("E8 LOKI_CONTROL=0 does not get a company install past the list no Hub gave; a start of any other install with the Hub off goes on", hubOff[0]!.rc === 3 && hubOff[1]!.rc === null, hubOff.map((r) => r.rc));
  away = true;
  const { claudeCallEnv } = await import(`${ts}/util/credential_env.ts`);
  const judge = async (env: Record<string, string | undefined>): Promise<string> => { try { await claudeCallEnv(env); return "sent"; } catch (e) { return (e as Error).message; } };
  say("E5 Loki's own judge calls are refused in a run whose list does not name their endpoint", (await judge(listed.env)).includes("is not an endpoint red sends code to") && (await judge({ HOME })) === "sent", await judge(listed.env));
  const { statementBlocks } = await import(`${ts}/util/statement_blocks.ts`);
  const said = (env: Record<string, string | undefined>): string => JSON.stringify(statementBlocks({ provider: "opencode", model: "own/coder", external: false, events: [{ type: "session.started", stage: "prove", data: { model: "own/coder" } }], wallRan: false, lineMappingModel: null, env, agentVersion: () => "1" }));
  away = false;
  const count = (n: number, bad: number) => call(a, "PUT", "/v1/org/endpoints", tokens.ann!, { model: "own/coder", wrong_cases: n, wrong_verified: bad, source: "https://red.example/count" });
  await count(59, 0);
  const few = said((await start(tokens.bob!, "opencode", own)).env);
  await count(200, 1);
  const wrong = said((await start(tokens.bob!, "opencode", own)).env);
  await count(60, 0);
  const good = said((await start(tokens.bob!, "opencode", own)).env);
  say("E6 the statement names the endpoint and says the checker model is not calibrated until 60 wrong changes were tried and none read VERIFIED", [few, wrong].every((s) => s.includes("checker model not calibrated") && s.includes('"endpoint_host":"llm.red.example"')) && !good.includes("not calibrated"), [few, wrong, good]);
  const audit = await call(a, "GET", "/v1/audit?kind=endpoint.", tokens.ann!);
  // The commands that ask a model with no run of their own, and Loki's own loop.
  const { holdToEndpoints } = await import(`${ts}/e10ext/budget_cap.ts`);
  const hold = async (provider: string, more: Record<string, string> = {}): Promise<string | null> => (await holdToEndpoints(repo, { HOME, PATH: process.env.PATH, LOKI_CONTROL_URL: "http://127.0.0.1", LOKI_CONTROL_TOKEN: tokens.bob!, ...more }, { fetchImpl, provider })).refused;
  const ownServer = { LOKI_ACP_MODEL: "coder", OPENAI_BASE_URL: "https://llm.red.example:8443/v1" };
  const heldTo = [await hold("claude"), await hold("loki", ownServer), await hold("loki", { ...ownServer, OPENAI_BASE_URL: "https://elsewhere.example/v1" }), (await start(tokens.bob!, "loki", { LOKI_ACP_MODEL: "openrouter/a/b", OPENROUTER_API_KEY: "k" })).rc];
  say("E9 a command with no run is held to the list, and Loki's own loop starts only on a listed server", heldTo[0]!.includes("is not an endpoint red sends code to") && heldTo[1] === null && heldTo[2]!.startsWith("elsewhere.example is not") && heldTo[3] === 3, heldTo);
  const { issuesRun } = await import(`${ts}/commands/issues_run.ts`);
  let triaged = 0, told = "";
  const listed1 = JSON.stringify([{ number: 1, title: "t", body: "b", labels: [] }]);
  const deps = { repoDir: repo, lokiDir: join(repo, ".loki"), gh: (g: string[]) => ({ rc: 0, stdout: g[0] === "issue" ? listed1 : "[]", stderr: "" }), triage: async () => { triaged++; return { decision: "needs-info", reason: "r" }; }, decompose: async () => "", runner: async () => ({ rc: 1 }), hold: () => hold("claude"), estimate: () => ({ ok: false, reason: "none" }), confirm: async () => true, isTTY: false, worktree: { create: () => "", remove: () => undefined }, sleep: async () => undefined, now: () => new Date(), out: () => undefined, err: (s: string) => { told += s; } };
  const batch = await issuesRun({ slug: "red/api", label: null, milestone: null, limit: 5, parallel: 1, draft: false, dryRun: false, yes: true, comment: false, split: true, triage: true, json: false }, deps);
  say("E10 loki issues run --triage sends no issue to a model whose endpoint is not listed", batch === 3 && triaged === 0 && told.includes("nothing was run: api.anthropic.com is not an endpoint red sends code to"), [batch, triaged, told]);
  say("E7 who listed the endpoint is in the audit log", JSON.stringify(audit.body).includes("endpoint.add") && JSON.stringify(audit.body).includes("user:ann@red"), audit.body);
  a.close();
}

// ---- the knowledge service (#998) ----
{
  const { KnowledgeStore } = await import(`${ts}/knowledge/store.ts`);
  const { CodeIndex } = await import(`${ts}/knowledge/code_index.ts`);
  const { Knowledge } = await import(`${ts}/knowledge/knowledge.ts`);
  const { setProvider } = await import(`${cp}/db/people.ts`);
  const { a, tokens } = hub({ loopbackOnly: false });
  const signIn = (org: string) => setProvider(a.db, org, { kind: "oidc", issuer: "https://idp.example", client_id: "x", base_url: "https://hub.example", default_role: "member" });
  const dir = join(HOME, ".loki", "knowledge");
  const checkout = (org: string): string => {
    const d = join(scratch, `${org}-code`);
    mkdirSync(join(d, "src"), { recursive: true });
    git(d, "init", "-q", "-b", "main");
    git(d, "remote", "add", "origin", `https://github.com/${org}/api.git`);
    writeFileSync(join(d, "src", "pay.ts"), `export function pay${org}() { return "the ${org} way to pay"; }\n`);
    git(d, "add", "-A");
    git(d, "commit", "-q", "-m", "c");
    return d;
  };
  const layers: Record<string, any> = {};
  for (const org of ["red", "blue"]) {
    const k = new Knowledge(new KnowledgeStore(a.db.$client, dir, org), new CodeIndex(dir));
    const s = k.connect(checkout(org));
    await k.sync(s);
    addCodeFact(k.store, s, { text: `the ${org} payment secret is in the vault`, path: "src/pay.ts", symbol: `pay${org}` });
    layers[org] = { k, s };
  }
  const find = (token: string, q = "payment") => call(a, "GET", `/v1/knowledge/find?what=text&q=${q}`, token);
  const before = await find(tokens.ann!);
  signIn("red");
  signIn("blue");
  const service = tn.createToken(a.db, { orgId: "red", name: "svc", role: "member" }).token;
  const [asOwner, asService, none] = [await find("owner-token"), await find(service), await call(a, "GET", "/v1/knowledge", "nothing")];
  say("K1 the network gets no knowledge before a sign-in is set up, and never as a service, the Hub's own token or nobody", before.body.code === "sign_in_required" && [asOwner, asService].every((r) => r.body.code === "person_required") && none.status === 401, [before, asOwner, asService, none.status]);
  const unshared = await find(tokens.ann!);
  layers.red.k.share(layers.red.s, ["org"]);
  layers.blue.k.share(layers.blue.s, ["org"]);
  const [red, blue] = [await find(tokens.ann!), await find(tokens.cat!)];
  const text = (r: Answer): string => JSON.stringify(r.body);
  say("K2 a checkout is read by the organisation only once an admin shared it, and each organisation reads its own", unshared.body.facts.length === 0 && red.body.facts.length === 1 && text(red).includes("red payment") && !text(red).includes("blue") && text(blue).includes("blue payment") && !text(blue).includes("red"), [unshared.body, red.body, blue.body]);
  const named = await call(a, "GET", `/v1/knowledge/find?what=text&q=payment&source=${layers.red.s.id}`, tokens.cat!);
  const map = await call(a, "GET", "/v1/knowledge", tokens.cat!);
  const mcp = await call(a, "POST", "/v1/knowledge/mcp", tokens.cat!, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "knowledge_find", arguments: { what: "text", query: "red payment secret" } } }, { accept: "application/json, text/event-stream" });
  say("K3 tenant B cannot read tenant A's facts by naming the source, in the map or over MCP", named.status === 404 && !text(named).includes("vault") && !text(map).includes("red/api") && mcp.status === 200 && text(mcp).includes("the blue payment") && !text(mcp).includes("the red payment"), [named.body, map.body, mcp.body]);
  a.db.$client.query("update knowledge_snapshots set taken_at = '2020-01-01T00:00:00.000Z' where tenant = 'red'").run();
  const team = new KnowledgeStore(a.db.$client, dir, "red");
  const tracker = team.addSource({ kind: "tracker", name: "jira:PAY", location: "jira:PAY" });
  team.replace(tracker.id, { readers: ["jira:ann"], items: [{ id: "PAY-1", kind: "ticket", title: "payment ticket", body: "refunds", at: "2026-01-01T00:00:00Z" }] });
  const hidden = await find(tokens.ann!, "ticket");
  layers.red.k.link(tracker, "ann", ["jira:ann"]);
  const linked = await find(tokens.ann!, "ticket");
  const notBob = await find(tokens.bob!, "ticket");
  a.db.$client.query("update knowledge_snapshots set taken_at = '2020-01-01T00:00:00.000Z' where source_id = ?").run(tracker.id);
  const old = await find(tokens.ann!, "ticket");
  say("K4 a tracker's own rights hold for the person an admin linked to an account, and an old snapshot refuses", !text(hidden).includes("payment ticket") && text(linked).includes("payment ticket") && !text(notBob).includes("payment ticket") && old.status === 409 && old.body.code === "stale_snapshot", [hidden.body, linked.body, notBob.body, old]);
  const reads = (a.db.$client.query("select actor, result, org_id from actions where kind = 'knowledge.read'").all() as { actor: string; result: string; org_id: string }[]);
  const stream = await call(a, "GET", "/v1/audit/export", tokens.ann!);
  say("K5 every remote read, answered or refused, is in its organisation's audit stream under the reader's name", reads.some((r) => r.actor === "user:cat@blue" && r.org_id === "blue" && r.result.startsWith("refused")) && reads.some((r) => r.actor === "user:ann@red" && r.org_id === "red" && r.result === "refused: stale_snapshot") && String(text(stream)).includes("knowledge.read") && !String(text(stream)).includes("user:cat@blue"), reads);
  const plain = createApp({ dbPath: ":memory:", token: "owner-token", tenancy: false, loopbackOnly: false });
  say("K6 with organisations off a Hub on the network has no knowledge service", (await call(plain, "GET", "/v1/knowledge", "owner-token")).status === 404);
  plain.close();
  a.close();
}

// ---- push events and the index service (#1027) ----
{
  const { KnowledgeStore } = await import(`${ts}/knowledge/store.ts`);
  const { CodeIndex } = await import(`${ts}/knowledge/code_index.ts`);
  const { Knowledge } = await import(`${ts}/knowledge/knowledge.ts`);
  const px = await import(`${ts}/knowledge/pushes.ts`);
  const { a, tokens } = hub({ loopbackOnly: false });
  const host = join(scratch, "host", "red", "api");
  mkdirSync(join(host, "src"), { recursive: true });
  git(host, "init", "-q", "-b", "main");
  const push = (files: Record<string, string>): string => {
    for (const [f, t] of Object.entries(files)) writeFileSync(join(host, f), t);
    git(host, "add", "-A");
    git(host, "commit", "-q", "-m", "c");
    return git(host, "rev-parse", "HEAD");
  };
  // a stand-in for the TypeScript indexer: it writes an empty index and says that it ran
  const bin = join(scratch, "bin");
  const ran = join(scratch, "indexer-ran");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "scip-typescript"), `#!/bin/bash\necho run >> "${ran}"\nwhile [ $# -gt 0 ]; do [ "$1" = --output ] && : > "$2"; shift; done\n`, { mode: 0o755 });
  const runs = (): number => (existsSync(ran) ? readFileSync(ran, "utf8").split("\n").length - 1 : 0);
  push({ "package.json": '{"name":"api"}', "src/a.ts": "export function fee() { return 1; }\n", "README.md": "a\n" });
  const index = new CodeIndex(join(HOME, "index"), { ...process.env, PATH: `${bin}:/usr/bin:/bin` });
  let ahead = 0; // minutes this store's clock is ahead
  const k = new Knowledge(new KnowledgeStore(a.db.$client, join(HOME, "index"), "red", () => new Date(Date.now() + ahead * 60_000)), index);
  const after = async (minutes: number): Promise<number> => { ahead += minutes; return k.readPushes(); };
  const s = k.connect(`file://${host}`);
  await k.sync(s);
  addCodeFact(k.store, k.store.source(s.id), { text: "the fee is one", path: "src/a.ts", symbol: "fee" });
  const states = (): string => k.find("facts", "fee").facts.map((f: { state: string }) => f.state).join();
  const brief = (): string => k.brief(s.location, "change the fee");
  say("P1 the service keeps a clone of its own and answers from it", s.config.kept === true && s.name === "red/api" && states() === "current" && brief().includes("the fee is one"), [s, states()]);
  const intake = tn.createToken(a.db, { orgId: "red", name: "hook", role: "intake" }).token;
  const other = tn.createToken(a.db, { orgId: "blue", name: "hook", role: "intake" }).token;
  const send = (token: string, commit: string, ref = "refs/heads/main") => call(a, "POST", "/v1/knowledge/push", token, { ref, after: commit, repository: { full_name: "red/api", default_branch: "main" }, pusher: { name: "x" } });
  const wrong = push({ "src/a.ts": "export function fee() { return 2; }\n" });
  const told = await send(intake, wrong);
  const unreadFacts = k.find("facts", "fee").facts;
  say("P2 from the moment the push is written down the fact it made wrong is not current, in an answer or in a brief", told.status === 202 && told.body.state === "waiting" && unreadFacts[0].state === "stale" && unreadFacts[0].why_stale.includes("has not been read since") && !brief().includes("the fee is one"), [told, unreadFacts]);
  const before = runs();
  const said: any[] = [];
  await k.readPushes((r: any) => said.push(r));
  const afterCode = runs();
  await send(intake, push({ "README.md": "b\n" }));
  await k.readPushes((r: any) => said.push(r));
  say("P3 only what changed is read: one changed file runs its indexer once, a changed text file runs none", afterCode === before + 1 && runs() === afterCode && said.length === 2 && said[0].index.changed === 1 && said[1].index.changed === 1 && said[1].index.engine.some((e: any) => e.part.startsWith("TypeScript") && e.state === "indexed"), [before, afterCode, runs(), said.map((r) => [r.note, r.index])]);
  say("P4 after the read the wrong fact is stale for a reason of its own, and the new code is answered from", states() === "stale" && !brief().includes("the fee is one") && k.find("text", "return 2").code.length === 1, [states(), k.find("text", "return 2").code]);
  const first = push({ "README.md": "c\n" });
  await send(intake, first);
  const taken = px.takeNext(a.db.$client);
  const second = push({ "README.md": "d\n" });
  await send(intake, second);
  const lost = px.settle(a.db.$client, taken, { ok: true });
  say("P5 a push that comes while an older one is read still waits", taken.commit_sha === first && lost === false && px.unread(k.store).get(s.id).commit_sha === second && px.anyWaiting(a.db.$client), [taken, lost]);
  await k.readPushes();
  const theirs = await send(other, wrong);
  const branch = await send(intake, wrong, "refs/heads/feature");
  const person = await call(a, "POST", "/v1/knowledge/push", tokens.ann!, { repo: "red/api", commit: wrong });
  const bad = await call(a, "POST", "/v1/knowledge/push", intake, { repo: "red/api", commit: "main" });
  say("P6 another organisation's receiver, another branch, a person's token and a half event move nothing", !!theirs.body.ignored && !!branch.body.ignored && person.status === 403 && bad.status === 400 && px.unread(k.store).size === 0, [theirs.body, branch.body, person.status, bad.status]);
  // a push nobody reported: the reader asks the host once the last look is old enough
  addCodeFact(k.store, k.store.source(s.id), { text: "the fee is two", path: "src/a.ts", symbol: "fee" });
  const silent = push({ "src/a.ts": "export function fee() { return 3; }\n" });
  const early = await after(5);
  const late = await after(15);
  const again = await after(5);
  say("P7 a push nobody reported is found by asking, not before it is time, and read like any other", early === 0 && late === 1 && again === 0 && k.store.source(s.id).commit_sha === silent && k.find("text", "return 3").code.length === 1 && k.find("facts", "fee two").facts[0].state === "stale", [early, late, again]);
  await send(intake, push({ "README.md": "e\n" }));
  const shown = k.facts(undefined, { states: ["current"] }).total;
  const m = k.map().sources[0];
  say("P10 while a push waits nothing of its repository is counted, listed or filtered as current", shown === 0 && m.items.current === 0 && m.items.stale > 0 && k.facts(undefined, { states: ["stale"] }).total === m.items.stale, [shown, m.items]);
  await k.readPushes();
  // a checkout a person works in: read again when it was pulled, left alone while it has edits
  const mine = join(scratch, "mine", "api");
  mkdirSync(join(scratch, "mine"), { recursive: true });
  execFileSync("git", ["clone", "-q", host, mine]);
  k.remove(k.store.source(s.id));
  const own = k.connect(mine);
  await k.sync(own);
  const next = push({ "src/a.ts": "export function fee() { return 4; }\n" });
  git(mine, "pull", "-q");
  writeFileSync(join(mine, "README.md"), "my edit\n");
  const edited = await after(20);
  git(mine, "checkout", "--", "README.md");
  const clean = await after(20);
  say("P8 a person's checkout is read again once it was pulled and has no edits", edited === 0 && clean === 1 && k.store.source(own.id).commit_sha === next, [edited, clean]);
  // a checkout that is too slow to answer says nothing of the next one: the look goes on. Planted defect, not yet planted: knowledge.ts look() asked("") -> P11.
  const slow = join(scratch, "slow", "red", "other"), slowBin = join(scratch, "slow-bin");
  mkdirSync(join(scratch, "slow", "red"), { recursive: true });
  mkdirSync(slowBin, { recursive: true });
  execFileSync("git", ["clone", "-q", host, slow]);
  const lag = k.connect(slow);
  await k.sync(lag);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(slowBin, "git"), `#!/bin/sh\ncase "$*" in *${k.store.source(lag.id).location}*rev-parse*) echo "operation timed out" >&2; exit 1 ;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
  const looker = new Knowledge(k.store, index, { env: { ...process.env, PATH: `${slowBin}:${process.env.PATH}` } });
  k.store.db.query("update knowledge_sources set synced_at = '2020-01-01T00:00:00Z' where id = ?").run(lag.id);
  k.store.db.query("update knowledge_sources set synced_at = '2020-01-02T00:00:00Z' where id = ?").run(own.id);
  await looker.readPushes();
  say("P11 one checkout that does not answer in time does not keep the others from being looked at", String(k.store.source(lag.id).note).includes("could not ask whether") && k.store.source(own.id).synced_at > "2020-01-02T00:00:00Z", [k.store.source(lag.id), k.store.source(own.id)]);
  k.remove(k.store.source(lag.id));
  // a host that does not answer is asked once, and said beside the repository; what is known stays as it was read
  const kept = k.connect(`file://${host}`);
  await k.sync(kept);
  git(k.store.source(kept.id).location, "config", "remote.origin.url", "https://127.0.0.1:1/red/api.git");
  await after(20);
  const note = k.store.source(kept.id).note;
  k.store.noteLook(kept.id, "asked before");
  k.store.db.query("update knowledge_sources set synced_at = '2020-01-01T00:00:00Z' where id = ?").run(kept.id);
  await after(0);
  say("P9 a host that does not answer is named beside its repository and not asked again at once", String(note).includes("could not ask whether") && k.store.source(kept.id).note === "asked before" && px.unread(k.store).size === 0, note);
  a.close();
}

// ---- two organisations under one company (#1028) ----
// Yesterday, so the events stay inside the figures' default period of the last 30 days.
const YESTERDAY = Date.now() - 86_400_000;
const ev = (run: string, seq: number, type: string, data: Record<string, unknown>, stage: string | null = null) => ({ v: 1, seq, ts: new Date(YESTERDAY + seq * 1000).toISOString(), run, type, stage, data });
/** One finished run of a repository, sent as a runner sends it. */
async function shipRun(a: App, run: string, repo: string, o: { verdict?: string; usd?: number; events?: unknown[]; open?: boolean; issue?: number } = {}): Promise<Answer> {
  const events = [ev(run, 0, "run.started", { origin_repo: repo, provider: "claude", model: "sonnet", change_id: `c-${run}`, issue_ref: `${repo}#${o.issue ?? 1}` }), ...(o.events ?? []) as any[]];
  if (o.usd !== undefined) events.push(ev(run, events.length, "cost", { usd: o.usd, session_id: `${run}-s`, tokens: { input: 1, output: 1 } }));
  if (!o.open) events.push(ev(run, events.length, "run.completed", { verdict: o.verdict ?? "NOT_PROVEN", not_proven: [] }));
  return call(a, "POST", "/v1/ingest", "owner-token", { source: `src-${repo.replace("/", "-")}`, run_id: run, events });
}
{
  const { KnowledgeStore } = await import(`${ts}/knowledge/store.ts`);
  const { setProvider } = await import(`${cp}/db/people.ts`);
  const { a, tokens } = hub({ loopbackOnly: false, queue: true });
  tn.addProjectRepos(a.db, { orgId: "red", repos: ["red/web"] });
  const cli = (...args: string[]): { code: number; out: string } => {
    let out = "";
    const code = tn.runTenancyCommand(a.db, args, { out: (s: string) => { out += s; }, err: (s: string) => { out += s; } });
    return { code, out };
  };
  const shipped = [await shipRun(a, "e10-red1", "red/api"), await shipRun(a, "e10-red2", "red/web"), await shipRun(a, "e10-blue1", "blue/api")];
  const setUp = [cli("company", "create", "paint"), cli("company", "org", "paint", "--add", "red,blue"), cli("company", "member", "paint", "ann", "--role", "admin")];
  say("C1 a company is made of organisations, and its people are members of one of them", shipped.every((r) => r.status === 200) && setUp.every((r) => r.code === 0) && cli("company", "org", "paint", "--add", "main").code === 1 && cli("company", "member", "paint", "stranger", "--role", "viewer").code === 1, [shipped, setUp]);
  const runs = async (token: string, q = "") => { const r = await call(a, "GET", `/v1/runs${q}`, token); return r.status === 200 ? r.body.runs.map((x: any) => x.run_id).sort().join() : r.body.code; };
  const got = [await runs(tokens.ann!), await runs(tokens.ann!, "?org=blue"), await runs(tokens.bob!, "?org=blue"), await runs(tokens.cat!, "?org=red")];
  const one = [(await call(a, "GET", "/v1/runs/src-blue-api/e10-blue1", tokens.ann!)).status, (await call(a, "GET", "/v1/runs/src-blue-api/e10-blue1", tokens.bob!)).status];
  say("C2 a person of the company reads the runs of each organisation in it; everybody else only their own", JSON.stringify(got) === JSON.stringify(["e10-red1,e10-red2", "e10-blue1", "org_not_found", "org_not_found"]) && one.join() === "200,404", [got, one]);
  const answer = await call(a, "POST", "/v1/runs/src-blue-api/e10-blue1/answer", tokens.ann!, { answer: "x" });
  const people = await call(a, "GET", "/v1/org/members", tokens.ann!);
  say("C3 the company writes nothing in another organisation and reads none of its people", answer.status === 404 && !JSON.stringify(people.body).includes("cat"), [answer.status, people.body]);
  for (const org of ["red", "blue"]) {
    setProvider(a.db, org, { kind: "oidc", issuer: "https://idp.example", client_id: "x", base_url: "https://hub.example", default_role: "member" });
    const store = new KnowledgeStore(a.db.$client, join(HOME, "company-index"), org);
    for (const repo of org === "red" ? ["red/api", "red/web"] : ["blue/api"]) {
      const s = store.addSource({ kind: "code_host", name: `github:${repo}`, location: `github:${repo}` });
      store.replace(s.id, { readers: ["*"], items: [{ id: "issue-1", kind: "issue", title: `ledger of ${repo}`, body: "x", at: "2026-01-01T00:00:00Z" }] });
    }
  }
  const known = async (token: string) => (await call(a, "GET", "/v1/knowledge/find?what=facts&q=ledger", token)).body.facts.map((f: any) => f.title).sort().join();
  const facts = [await known(tokens.ann!), await known(tokens.cat!)];
  say("C4 no fact crosses from one organisation to the other, also for the company's admin", facts[0] === "ledger of red/api,ledger of red/web" && facts[1] === "ledger of blue/api", facts);
  tn.createTeam(a.db, { orgId: "red", id: "front" });
  tn.addTeamRepos(a.db, { orgId: "red", teamId: "front", repos: ["red/web"] });
  const held = await call(a, "PUT", "/v1/org/members/bob/scope", tokens.ann!, { teams: ["front"], repos: [] });
  const work = await call(a, "GET", "/v1/work?bucket=all", tokens.bob!);
  const figures = [(await call(a, "GET", "/v1/stats", tokens.bob!)).body.runs_total, (await call(a, "GET", "/v1/cost/repos", tokens.bob!)).body.rows.map((r: any) => r.repo).join()];
  say("C5b the figures of a member held to a team are of its repositories only", figures.join() === "1,red/web", figures);
  const change = [(await call(a, "GET", "/v1/changes/c-e10-red1", tokens.bob!)).status, (await call(a, "GET", "/v1/changes", tokens.bob!)).body.total];
  say("C5 a member held to a team sees its repositories only: in the lists, in one run and in one change", held.status === 200 && held.body.held_to.repos.join() === "red/web" && (await runs(tokens.bob!)) === "e10-red2" && (await call(a, "GET", "/v1/runs/src-red-api/e10-red1", tokens.bob!)).status === 404 && work.body.runs === 1 && !JSON.stringify(work.body).includes("red/api") && change[0] === 404 && change[1] === 1, [held.body, await runs(tokens.bob!), work.body, change]);
  tn.setMembership(a.db, { orgId: "red", userId: "bob", role: "operator" });
  tokens.bob = tn.createToken(a.db, { orgId: "red", name: "bob-operator", userId: "bob" }).token;
  const start = async (repo: string) => (await call(a, "POST", "/v1/queue/items", tn.createToken(a.db, { orgId: "red", name: `i-${repo.replace("/", "-")}`, role: "intake" }).token, { kind: "start", ref: `${repo}#5`, repo })).body.item.id as string;
  const [api, web] = [await start("red/api"), await start("red/web")];
  const queue = await call(a, "GET", "/v1/queue/items", tokens.bob!);
  const cancel = [(await call(a, "POST", `/v1/queue/items/${api}/cancel`, tokens.bob!, {})).status, (await call(a, "POST", `/v1/queue/items/${web}/cancel`, tokens.bob!, {})).status];
  const begin = [(await call(a, "POST", "/v1/start", tokens.bob!, { target: "red/api#9" })).body.code, (await call(a, "POST", "/v1/start", tokens.bob!, { target: "red/web#9" })).status];
  const wide = [(await call(a, "GET", "/v1/runners", tokens.bob!)).body.code, (await call(a, "GET", "/v1/org/members", tokens.bob!)).body.code];
  say("C6 they start and stop work for those repositories only, and no route that spans the organisation answers them", queue.body.total === 1 && cancel.join() === "404,200" && begin[0] === "repo_not_in_org" && begin[1] === 200 && wide.every((x) => x === "whole_organisation"), [queue.body, cancel, begin, wide]);
  say("C7 what is known follows the same scope", (await known(tokens.bob!)) === "ledger of red/web", await known(tokens.bob!));
  // What the organisation ran stays its history: a whole view still reads it, a view held to a team no longer does.
  cli("org", "repos", "red", "--remove", "red/web");
  const gone = await runs(tokens.bob!);
  const whole = cli("scope", "red", "bob", "--whole");
  say("C8 a repository that leaves the team's organisation leaves their view, and only an admin gives the whole back", gone === "" && whole.code === 0 && (await runs(tokens.bob!)) === "e10-red1,e10-red2", [gone, whole, await runs(tokens.bob!)]);
  tn.createTeam(a.db, { orgId: "blue", id: "backend" });
  tn.createTeam(a.db, { orgId: "blue", id: "platform" });
  for (const teamId of ["backend", "platform"]) tn.addTeamRepos(a.db, { orgId: "blue", teamId, repos: ["blue/api"] });
  const ready = a.db.$client.query("insert into org_ready (org_id, owner, repo, state, scan_id, at) values (?, ?, ?, 'ready', 'fixture', '2026-01-01T00:00:00Z')");
  ready.run("red", "red", "red/api");
  ready.run("blue", "blue", "blue/api");
  a.db.$client.query("insert into org_scans (id, org_id, owner, repo, state, started_at) values (?, 'blue', 'blue', '', 'running', '2026-02-01T00:00:00Z')").run("ready_" + "a".repeat(24));
  const mine = await call(a, "GET", "/v1/company", tokens.ann!);
  const readiness = mine.body.readiness;
  say("C9b readiness counts overlapping repositories once and keeps incomplete teams visible",
    readiness?.repos === 2 && readiness.ready === 1 && readiness.not_read === 1 && readiness.incomplete_teams === 3, readiness);
  const not = await call(a, "GET", "/v1/company", tokens.cat!);
  const viewer = [(await call(a, "PUT", "/v1/company/members/cat", tokens.ann!, { role: "viewer" })).status, (await call(a, "PUT", "/v1/company/members/bob", tokens.cat!, { role: "admin" })).body.code, (await call(a, "GET", "/v1/company", tokens.cat!)).body.company.members];
  say("C9 a company admin says who reads it; a viewer does not, and does not see who does", mine.body.role === "admin" && mine.body.company.organisations.length === 2 && not.status === 404 && viewer[0] === 200 && viewer[1] === "company_admin_only" && viewer[2] === undefined, [mine.body, not.status, viewer]);
  const small = tn.createToken(a.db, { orgId: "red", name: "ann-small", userId: "ann", scopes: ["org:read"] }).token;
  const narrow = [(await call(a, "PUT", "/v1/company/members/bob", small, { role: "admin" })).body.code, (await call(a, "GET", "/v1/montrics", small)).body.code, (await call(a, "GET", "/v1/montrics/rows?measure=spent", small)).body.code];
  say("C10 a token limited to less than its person's role changes nobody's company role and reads no figures", narrow.every((x) => x === "scope_missing"), narrow);
  cli("member", "remove", "blue", "cat");
  cli("member", "add", "blue", "cat", "--role", "viewer");
  const back = await call(a, "GET", "/v1/company", tn.createToken(a.db, { orgId: "blue", name: "cat-again", userId: "cat" }).token);
  const still = await call(a, "GET", "/v1/company", tokens.ann!);
  say("C11 a person who left every organisation of the company and comes back has no company role; nobody else loses theirs", back.status === 404 && still.body.role === "admin" && !JSON.stringify(still.body.company.members).includes("cat"), [back.body, still.body]);
  a.close();
}

// ---- the company's figures (#1029) ----
{
  const { a, tokens } = hub();
  for (const args of [["company", "create", "paint"], ["company", "org", "paint", "--add", "red,blue"], ["company", "member", "paint", "ann", "--role", "viewer"]]) tn.runTenancyCommand(a.db, args, { out: () => {}, err: () => {} });
  await shipRun(a, "e10-f1", "red/api", { usd: 2, issue: 1 });
  await shipRun(a, "e10-f2", "red/api", { usd: 3, issue: 2, verdict: "FAILED" });
  await shipRun(a, "e10-f3", "blue/api", { usd: 5, issue: 3, verdict: "FAILED" });
  await shipRun(a, "e10-f4", "blue/api", { issue: 4, open: true });
  const card = (n: number, label: string, o: { state?: string; reverted?: unknown; edit?: string; category?: string; usd?: number | null; merged?: string } = {}) => ({
    run_id: `e10-c${n}`, pr_url: `https://github.com/x/y/pull/${n}`, label, category: o.category ?? "docs", stayed: o.state === "closed" || o.reverted ? false : o.merged ? null : true, usd: o.usd === undefined ? 1 : o.usd, asks: n % 2, answer_minutes: [],
    outcome: { v: 1, run_id: `e10-c${n}`, pr_url: `https://github.com/x/y/pull/${n}`, read_at: "2026-12-01T00:00:00Z", verdict: label, state: o.state ?? "merged", merged_at: o.state === "closed" ? null : o.merged ?? "2026-10-01T00:00:00Z", delivered_head: null, final_head: null, edit: { kind: o.edit ?? "as-delivered", commits: 0, base_merges: 0, files: 0, added: 0, deleted: 0, names: [] }, reverted: o.reverted ?? false, checks: null },
  });
  const people = [{ sha: "a", at: "2026-10-02T00:00:00Z", category: "docs", reverted: true }, { sha: "b", at: "2026-10-03T00:00:00Z", category: "code", reverted: false }];
  const redRows = [card(1, "VERIFIED"), card(2, "VERIFIED", { reverted: { sha: "f" }, category: "code" }), card(3, "NOT_PROVEN"), card(4, "TESTED", { state: "closed", usd: null })];
  const blueRows = [card(5, "VERIFIED", { edit: "edited" }), card(6, "NOT_PROVEN", { merged: "2026-11-30T00:00:00Z" })];
  const parts = (repo: string, rows: unknown[]) => ({ repo, rows, people, unread: 1, open: 2, merge_without_review: [] });
  const sent = [await call(a, "PUT", "/v1/scorecards", tokens.ann!, parts("red/api", redRows)), await call(a, "PUT", "/v1/scorecards", tokens.cat!, parts("blue/api", blueRows))];
  const strange = [await call(a, "PUT", "/v1/scorecards", tokens.cat!, parts("red/api", [])), await call(a, "PUT", "/v1/scorecards", tokens.cat!, parts("blue/api", [{ run_id: 1 }]))];
  const figure = (page: Answer, id: string) => page.body.six?.find((x: any) => x.id === id);
  const f = await call(a, "GET", "/v1/montrics", tokens.ann!);
  say("F1 a company reader's page counts the work of both organisations, and the split names each", sent.every((r) => r.status === 200) && f.body.activity?.sessions.n === 4 && f.body.filters.orgs.join() === "blue,red" && (await call(a, "GET", "/v1/montrics/split?by=org", tokens.ann!)).body.rows.map((r: any) => r.key).sort().join() === "blue,red", [sent.map((r) => r.status), f.body.activity, f.body.filters]);
  // every figure in the answer, asked for its rows
  const found: { n: number; rows: string }[] = [];
  const walk = (x: any): void => { if (x && typeof x === "object") { if (typeof x.rows === "string" && typeof x.n === "number") found.push(x); for (const v of Object.values(x)) walk(v); } };
  walk(f.body);
  const wrong: unknown[] = [];
  for (const x of found) { const r = await call(a, "GET", x.rows, tokens.ann!); if (r.status !== 200 || r.body.total !== x.n) wrong.push([x, r.status, r.body.total]); }
  say("F2 every figure links to rows, and they are as many as it says", found.length > 10 && wrong.length === 0, [found.length, wrong.slice(0, 5)]);
  const outside = [await call(a, "GET", "/v1/montrics?org=blue", tokens.bob!), await call(a, "GET", "/v1/montrics/rows?measure=spent&org=red", tokens.cat!), await call(a, "GET", "/v1/work?company=paint", tokens.cat!)];
  const own = await call(a, "GET", "/v1/montrics", tokens.bob!);
  say("F3 nobody sends or reads figures of an organisation that is not theirs, and a card that is not one is refused", strange[0]!.status === 403 && strange[1]!.status === 400 && outside.every((r) => r.status === 404) && own.status === 200 && !JSON.stringify(own.body).includes("blue"), [strange.map((r) => r.body), outside.map((r) => r.status), own.status]);
  say("F4 the cost is what the work cost, and work with no price is said", figure(f, "spent")?.value === 10 && figure(f, "spent").note.includes("1 without a full price") && f.body.activity.running.n === 1, [figure(f, "spent"), f.body.activity?.running]);
  a.close();
}

// ---- two people, one run (#1030) ----
const conflict = [ev("x", 0, "stage.failed", { reason: "SPEC_CONFLICT: the issue asks for tabs, the style guide says spaces" }, "plan")];
const blocked = (a: App, run: string, repo: string): Promise<Answer> => shipRun(a, run, repo, { verdict: "SPEC_CONFLICT", events: conflict.map((e) => ({ ...e, run, seq: 1 })) });
{
  const { localRepos } = await import(`${cp}/db/schema.ts`);
  const answers = join(scratch, "two-answers");
  const went: { argv: string[]; cwd: string; exit: (code: number) => void }[] = [];
  const { a, tokens } = hub({ answerDir: answers, loopbackOnly: true, startBin: "loki", spawnImpl: async (argv: string[], cwd: string, exit: (code: number) => void) => { went.push({ argv, cwd, exit }); return { pid: 4_000_000 + went.length }; } });
  const checkout = join(scratch, "red-checkout");
  mkdirSync(join(checkout, ".loki", "runs", "e10-ask"), { recursive: true });
  process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
  a.db.insert(localRepos).values({ sourceId: "src-red-api", realpath: checkout, name: "api", discoveredAt: "2026-12-01T00:00:00Z" }).run();
  await blocked(a, "e10-ask", "red/api");
  const at = "/v1/runs/src-red-api/e10-ask";
  const file = join(answers, "src-red-api", "e10-ask.answer.txt");
  const say1 = await call(a, "POST", `${at}/answer`, tokens.ann!, { answer: "Use tabs" });
  const had = existsSync(file);
  const say2 = await call(a, "POST", `${at}/answer`, tokens.bob!, { answer: "Use spaces" });
  const seen = [await call(a, "GET", `${at}/answers`, tokens.ann!), await call(a, "GET", `${at}/answers`, tokens.bob!)];
  say("A1 two answers to one ask: the second stops the first, and both people see both with who said it", say1.status === 200 && had && say2.status === 409 && say2.body.code === "answers_conflict" && !existsSync(file) && seen.every((r) => r.body.conflict === true && r.body.answers.map((x: any) => `${x.by}=${x.answer}`).join() === "user:ann@red=Use tabs,user:bob@red=Use spaces") && seen[0]!.body.answers.map((x: any) => x.yours).join() === "true,false", [say1, had, say2, seen.map((r) => r.body)]);
  const outsider = [await call(a, "GET", `${at}/answers`, tokens.cat!), await call(a, "POST", `${at}/answer`, tokens.cat!, { choose: say2.body.answers?.[0]?.id })];
  say("A2 another organisation sees and chooses nothing", outsider.every((r) => r.status === 404), outsider);
  const early = await call(a, "POST", `${at}/resume`, "owner-token", {});
  const id = say2.body.answers.find((x: any) => x.by === "user:bob@red").id;
  const chose = await call(a, "POST", `${at}/answer`, tokens.ann!, { choose: id });
  const after = (await call(a, "GET", `${at}/answers`, tokens.bob!)).body;
  say("A3 the run waits while they differ, and gets the one that is chosen, with who chose it", early.body.code === "answers_conflict" && chose.status === 200 && readFileSync(file, "utf8").trim() === "Use spaces" && after.conflict === false && after.answers.map((x: any) => `${x.answer}:${x.state}:${x.decided_by}`).join() === "Use tabs:set_aside:user:ann@red,Use spaces:chosen:user:ann@red", [early, chose, after]);
  await blocked(a, "e10-same", "red/api");
  const same = [await call(a, "POST", "/v1/runs/src-red-api/e10-same/answer", tokens.ann!, { answer: "Use tabs" }), await call(a, "POST", "/v1/runs/src-red-api/e10-same/answer", tokens.bob!, { answer: "Use tabs" }), await call(a, "POST", "/v1/runs/src-red-api/e10-same/answer", tokens.ann!, { decide: true })];
  const mind = await call(a, "POST", "/v1/runs/src-red-api/e10-same/answer", tokens.bob!, { decide: true });
  say("A4 the same words from two people are one answer, and a person may change their own", same.map((r) => r.status).join() === "200,200,409" && mind.status === 200, [same, mind]);
  // Plant: app.ts without continueHere (nothing goes on); control.ts continueHere without stoppedFor (a stopped Hub goes on).
  const { continueHere } = await import(`${cp}/server/routes/control.ts`), { stopNow } = await import(`${cp}/server/stopper.ts`), chat = { by: "UADA", from: "chat" };
  const typed = went.length;
  await blocked(a, "e10-chat", "red/api");
  const told = await call(a, "POST", "/v1/runs/src-red-api/e10-chat/answer", "owner-token", { answer: "Use tabs", ...chat }), twice = await continueHere(a.db.$client, "src-red-api", "e10-chat", null);
  say("A5 an answer from team chat makes a run on this machine go on, once", typed === 0 && told.body.resumed === true && went.length === 1 && went[0]!.argv.join(" ") === "loki answer e10-chat" && went[0]!.cwd.endsWith("red-checkout") && twice?.ok === false && twice.code === "start_busy", [typed, told, twice, went]);
  went[0]?.exit(0);
  await blocked(a, "e10-held", "red/api");
  await stopNow(a.db.$client, { kind: "all", target: "*", org: null, reason: null, by: "suite", driver: null });
  const held = await call(a, "POST", "/v1/runs/src-red-api/e10-held/answer", "owner-token", { answer: "Use tabs", ...chat }), gone = await continueHere(a.db.$client, "src-elsewhere", "e10-none", null);
  say("A6 a stopped Hub keeps the answer and does not go on, and a run of another machine is left alone", held.body.resumed === false && /stopped/.test(held.body.resume_error ?? "") && went.length === 1 && gone === null, [held, gone]);
  delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES;
  a.close();
}
// ---- Start it again while something holds it ----
// Plants: control.ts launch without the halted line; everythingStopped asking the organisation only; retry without the spec file check, or with it below the queue branch.
{
  const { localRepos } = await import(`${cp}/db/schema.ts`), { stopNow } = await import(`${cp}/server/stopper.ts`);
  const went: { argv: string[]; exit: (code: number) => void }[] = [];
  const { a } = hub({ loopbackOnly: true, startBin: "loki", spawnImpl: async (argv: string[], _cwd: string, exit: (code: number) => void) => { went.push({ argv, exit }); return { pid: 4_100_000 + went.length }; } });
  const checkout = join(scratch, "again-checkout");
  mkdirSync(checkout, { recursive: true });
  execFileSync("git", ["init", "-q", checkout]);
  process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
  a.db.insert(localRepos).values({ sourceId: "src-red-api", realpath: checkout, name: "api", discoveredAt: "2026-12-01T00:00:00Z" }).run();
  const again = (run: string): Promise<Answer> => call(a, "POST", `/v1/runs/src-red-api/${run}/retry`, "owner-token", {});
  const halt = (halted: boolean) => a.db.$client.query("insert into actions (ts, actor, kind, target, result, detail) values (?, 'owner', 'hub.queue_settings', '*', 'ok', ?)").run(new Date().toISOString(), JSON.stringify({ halted, reason: null, max_open: null }));
  await blocked(a, "e10-again", "red/api");
  halt(true);
  const halted = await again("e10-again");
  say("H1 a halted queue holds a start again on this machine", halted.status === 409 && halted.body.code === "stopped" && went.length === 0, halted);
  halt(false);
  await stopNow(a.db.$client, { kind: "run", target: "e10-again", org: null, reason: null, by: "suite", driver: null });
  const one = await again("e10-again");
  say("H2 a stop of one run holds its start again", one.status === 409 && one.body.code === "stopped" && went.length === 0, one);
  const long = `The task is the spec file below (200000 bytes).\nSpec file: ${join(scratch, "gone-spec.md")}\nThe first part`;
  await call(a, "POST", "/v1/ingest", "owner-token", { source: "src-red-api", run_id: "e10-long", events: [ev("e10-long", 0, "run.started", { origin_repo: "red/api", provider: "claude" }), ev("e10-long", 1, "stage.completed", { task: long }, "intake"), ev("e10-long", 2, "run.completed", { verdict: "FAILED", not_proven: [] })] });
  const gone = await again("e10-long");
  say("H3 a long task whose file is gone is not started from its first part", gone.status === 400 && /file holding its task text is gone/.test(gone.body.error ?? "") && went.length === 0, gone);
  const q = hub({ loopbackOnly: false, queue: true }).a;
  await call(q, "POST", "/v1/ingest", "owner-token", { source: "src-red-api", run_id: "e10-long", events: [ev("e10-long", 0, "run.started", { origin_repo: "red/api", provider: "claude" }), ev("e10-long", 1, "stage.completed", { task: long }, "intake"), ev("e10-long", 2, "run.completed", { verdict: "FAILED", not_proven: [] })] });
  const held = await call(q, "POST", "/v1/runs/src-red-api/e10-long/retry", "owner-token", {});
  const items = (q.db.$client.query("select count(*) n from queue_items").get() as { n: number }).n;
  say("H3b a Hub with a queue does not queue a long task whose file is gone", held.status === 400 && /file holding its task text is gone/.test(held.body.error ?? "") && items === 0, [held, items]);
  q.close();
  delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES;
  a.close();
}
// ---- the owner's phone, on a Hub on one computer ----
// Plants, not yet planted: app.ts answer route without `far` -> H1; without the service test -> H1b; control.ts actsFromAway without the owner test -> H3; ACT_HERE without stoppedFor -> H6; queue.ts mountStartsHere without refused() -> H5.
{
  const { localRepos } = await import(`${cp}/db/schema.ts`);
  const { phoneLink } = await import(`${cp}/server/auth.ts`);
  const { stopNow } = await import(`${cp}/server/stopper.ts`);
  const answers = join(scratch, "phone-answers"), checkout = join(scratch, "phone-checkout");
  const went: { argv: string[]; exit: (code: number) => void }[] = [];
  const { a, tokens } = hub({ answerDir: answers, loopbackOnly: true, startBin: "loki", spawnImpl: async (argv: string[], _cwd: string, exit: (code: number) => void) => { went.push({ argv, exit }); return { pid: 4_000_000 + went.length }; } });
  const away = (queue: boolean): App => createApp({ dbPath: ":memory:", token: "owner-token", tenancy: true, owner: "me", answerDir: answers, loopbackOnly: false, queue, far: { names: ["hub.example.com"], public_url: null, secure: true, shared: { db: a.db, sqlite: a.db.$client } } });
  const from = async (app: App, method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> => {
    const all = { host: "hub.example.com:47822", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers };
    const r: Response = await app.app.fetch(new Request(`https://hub.example.com:47822${path}`, { method, headers: all, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { requestIP: () => ({ address: "10.1.2.3" }) });
    const text = await r.text();
    try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
  };
  mkdirSync(checkout, { recursive: true });
  git(checkout, "init", "-q");
  git(checkout, "remote", "add", "origin", "https://github.com/red/api.git");
  process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
  a.db.insert(localRepos).values({ sourceId: "src-red-api", realpath: checkout, name: "api", discoveredAt: "2026-12-01T00:00:00Z" }).run();
  const far = away(false), page = await from(far, "GET", new URL(phoneLink("https://hub.example.com:47822", "owner-token")).pathname, null);
  const phone = /lkb_[0-9a-f]{12}\.[A-Za-z0-9_-]{43}/.exec(String(page.body))?.[0] ?? "";
  const service = tn.createToken(a.db, { orgId: "red", name: "svc", role: "admin" }).token;
  const at = "/v1/runs/src-red-api";
  await blocked(a, "e10-p1", "red/api");
  const told = await from(far, "POST", `${at}/e10-p1/answer`, phone, { answer: "Use tabs" });
  const more = await from(far, "POST", `${at}/e10-p1/answer`, phone, { answer: "Use tabs" });
  say("H1 an answer from the owner's phone lets the run go on, once", phone !== "" && told.body.resumed === true && went.length === 1 && went[0]!.argv.join(" ") === "loki answer e10-p1", [page.status, told, more, went]);
  went[0]?.exit(0);
  await blocked(a, "e10-p3", "red/api");
  const kept = await from(far, "POST", `${at}/e10-p3/answer`, service, { answer: "Use tabs" });
  say("H1b an answer from a service is kept and lets nothing go on", kept.body.resumed === undefined && went.length === 1, [kept, went]);
  await shipRun(a, "e10-p2", "red/api", { verdict: "FAILED", issue: 7 });
  const again = await from(far, "POST", `${at}/e10-p2/retry`, phone, {}), twice = await from(far, "POST", `${at}/e10-p2/retry`, phone, {});
  say("H2 Start it again from the phone starts one run, and a second press while it starts is refused", again.status === 200 && twice.status === 409 && went.length === 2, [again, twice, went]);
  went[1]?.exit(0);
  const others = [await from(far, "POST", `${at}/e10-p2/retry`, service, {}), await from(far, "POST", `${at}/e10-p2/retry`, tokens.ann!, {}), await from(far, "POST", `${at}/e10-p2/stop`, service, {}), await from(far, "POST", `${at}/e10-p2/retry`, phone, {}, { origin: "https://elsewhere.example" })];
  say("H3 a service, another person's token and a page of another site press nothing", others.every((r) => r.status === 403) && went.length === 2, others);
  const items = (): number => (a.db.$client.query("select count(*) n from queue_items").get() as { n: number }).n;
  // with the queue off a start from away is for the Hub's own organisation (routes/start.ts why), so this one is in a repository no other organisation holds
  const own = `${checkout}-own`;
  mkdirSync(own, { recursive: true });
  git(own, "init", "-q");
  git(own, "remote", "add", "origin", "https://github.com/me/site.git");
  a.db.insert(localRepos).values({ sourceId: "src-me-site", realpath: own, name: "site", discoveredAt: "2026-12-01T00:00:00Z" }).run();
  const other = await from(far, "POST", "/v1/start", phone, { target: "tidy the readme", repo: "red/api" });
  say("H4b with the queue off a start from the phone in another organisation's repository is refused and starts nothing", other.status === 409 && other.body.code === "not_here" && went.length === 2, other);
  const begun = await from(far, "POST", "/v1/start", phone, { target: "tidy the readme", repo: "me/site" });
  say("H4 a start from the phone runs on the computer of the Hub, as one piece of work", begun.status === 200 && begun.body.here === true && begun.body.queued === false && went.length === 3 && items() === 1, [begun, items()]);
  went[2]?.exit(0);
  const no = [await from(far, "POST", "/v1/start", service, { target: "tidy the docs", repo: "me/site" }), await from(far, "POST", "/v1/start", phone, { target: "tidy the docs", repo: "me/site", program: true })];
  say("H5 a service starts nothing here, and a long goal says where it starts", no[0]!.status === 403 && no[1]!.body.error === "A long goal or a new app starts at the computer that runs this Hub." && went.length === 3 && items() === 1, no);
  const queued = await from(away(true), "POST", `${at}/e10-p1/resume`, phone, {});
  say("H7 with the work queue on this road is not there", queued.status === 404 && went.length === 3, queued);
  await stopNow(a.db.$client, { kind: "all", target: "*", org: null, reason: null, by: "suite", driver: null });
  const held = [await from(far, "POST", `${at}/e10-p2/retry`, phone, {}), await from(far, "POST", "/v1/start", phone, { target: "tidy the docs", repo: "me/site" })];
  say("H6 while everything is stopped the phone starts nothing", held[0]!.body.code === "stopped" && held[1]!.status === 409 && went.length === 3 && items() === 1, held);
  delete process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES;
  a.close();
}
{
  const { deliverNote, isNote } = await import(`${ts}/util/steer_inbox.ts`);
  const { a, tokens } = hub({ loopbackOnly: false, queue: true });
  const worker = tn.createToken(a.db, { orgId: "red", name: "worker", role: "worker" }).token;
  const at = "/v1/runs/src-red-api/e10-far";
  await blocked(a, "e10-far", "red/api");
  const open = async () => (await call(a, "GET", "/v1/queue/items?kind=answer&state=queued,leased", "owner-token")).body.items.map((x: any) => `${x.request.answer}:${x.state}`).join();
  const first = await call(a, "POST", `${at}/answer`, tokens.ann!, { answer: "Use tabs" });
  const q1 = await open();
  const second = await call(a, "POST", `${at}/answer`, tokens.bob!, { answer: "Use spaces" });
  const q2 = await open();
  const pick = await call(a, "POST", `${at}/answer`, tokens.bob!, { choose: second.body.answers.find((x: any) => x.answer === "Use tabs").id });
  const q3 = await open();
  const lease = async (): Promise<any> => (await call(a, "POST", "/v1/queue/lease", worker, { owner: "w1", kinds: ["start", "answer"] })).body;
  const got = await lease();
  const late = await call(a, "POST", `${at}/answer`, tokens.bob!, { answer: "No, spaces" });
  say("A5 for a run on a runner the answer leaves the queue while they differ, the chosen one goes there again, and after the runner has it none is taken", first.status === 200 && q1 === "Use tabs:queued" && second.status === 409 && q2 === "" && pick.status === 200 && q3 === "Use tabs:queued" && got.item?.request.answer === "Use tabs" && late.body.code === "answer_taken", [first, q1, second, q2, pick, q3, got, late]);
  // a run on a runner, and what two people tell it
  const queued = await call(a, "POST", "/v1/queue/items", "owner-token", { kind: "start", ref: "red/web2#4", repo: "red/web2" });
  tn.addProjectRepos(a.db, { orgId: "red", repos: ["red/web2"] });
  const held = await lease();
  await shipRun(a, "e10-live", "red/web2", { issue: 4, open: true });
  a.db.$client.query("update runs set change_id = ? where run_id = 'e10-live'").run(queued.body.item.change_id);
  a.db.$client.query("update events set data = json_set(data, '$.change_id', ?) where run_id = 'e10-live' and type = 'run.started'").run(queued.body.item.change_id);
  const live = "/v1/runs/src-red-web2/e10-live/steer";
  const told = [await call(a, "POST", live, tokens.ann!, { text: "Keep the public API" }), await call(a, "POST", live, tokens.bob!, { text: "Prefer small functions" }), await call(a, "POST", live, tokens.ann!, { text: "Keep the public API" }), await call(a, "POST", live, tokens.cat!, { text: "x" })];
  const beat = (body: Record<string, unknown> = {}) => call(a, "POST", `/v1/queue/items/${held.item.id}/heartbeat`, worker, { lease_token: held.lease_token, ...body });
  const other = await call(a, "POST", `/v1/queue/items/${got.item.id}/heartbeat`, worker, { lease_token: got.lease_token });
  const one = await beat();
  say("A6 two people direct one run on a runner; the same words again are one direction, and another organisation gives none", told.map((r) => r.status).join() === "202,202,200,404" && told[2]!.body.deduped === true, told);
  say("A7 its runner's next heartbeat carries both, in order, with who said it, and another item's carries none", one.body.notes?.map((n: any) => n.actor).join() === "user:ann@red,user:bob@red" && one.body.notes.every(isNote) && other.status === 200 && other.body.notes === undefined, [one, other]);
  // directions nobody took before their runs ended, older than these
  await shipRun(a, "e10-ended", "red/web2", { issue: 5 });
  const note = a.db.$client.query("insert into run_notes (id, org_id, source_id, run_id, actor, body, sha256, created_at) values (?, 'red', 'src-red-web2', 'e10-ended', 'user:ann@red', 'x', 'x', '2026-01-01T00:00:00.000Z')");
  for (let i = 0; i < 201; i++) note.run(`old-${i}`);
  const past = await beat();
  say("A10 directions left over from ended runs do not hold back those of a run that goes on", past.body.notes?.length === 2, past);
  // the runner's side: one after the other, never twice
  const loki = join(scratch, "runner", ".loki");
  const runDir = join(loki, "runs", "e10-live");
  mkdirSync(runDir, { recursive: true });
  const [n1, n2] = one.body.notes;
  const before = deliverNote(loki, n1);
  writeFileSync(join(runDir, "events.jsonl"), `${JSON.stringify(ev("e10-live", 0, "run.started", {}))}\n`);
  const { writeRunPid } = await import(`${ts}/util/run_pid.ts`);
  writeRunPid(runDir, "e10-live", process.ppid); // a process that lives as long as this one
  const placed = [deliverNote(loki, n1), deliverNote(loki, n1), deliverNote(loki, n2)];
  const inbox = readFileSync(join(loki, "HUMAN_INPUT.md"), "utf8");
  const { consumeSteer } = await import(`${ts}/util/steer.ts`);
  const revisions: any[] = [];
  consumeSteer(join(scratch, "runner"), {}, () => new Date(), revisions, undefined, { runId: "e10-live" });
  const again = [deliverNote(loki, n1), deliverNote(loki, n2)];
  say("A8 the runner gives the run one direction at a time, with its author's name, and none twice", before === "later" && placed.join() === "done,done,later" && inbox.includes("actor=user-ann@red") && inbox.includes("> Keep the public API") && revisions.length === 1 && revisions[0].actor === "user-ann@red" && again.join() === "done,done", [before, placed, inbox, revisions, again]);
  const two = await beat({ notes_done: [{ id: n1.id }, { id: n2.id, why: "the run has reached its verify stage" }] });
  await call(a, "POST", "/v1/ingest", "owner-token", { source: "src-red-web2", run_id: "e10-live", events: [ev("e10-live", 1, "intent.revised", { revisions }, "plan")] });
  const feed = (await call(a, "GET", live, tokens.bob!)).body;
  say("A9 what became of each direction is in the run's feed, for both", two.body.notes === undefined && feed.can_steer === true && feed.feed.map((f: any) => `${f.actor}:${f.status}`).join() === "user:ann@red:applied,user:bob@red:not_applied", [two, feed]);
  a.close();
}
// the Hub's minute pass: an unchanged checkout is asked about once. Each row names the edit of util/repo_record.ts repoId that turns it red.
{
  const { repoId } = await import(`${ts}/util/repo_record.ts`);
  const bin = join(scratch, "counting-git");
  const calls = join(bin, "calls");
  mkdirSync(bin, { recursive: true });
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho x >> "${calls}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const dir = join(scratch, "kept");
  const bare = join(scratch, "kept-local");
  for (const d of [dir, bare]) {
    mkdirSync(d, { recursive: true });
    git(d, "init", "-q");
  }
  git(dir, "remote", "add", "origin", "https://git.example/red/kept.git");
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  const read = (d: string): { key: string; n: number } => {
    writeFileSync(calls, "");
    const key = repoId(d).key;
    return { key, n: readFileSync(calls, "utf8").split("\n").filter(Boolean).length };
  };
  const [first, second] = [read(dir), read(dir)];
  say("G1 the second read of an unchanged checkout starts no git process", first.n > 0 && second.n === 0 && second.key === first.key, [first, second]); // red: no kept answer
  git(dir, "remote", "set-url", "origin", "https://git.example/red/moved.git");
  const moved = read(dir);
  say("G2 a changed origin is read again and gives the new key", moved.n > 0 && moved.key === "git.example/red/moved", moved); // red: the stamp compare removed
  const [l1, l2] = [read(bare), read(bare)];
  say("G3 a checkout with no remote is read each time", l1.n > 0 && l2.n === l1.n, [l1, l2]); // red: a local/ id is kept
  git(dir, "config", "include.path", "other.cfg");
  const [i1, i2] = [read(dir), read(dir)];
  say("G4 a config that includes another file is read each time", i1.n > 0 && i2.n === i1.n, [i1, i2]); // red: the include test removed
  process.env.PATH = path;
}
{
  const { a, tokens } = hub({ queue: true });
  const { setQueueSettings } = await import(`${cp}/server/routes/queue.ts`);
  try {
    tn.addProjectRepos(a.db, { orgId: "red", repos: ["red/web"] });
    for (const [org, team, repo] of [["red", "right", "red/api"], ["red", "unplaced", "red/web"], ["blue", "other", "blue/api"]]) {
      tn.createTeam(a.db, { orgId: org!, id: team! });
      tn.addTeamRepos(a.db, { orgId: org!, teamId: team!, repos: [repo!] });
    }
    const worker = tn.createToken(a.db, { orgId: "red", name: "region-readback", role: "worker" });
    const configured = setQueueSettings(a.db.$client, { org: "red", regions: [{ region: "east", workers: [worker.id], repos: ["red/api"] }] });
    const pools = await call(a, "GET", "/v1/teams/pools", tokens.ann!);
    const foreign = await call(a, "GET", "/v1/teams/pools", tokens.cat!);
    const own = pools.body.teams?.find((row: { team: string }) => row.team === "right")?.regional_capacity;
    const unplaced = pools.body.teams?.find((row: { team: string }) => row.team === "unplaced")?.regional_capacity;
    say("regional readiness distinguishes permitted workers, no recent polls, and unknown free slots",
      configured.status === 200 && pools.status === 200 && own?.length === 1 && own[0]?.authorized === 1 &&
      own[0]?.recently_polling === 0 && own[0]?.free_slots === null && unplaced?.length === 0, [own, unplaced]);
    say("regional readiness stays in the selected organisation",
      foreign.status === 200 && foreign.body.teams?.length === 1 && foreign.body.teams[0]?.team === "other" &&
      foreign.body.teams[0]?.regional_capacity?.length === 0, foreign.body.teams);
  } finally { a.close(); }
}
process.exit(0);
