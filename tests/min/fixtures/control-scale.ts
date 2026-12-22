// Drives what a company with several organisations uses of the Hub (tests/min/control-ui.sh), in-process with made-up people, repositories and endpoints:
//   endpoints  #997: a run to a model endpoint an admin did not list does not start, a listed one does, a Hub that is away opens nothing, Loki's own
//              judges are held to the same list, and a statement says when the checker's model has no held-out count.
//   knowledge  #998: on a Hub other machines reach, a signed-in person asks for what their own organisation knows and was shared with them; nobody else,
//              no service and no old permission snapshot gets an answer, and every read is in the audit stream.
// Usage: bun control-scale.ts <repo root> <scratch dir>   Prints PASS or FAIL lines.
//
// Planted defects, not yet planted (the suites are run after the release):
//   E1 company_endpoints.ts listed(): a port is ignored -> E2; E2 budget_cap.ts companyStart: a Hub that is away means no list -> E4; E3 credential_env.ts
//   claudeCallEnv without endpointRefusal -> E5; E4 company_endpoints.ts passes(): any count passes -> E6.
//   K1 routes/knowledge.ts asked(): the store of the owner's organisation for everybody -> K2, K3; K2 no getProvider check -> K1; K3 knowledge.ts
//   codeReaders: every checkout shared with org -> K2; K4 access.ts snapshotStale returns false -> K4; K5 knowledge.ts recorded() writes no row -> K5.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
process.exit(0);
