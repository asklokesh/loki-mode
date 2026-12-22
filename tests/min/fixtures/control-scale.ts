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
// Usage: bun control-scale.ts <repo root> <scratch dir>   Prints PASS or FAIL lines.
//
// Planted defects, not yet planted (the suites are run after the release):
//   E1 company_endpoints.ts listed(): a port is ignored -> E2; E2 budget_cap.ts companyStart: a Hub that is away means no list -> E4; E3 credential_env.ts
//   claudeCallEnv without endpointRefusal -> E5; E4 company_endpoints.ts passes(): any count passes -> E6.
//   K1 routes/knowledge.ts asked(): the store of the owner's organisation for everybody -> K2, K3; K2 no getProvider check -> K1; K3 knowledge.ts
//   codeReaders: every checkout shared with org -> K2; K4 access.ts snapshotStale returns false -> K4; K5 knowledge.ts recorded() writes no row -> K5.
//   P1 knowledge.ts factRows without agedBy -> P2; P2 knowledge.ts brief() without the waiting filter -> P2; P3 code_index.ts index(): since ignored -> P3;
//   P4 pushes.ts settle() without commit_sha -> P5; P5 routes/knowledge.ts push: the owner's organisation for every caller -> P6.
//   C1 auth.ts runInOrg without who.company -> C2; C2 auth.ts runInOrg allows the company to write -> C3; C3 company.ts within() without repos -> C5; C4
//   auth.ts scopeRefusal without HELD_ROUTES -> C6; C5 access.ts outside() returns false -> C7; C6 company.ts heldTo keeps a repository that left -> C8.
//   F1 routes/company.ts workFigures: labels counted over runs and not work -> F2; F2 rows route ignores category -> F2; F3 PUT /v1/scorecards without the
//   organisation check -> F3; F4 scorecard.ts PICKS.stayed counts null -> F1.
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
  say("E1 with no list every endpoint is allowed, and nothing is handed to the run", free.rc === null && free.env[ce.COMPANY_ENV] === undefined, free);
  const put = await call(a, "PUT", "/v1/org/endpoints", tokens.ann!, { host: "llm.red.example:8443" });
  const denied = await call(a, "PUT", "/v1/org/endpoints", tokens.bob!, { host: "elsewhere.example" });
  const [listed, port, other] = [await start(tokens.bob!, "opencode", own), await start(tokens.bob!, "opencode", { ...own, OPENCODE_CONFIG_CONTENT: own.OPENCODE_CONFIG_CONTENT.replace("8443", "9443") }), await start("owner-token", "claude")];
  say("E2 an admin lists an endpoint; a run to it starts, and one to another host or port does not", put.status === 200 && denied.status === 403 && listed.rc === null && port.rc === 3 && other.rc === 3, [put.status, denied.status, listed.rc, port.rc, other.rc]);
  const blue = await call(a, "GET", "/v1/org/endpoints", tokens.cat!);
  say("E3 another organisation has no list and does not see this one's", blue.body.company_mode === false && !JSON.stringify(blue.body).includes("red"), blue.body);
  away = true;
  const [kept, keptOther] = [await start(tokens.bob!, "opencode", own), await start(tokens.bob!, "claude")];
  say("E4 with the Hub away the list it gave last holds", kept.rc === null && keptOther.rc === 3, [kept.rc, keptOther.rc]);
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
  const k = new Knowledge(new KnowledgeStore(a.db.$client, join(HOME, "index"), "red"), index);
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
  a.close();
}

