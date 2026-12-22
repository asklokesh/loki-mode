// Drives what a company with several organisations uses of the Hub (tests/min/control-ui.sh), in-process with made-up people, repositories and endpoints:
//   endpoints  #997: a run to a model endpoint an admin did not list does not start, a listed one does, a Hub that is away opens nothing, Loki's own
//              judges are held to the same list, and a statement says when the checker's model has no held-out count.
// Usage: bun control-scale.ts <repo root> <scratch dir>   Prints PASS or FAIL lines.
//
// Planted defects, not yet planted (the suites are run after the release):
//   E1 company_endpoints.ts listed(): a port is ignored -> E2; E2 budget_cap.ts companyStart: a Hub that is away means no list -> E4; E3 credential_env.ts
//   claudeCallEnv without endpointRefusal -> E5; E4 company_endpoints.ts passes(): any count passes -> E6.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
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
process.exit(0);
