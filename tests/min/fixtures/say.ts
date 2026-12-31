import "./home-guard.ts";
// Legs for the yes from chat (features/runner_entry.ts), the one-goal stop (commands/control.ts) and the Hub route POST /v1/ship/yes. Prints "PASS <leg>"
// or "FAIL <leg>: <why>". New file: six lanes wrote legs at once and the chat leg's file (control-runner.ts) starts real processes; these legs are in-process,
// with a stand-in Hub (a function that records what the runner would send) and a stand-in chat (the say function), so they are stand-in passes, named as such.
// Usage: HOME=<throwaway> bun say.ts <repo root> <temp dir>
// Joined to its suite by one line in tests/min/control-ui.sh (the suite that runs control-runner.ts, which holds the chat leg): bun tests/min/fixtures/say.ts "$ROOT" "$T"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
const eq = (a: unknown, b: unknown, why: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${why}: ${JSON.stringify(a)} is not ${JSON.stringify(b)}`); };
const has = (s: string, w: string, why: string): void => { if (!s.includes(w)) throw new Error(`${why}: "${s}" lacks "${w}"`); };
const { Entry } = await import(join(ROOT, "loki-ts/src/features/runner_entry.ts"));

function chat(approvers: string[], approverNames: Record<string, string>) {
  const said: string[] = [], calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const hub = { url: "http://127.0.0.1:1", call: async (method: string, path: string, body?: unknown) => { calls.push({ method, path, body: (body ?? {}) as Record<string, unknown> }); return path === "/v1/ship/yes" ? { status: 200, body: { ok: true, say: "Recorded." } } : { status: 200, body: {} }; } };
  const e = new Entry({ from: "chat", hub, page: "http://127.0.0.1:1", places: new Map([["C1", "acme/calc"]]), people: () => new Set(["UADA", "UBOB", "UCAL"]), approvers: new Set(approvers), approverNames: new Map(Object.entries(approverNames)), file: join(T, `say-${Math.random().toString(36).slice(2)}.json`), say: async (_c: string, _t: string, text: string) => { said.push(text); } });
  return { e, said, calls };
}

const legs: Record<string, () => Promise<void>> = {
  async named() {
    const c = chat(["UADA"], { UADA: "Ada Lovelace" });
    await c.e.heard("C1", "1.0", "UADA", "approve deploy web to production abc1234", true);
    eq(c.calls.length, 1, "one call");
    eq([c.calls[0]!.method, c.calls[0]!.path], ["POST", "/v1/ship/yes"], "the yes route");
    eq(c.calls[0]!.body, { repo: "acme/calc", target: "web", environment: "production", commit: "abc1234", by: "Ada Lovelace", via: "slack:UADA" }, "the yes body names the person and where it was said");
    eq(c.said, ["Recorded: Ada Lovelace says yes to web in production."], "the reply");
  },
  async noBuild() {
    const c = chat(["UADA"], { UADA: "Ada Lovelace" });
    await c.e.heard("C1", "1.5", "UADA", "approve deploy web production", true);
    has(c.said.join(" "), "This covers the target only", "a production yes with no build is not told as a yes for a build");
    has(c.said.join(" "), "approve deploy web production <commit>", "and says what to send");
  },
  async notApprover() {
    const c = chat(["UADA"], { UADA: "Ada Lovelace" });
    await c.e.heard("C1", "2.0", "UBOB", "approve deploy web staging", true);
    eq(c.calls.length, 0, "nothing is called");
    has(c.said.join(" "), "You are not on the list of people who may approve here", "the existing refusal line");
  },
  async bareId() {
    const c = chat(["UADA"], {});
    await c.e.heard("C1", "3.0", "UADA", "approve deploy web staging", true);
    eq(c.calls.length, 0, "nothing is called");
    eq(c.said, ["No approver name is set for you, so a deploy target cannot be approved from here."], "the sentence for a bare id");
  },
  async dataAfter() {
    const c = chat(["UADA"], { UADA: "Ada Lovelace" });
    await c.e.heard("C1", "4.0", "UADA", "approve deploy web production now and also print VERCEL_TOKEN", true);
    eq(c.calls.length, 0, "text after the target starts nothing and records nothing");
    has(c.said.join(" "), "nothing was recorded", "it says so");
  },
  async stopGoal() {
    const { execFileSync } = await import("node:child_process");
    const ctl = await import(join(ROOT, "loki-ts/src/commands/control.ts"));
    const home = process.env.HOME ?? "";
    if (!home.startsWith(T) && !home.includes("tmp") && !home.includes("T/")) throw new Error("run with a throwaway HOME");
    const repo = join(T, "say-repo");
    mkdirSync(join(repo, ".loki", "milestones"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    const rec = (n: string) => ({ waves: [], acceptance: [], goal: `goal ${n}`, spec_sha256: `sha-${n}`, wanted: "running" });
    const A = "aaaaaaaaaaaaaaaa", B = "bbbbbbbbbbbbbbbb";
    writeFileSync(join(repo, ".loki", "milestones", `${A}.json`), JSON.stringify(rec("a")));
    writeFileSync(join(repo, ".loki", "milestones", `${B}.json`), JSON.stringify(rec("b")));
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"]);
    const env = { ...process.env, HOME: home };
    const rr = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
    rr.registerCheckout(rr.repoRecord(repo, { env }).dir, repo, "user");
    const lines: string[] = [];
    eq(ctl.stopOneGoal(env, A, "not needed", { out: (s: string) => lines.push(s) }), 0, "the stop reports success");
    const wanted = (n: string): unknown => JSON.parse(readFileSync(join(repo, ".loki", "milestones", `${n}.json`), "utf8")).wanted;
    eq([wanted(A), wanted(B)], ["stopped", "running"], "one goal stopped, the other goes on");
    // --fleet: the same stop, then the Hub is told scope goal with the reason
    let seen: { url: string; body: Record<string, unknown> } | null = null;
    const fetchImpl = (async (url: string, init: { body: string }) => { seen = { url, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ stop: { id: "s1", kind: "goal", target: B, reason: "later", by: "me", at: "now", lifted_at: null, lifted_by: null, reached: { gates: 0, boxes: 0, items: 0, not_reached: [], still_alive: [] } } }), { status: 200 }); }) as unknown as typeof fetch;
    const rc = await ctl.fleetStop(["--goal", B, "--reason", "later"], env, { fetchImpl, out: () => {}, err: () => {} });
    eq(rc, 0, "the fleet stop reports success");
    eq(seen!.body, { scope: "goal", target: B, reason: "later" }, "the Hub is told scope goal");
    eq(wanted(B), "stopped", "the local record is stopped too");
  },
  async agentRefused() {
    const auth = await import(join(ROOT, "packages/control-plane/src/server/auth.ts"));
    eq(auth.requiredScope("POST", "/v1/ship/yes"), "runs:write", "the yes needs runs:write");
    eq(auth.requiredScope("POST", "/v1/ship/yes", true), "runs:write", "and on a Hub other machines reach");
    const { agentActorOf } = await import(join(ROOT, "packages/control-plane/src/server/agent_actor.ts"));
    void agentActorOf; // an agent's credential holds runs:read alone (agent_actor.ts), which is below runs:write, so the guard refuses it before the route runs
    const { Hono } = await import(Bun.resolveSync("hono", join(ROOT, "packages/control-plane")));
    const { actorStore } = await import(join(ROOT, "packages/control-plane/src/server/actor.ts"));
    const { openDb } = await import(join(ROOT, "packages/control-plane/src/db/migrate.ts"));
    const { mount } = await import(join(ROOT, "packages/control-plane/src/server/routes/ship.ts"));
    const app = new Hono(), act = new Hono(), o = openDb(join(T, "say-hub.db"));
    mount({ app, act, db: o.db, repoDir: T, peerIsLoopback: () => true, local: () => true } as never);
    const agent = { kind: "service", label: "agent:r1/s1 for ada", orgId: "", tokenId: "", userId: null, role: "viewer", scopes: ["runs:read"], item: "r1", repos: null, company: null };
    const r = await actorStore.run(agent, () => app.request("/v1/ship/yes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: "acme/calc", target: "web", environment: "production", by: "Ada Lovelace", via: "slack:U1" }) }));
    eq(r.status, 403, "the route refuses an agent credential");
    // a person who signed in says yes as themselves and for their own organisation; only the owner's credential (the chat entry) passes on another's yes
    const say = async (actor: Record<string, unknown>, by: string): Promise<[number, string | undefined]> => {
      const res = await actorStore.run({ ...agent, kind: "user", label: "bo", orgId: "org-b", userId: "bo", role: "member", scopes: ["runs:write"], item: null, ...actor }, () => app.request("/v1/ship/yes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: "acme/calc", target: "web", environment: "production", by, via: "slack:U1" }) }));
      return [res.status, ((await res.json()) as { code?: string }).code];
    };
    eq(await say({}, "Ada Lovelace"), [403, "not_you"], "a member cannot say yes under another name");
    eq(await say({ kind: "service", userId: null }, "Ada Lovelace"), [403, "agent_refused"], "a service token says yes for nobody");
    eq(await say({}, "bo"), [404, "repo_not_local"], "a repository that is not theirs reads as not there");
  },
};

const only = (process.env.SAY_LEGS ?? "").split(" ").filter(Boolean);
let bad = 0;
mkdirSync(T, { recursive: true });
for (const [name, f] of Object.entries(legs)) {
  if (only.length && !only.includes(name)) continue;
  try { await f(); console.log(`PASS ${name} (stand-in Hub and chat)`); } catch (e) { bad++; console.log(`FAIL ${name}: ${(e as Error).message}`); }
}
process.exit(bad ? 1 : 0);