// ---- two organisations under one company (#1028) ----
const ev = (run: string, seq: number, type: string, data: Record<string, unknown>, stage: string | null = null) => ({ v: 1, seq, ts: new Date(Date.UTC(2026, 11, 1, 0, 0, seq)).toISOString(), run, type, stage, data });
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
  cli("org", "repos", "red", "--remove", "red/web");
  const gone = await runs(tokens.bob!);
  const whole = cli("scope", "red", "bob", "--whole");
  say("C8 a repository that leaves the team's organisation leaves their view, and only an admin gives the whole back", gone === "" && whole.code === 0 && (await runs(tokens.bob!)) === "e10-red1", [gone, whole, await runs(tokens.bob!)]);
  const mine = await call(a, "GET", "/v1/company", tokens.ann!);
  const not = await call(a, "GET", "/v1/company", tokens.cat!);
  const viewer = [(await call(a, "PUT", "/v1/company/members/cat", tokens.ann!, { role: "viewer" })).status, (await call(a, "PUT", "/v1/company/members/bob", tokens.cat!, { role: "admin" })).body.code, (await call(a, "GET", "/v1/company", tokens.cat!)).body.company.members];
  say("C9 a company admin says who reads it; a viewer does not, and does not see who does", mine.body.role === "admin" && mine.body.company.organisations.length === 2 && not.status === 404 && viewer[0] === 200 && viewer[1] === "company_admin_only" && viewer[2] === undefined, [mine.body, not.status, viewer]);
  a.close();
}

// ---- the company's figures (#1029) ----
{
  const { cardOf } = await import(`${ts}/metrics/scorecard.ts`);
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
  const f = await call(a, "GET", "/v1/company/analytics", tokens.ann!);
  const want = cardOf({ repo: "paint", rows: [...blueRows, ...redRows], people: [...people, ...people], unread: 2, open: 4, merge_without_review: [] }) as any;
  const all = f.body.total?.scorecard?.lines?.[0];
  say("F1 the company's card is the scorecard over the rows of both organisations", sent.every((r) => r.status === 200) && all.closed.value === 6 && all.stayed.n.value === want.lines[0].stayed.n && all.stayed.of.value === want.lines[0].stayed.of && all.wrong_holds.n.value === want.lines[0].wrong_holds.n && all.unpriced.value === 1 && all.labels.VERIFIED.reverted.value === 1 && f.body.organisations.map((o: any) => o.scorecard.lines[0].closed.value).join() === "2,4", [sent, f.body.total?.scorecard, want.lines[0]]);
  // every figure in the answer, asked for its rows
  const found: { value: number; rows: string; at: string }[] = [];
  const walk = (x: any, at: string): void => { if (x && typeof x === "object") { if (typeof x.rows === "string" && "value" in x) found.push({ ...x, at }); else for (const [k, v] of Object.entries(x)) walk(v, `${at}.${k}`); } };
  walk(f.body, "");
  const wrong: unknown[] = [];
  const summed = /cost_per|asks_per|minutes|spend_usd|work\.unpriced/;
  for (const x of found) {
    const r = await call(a, "GET", x.rows, tokens.ann!);
    if (r.status !== 200 || (!summed.test(x.at) && r.body.total !== x.value)) wrong.push([x, r.status, r.body.total]);
    if (x.at.endsWith("spend_usd") && r.body.results.spend_usd !== x.value) wrong.push([x, r.body.results]);
  }
  say("F2 every figure links to rows, and they are as many as it says", found.length > 100 && wrong.length === 0, [found.length, wrong.slice(0, 5)]);
  const outside = [await call(a, "GET", "/v1/company/analytics", tokens.bob!), await call(a, "GET", "/v1/company/analytics?org=blue", tokens.bob!), await call(a, "GET", "/v1/company/analytics/rows?org=red", tokens.cat!), await call(a, "GET", "/v1/work?company=paint", tokens.cat!)];
  const own = await call(a, "GET", "/v1/company/analytics?org=red", tokens.bob!);
  say("F3 nobody sends or reads figures of an organisation that is not theirs, and a card that is not one is refused", strange[0]!.status === 403 && strange[1]!.status === 400 && outside.every((r) => r.status === 404) && own.status === 200 && !JSON.stringify(own.body).includes("blue"), [strange.map((r) => r.body), outside.map((r) => r.status), own.status]);
  const w = f.body.total.work;
  say("F4 the cost is what the work cost, and work with no price is said", w.spend_usd.value === 10 && w.unpriced.value === 1 && w.running.value === 1 && w.pieces.value === 4, w);
  a.close();
}
process.exit(0);
