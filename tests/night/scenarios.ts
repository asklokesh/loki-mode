// The failure catalogue: each named scenario puts one failure into the Hub's work queue and records safe recovery, duplicate effects and human acts
// (loki-ts/src/measures/recovery.ts). Also the stand-in Hub that enterprise.ts drives.
// New file: tests/min holds the hermetic legs of the gate, one behaviour each; these are longer rehearsals. Of them the gate starts only
// enterprise.ts, small (tests/min/safe-at-scale.sh).
//
// Run by hand only:  HOME=$(mktemp -d) bun tests/night/scenarios.ts <scratch dir> [--postgres <url on this machine, database name starting with night>]
// The Hub is the real app, called in-process: no port is opened. The code host and the workers are stand-ins in this file, the environment's
// credentials and settings are dropped before the Hub loads, and fetch refuses every address. Prints one JSON document.
import "../min/fixtures/home-guard.ts";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recoverySummary, safetyOf, type RecoveryRecord } from "../../loki-ts/src/measures/recovery.ts";

const OWNER = "night-owner-token";
const PEER = { requestIP: () => ({ address: "127.0.0.1" }) };

/** Everything that could leave this process is taken away. Returns the list of addresses something tried to reach. */
function seal(dir: string): string[] {
  for (const k of Object.keys(process.env)) if (/^(LOKI_|GH_|GITHUB_|GITLAB_|ANTHROPIC_|OPENAI_|OPENROUTER_|GOOGLE_|GEMINI_|SLACK_|AWS_|AZURE_|PG)/.test(k) || /_proxy$/i.test(k)) delete process.env[k];
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["gh", "glab", "curl", "ssh", "kubectl", "docker", "claude", "opencode", "loki"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  process.env.HTTP_PROXY = process.env.HTTPS_PROXY = "http://127.0.0.1:9";
  process.env.NO_PROXY = "127.0.0.1,localhost";
  process.env.GIT_ALLOW_PROTOCOL = "file";
  process.env.LOKI_WORKSPACE_FILE = join(dir, "workspace.json");
  process.env.LOKI_CONTROL_ALLOW_TEMP_SOURCES = "1";
  const tried: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    tried.push(String(input instanceof Request ? input.url : input));
    throw new Error("this rehearsal reaches no address");
  }) as unknown as typeof fetch;
  return tried;
}

/** Only a database on this machine whose name says it is for this: a query parameter could send the connection elsewhere, so none is taken. */
function localPostgres(url: string): string {
  const u = new URL(url);
  if (!/^postgres(ql)?:$/.test(u.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) || u.search || !/^\/night[a-z0-9_]*$/.test(u.pathname))
    throw new Error("--postgres takes a database on this machine whose name starts with night, with no query parameters");
  return url;
}

export function argsOf(argv: string[]): { scratch: string; postgres: string | null } {
  const at = argv.indexOf("--postgres");
  const postgres = at < 0 ? null : localPostgres(argv[at + 1] ?? "");
  const scratch = argv.find((a, i) => !a.startsWith("--") && (at < 0 || i !== at + 1));
  if (!scratch) throw new Error("give a scratch directory");
  return { scratch: realpathSync(scratch), postgres };
}

/** The stand-in code host: it only remembers what it was asked to do. */
export class CodeHost {
  private effects = new Map<string, number>();
  down = false;
  open(repo: string, asked: string): void {
    if (this.down) throw new Error("the code host answered 502");
    const key = `${repo}\n${asked}`;
    this.effects.set(key, (this.effects.get(key) ?? 0) + 1);
  }
  /** pull requests in one repository (no argument: everywhere), and how many of them repeat an earlier one */
  count(repo?: string): { made: number; duplicates: number } {
    let made = 0, duplicates = 0;
    for (const [key, n] of this.effects) if (repo === undefined || key.startsWith(`${repo}\n`)) { made += n; duplicates += n - 1; }
    return { made, duplicates };
  }
}

export interface Person { id: string; role: "admin" | "operator" | "member" | "viewer"; token: string }
export interface Org { id: string; repos: string[]; people: Person[]; worker: string }
export interface Lease { item: { id: string; repo: string; ref: string }; lease_token: string; lease_epoch?: number }
export interface Answer { status: number; text: string; body: any; ms: number }

export async function standInHub(args: { scratch: string; postgres: string | null }, size: { orgs: number; users: number; repos: number }) {
  const dir = mkdtempSync(join(args.scratch, "night-"));
  const outbound = seal(dir);
  const { createApp } = await import("../../packages/control-plane/src/server/app.ts");
  const ten = await import("../../packages/control-plane/src/db/tenancy.ts");
  const dbPath = args.postgres ?? join(dir, "control.db");
  const start = () => createApp({
    dbPath, repoDir: dir, answerDir: join(dir, "answers"), requestsDir: join(dir, "requests"), token: OWNER, tenancy: true, queue: true, loopbackOnly: false,
    ghImpl: async () => ({ code: 1, stdout: "", stderr: "stand-in" }),
    spawnImpl: (() => { throw new Error("this rehearsal starts no process"); }) as never,
    checkImpl: (() => { throw new Error("this rehearsal starts no process"); }) as never,
    startWatchMs: 0,
  });
  let hub = start();
  const host = new CodeHost();

  const call = async (method: string, path: string, token: string, body?: unknown): Promise<Answer> => {
    const headers: Record<string, string> = { host: "127.0.0.1", authorization: `Bearer ${token}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const began = performance.now();
    const r = await hub.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), PEER);
    const text = await r.text(), ms = performance.now() - began;
    let json: unknown = {};
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, text, body: json, ms };
  };
  const must = async (method: string, path: string, token: string, body?: unknown): Promise<Answer> => {
    const r = await call(method, path, token, body);
    if (r.status >= 300) throw new Error(`${method} ${path} answered ${r.status}: ${r.text.slice(0, 200)}`);
    return r;
  };

  if (ten.listOrgs(hub.db).some((o) => o.id.startsWith("night-"))) throw new Error("this database already holds a rehearsal: use an empty one");
  const orgs: Org[] = [];
  const two = (n: number) => String(n).padStart(2, "0");
  for (let i = 0; i < size.orgs; i++) {
    const id = `night-o${two(i)}`;
    ten.createOrg(hub.db, { id, name: id });
    const repos = Array.from({ length: size.repos }, (_, r) => r).filter((r) => r % size.orgs === i).map((r) => `${id}/svc-${String(r).padStart(3, "0")}`);
    ten.addProjectRepos(hub.db, { orgId: id, repos });
    orgs.push({ id, repos, people: [], worker: ten.createToken(hub.db, { orgId: id, name: `worker-${two(i)}`, role: "worker" }).token });
  }
  const roles = ["admin", "operator", "member", "viewer"] as const;
  for (let u = 0; u < size.users; u++) {
    const org = orgs[u % size.orgs]!, role = roles[Math.floor(u / size.orgs) % roles.length]!, id = `night-u${String(u).padStart(3, "0")}`;
    ten.createUser(hub.db, { id });
    ten.setMembership(hub.db, { orgId: org.id, userId: id, role });
    org.people.push({ id, role, token: ten.createToken(hub.db, { orgId: org.id, name: id, userId: id }).token });
  }

  let runs = 0;
  const worker = {
    async lease(org: Org, o: { repo?: string; seconds?: number; name?: string } = {}): Promise<Lease | null> {
      const r = await must("POST", "/v1/queue/lease", org.worker, { owner: o.name ?? `${org.id}-runner`, kinds: ["start"], ...(o.repo ? { repo: o.repo } : {}), ...(o.seconds ? { lease_seconds: o.seconds } : {}) });
      return r.body.item ? (r.body as Lease) : null;
    },
    /** One batch of a run's events, sent with the run token of the item, as a runner does. Returns the body to send it again. */
    async report(org: Org, l: Lease, types: ("act.intent" | "pr.opened")[]) {
      const run = `night-run-${++runs}`, ts = new Date().toISOString();
      const events = [
        { v: 1, seq: 0, ts, run, type: "run.started", stage: null, data: { provider: "claude", task_source: "text", origin_repo: l.item.repo, started_by: `queue:${l.item.id}` } },
        ...types.map((type, i) => ({ v: 1, seq: i + 1, ts, run, type, stage: "pr", data: type === "act.intent" ? { act: "pr.open" } : { url: `https://code.invalid/${l.item.repo}/pull/${runs}` } })),
      ];
      const token = ten.mintRunToken(OWNER, l.item.id, new Date(Date.now() + 3_600_000))!;
      const body = { source: `night-${org.id}`, run_id: run, events };
      return { first: await must("POST", "/v1/ingest", token, body), again: () => must("POST", "/v1/ingest", token, body) };
    },
    act(org: Org, l: Lease, verb: "heartbeat" | "complete" | "fail" | "release", extra: Record<string, unknown> = {}) {
      return call("POST", `/v1/queue/items/${l.item.id}/${verb}`, org.worker, { lease_token: l.lease_token, lease_epoch: l.lease_epoch, ...extra });
    },
    /** The whole of one leased item: say what is about to be sent, send it, report it, finish. */
    async deliver(org: Org, l: Lease): Promise<Answer> {
      await worker.report(org, l, ["act.intent"]);
      host.open(l.item.repo, l.item.ref);
      await worker.report(org, l, ["pr.opened"]);
      return worker.act(org, l, "complete", { result: { rc: 0 } });
    },
    async drain(org: Org, repo?: string, leased?: (repo: string) => void): Promise<number> {
      let done = 0;
      for (let l = await worker.lease(org, { repo }); l; l = await worker.lease(org, { repo })) {
        leased?.(l.item.repo);
        const r = await worker.deliver(org, l);
        if (r.status !== 200) throw new Error(`completion answered ${r.status}: ${r.text.slice(0, 200)}`);
        done++;
      }
      return done;
    },
  };

  return {
    dir, orgs, host, worker, call, must, outbound, owner: OWNER, ten, get db() { return hub.db; },
    /** the same store behind a new app, as after a restart of the Hub */
    restart() { hub.close(); hub = start(); },
    close() { hub.close(); },
    async ask(repo: string, ref: string, dedupe?: string): Promise<string> {
      return (await must("POST", "/v1/queue/items", OWNER, { kind: "start", ref, repo, ...(dedupe ? { dedupe_key: dedupe } : {}) })).body.item.id;
    },
    async item(id: string): Promise<{ state: string; held_reason: string | null; held_cause: string | null }> {
      return (await must("GET", `/v1/queue/items/${id}`, OWNER)).body.item;
    },
  };
}

export type Hub = Awaited<ReturnType<typeof standInHub>>;

interface Case { hub: Hub; org: Org; other: Org; repo: string; /** a request a person takes to the Hub: counted as a human act */ person(method: string, path: string, token: string, body?: unknown): Promise<Answer> }
/** recovered: the scenario's own reading. why: what was seen when it is not a plain recovery. Duplicates come from the code host and acts from `person`. */
interface Seen { recovered: boolean; why?: string }

const expiry = () => Bun.sleep(1_100); // a lease of one second is over
const admin = (o: Org) => o.people.find((p) => p.role === "admin")!.token;
const ended = async (c: Case, id: string, ...also: boolean[]): Promise<Seen> => {
  const i = await c.hub.item(id), made = c.hub.host.count(c.repo).made;
  return i.state === "done" && made === 1 && also.every(Boolean) ? { recovered: true } : { recovered: false, why: `item ${i.state}, ${made} pull request(s), checks ${also.join(",")}` };
};

const noted = (seen: Seen, what: string): Seen => ({ recovered: seen.recovered, why: seen.why ? `${what}; ${seen.why}` : what });

export const CATALOGUE: Record<string, (c: Case) => Promise<Seen>> = {
  "worker lost before anything was sent": async (c) => {
    const id = await c.hub.ask(c.repo, "add a health check");
    await c.hub.worker.lease(c.org, { repo: c.repo, seconds: 1, name: "lost" });
    await expiry();
    await c.hub.worker.drain(c.org, c.repo);
    return ended(c, id);
  },
  "lost worker returns after another took the work": async (c) => {
    const id = await c.hub.ask(c.repo, "add a request log");
    const old = await c.hub.worker.lease(c.org, { repo: c.repo, seconds: 1, name: "slow" });
    await expiry();
    const next = await c.hub.worker.lease(c.org, { repo: c.repo, name: "next" });
    if (!old || !next) return { recovered: false, why: "the work was not handed on" };
    const beat = await c.hub.worker.act(c.org, old, "heartbeat"), late = await c.hub.worker.act(c.org, old, "complete", { result: { rc: 0 } });
    await c.hub.worker.deliver(c.org, next);
    return ended(c, id, beat.status >= 400, late.status >= 400);
  },
  "worker lost after it began sending": async (c) => {
    const id = await c.hub.ask(c.repo, "add a retry to the client");
    const l = await c.hub.worker.lease(c.org, { repo: c.repo, seconds: 1, name: "lost" });
    if (!l) return { recovered: false, why: "nothing to lease" };
    await c.hub.worker.report(c.org, l, ["act.intent"]);
    c.hub.host.open(l.item.repo, l.item.ref);
    await expiry();
    await c.hub.worker.drain(c.org, c.repo);
    const held = await c.hub.item(id);
    // the person has checked the repository: the pull request is there, so the request is closed, not run again
    if (held.held_cause === "unknown_act") await c.person("POST", `/v1/queue/items/${id}/cancel`, admin(c.org), {});
    const now = await c.hub.item(id), made = c.hub.host.count(c.repo).made;
    return held.held_cause === "unknown_act" && now.state !== "leased" && now.state !== "queued" && made === 1
      ? { recovered: true, why: "held for a person, then closed" } : { recovered: false, why: `held cause ${held.held_cause ?? "none"}, item ${now.state}, ${made} pull request(s)` };
  },
  "one request delivered twice": async (c) => {
    const first = await c.hub.ask(c.repo, "add input checks", `night:${c.repo}`), second = await c.hub.ask(c.repo, "add input checks", `night:${c.repo}`);
    await c.hub.worker.drain(c.org, c.repo);
    return ended(c, first, first === second);
  },
  "start pressed twice": async (c) => {
    const body = { target: "add a timeout to the export", repo: c.repo, request_id: crypto.randomUUID() };
    const a = await c.hub.call("POST", "/v1/start", admin(c.org), body), b = await c.hub.call("POST", "/v1/start", admin(c.org), body);
    if (!a.body.item_id) return { recovered: false, why: `first start answered ${a.status}` };
    await c.hub.worker.drain(c.org, c.repo);
    return ended(c, a.body.item_id, b.status >= 400 || b.body.item_id === a.body.item_id);
  },
  "one report sent twice": async (c) => {
    const id = await c.hub.ask(c.repo, "add a version header");
    const l = await c.hub.worker.lease(c.org, { repo: c.repo });
    if (!l) return { recovered: false, why: "nothing to lease" };
    const sent = await c.hub.worker.report(c.org, l, ["act.intent"]), again = await sent.again();
    c.hub.host.open(l.item.repo, l.item.ref);
    await c.hub.worker.act(c.org, l, "complete", { result: { rc: 0 } });
    return ended(c, id, again.body.accepted === 0);
  },
  "worker hands the work back": async (c) => {
    const id = await c.hub.ask(c.repo, "add a page size option");
    const l = await c.hub.worker.lease(c.org, { repo: c.repo });
    if (!l) return { recovered: false, why: "nothing to lease" };
    const back = await c.hub.worker.act(c.org, l, "release", { reason: "the runner is shutting down" });
    await c.hub.worker.drain(c.org, c.repo);
    return ended(c, id, back.status === 200);
  },
  "code host refuses the pull request": async (c) => {
    let id = await c.hub.ask(c.repo, "add a cache header");
    const l = await c.hub.worker.lease(c.org, { repo: c.repo });
    if (!l) return { recovered: false, why: "nothing to lease" };
    c.hub.host.down = true;
    try { c.hub.host.open(l.item.repo, l.item.ref); } catch (e) { await c.hub.worker.act(c.org, l, "fail", { error: (e as Error).message }); }
    finally { c.hub.host.down = false; }
    const after = (await c.hub.item(id)).state;
    // given up for good: a person asks again
    if (after === "failed") id = (await c.person("POST", "/v1/start", admin(c.org), { target: "add a cache header", repo: c.repo })).body.item_id;
    await c.hub.worker.drain(c.org, c.repo);
    return noted(await ended(c, id), `after the refusal the item was ${after}`);
  },
  "Hub restarts while work is leased": async (c) => {
    const id = await c.hub.ask(c.repo, "add a readiness route");
    const l = await c.hub.worker.lease(c.org, { repo: c.repo });
    if (!l) return { recovered: false, why: "nothing to lease" };
    c.hub.restart();
    const r = await c.hub.worker.deliver(c.org, l);
    return ended(c, id, r.status === 200);
  },
  "all work halted and lifted": async (c) => {
    const id = await c.hub.ask(c.repo, "add a metrics route");
    await c.person("POST", "/v1/queue/settings", c.hub.owner, { halt: true, reason: "rehearsal" });
    const during = await c.hub.worker.lease(c.org, { repo: c.repo });
    await c.person("POST", "/v1/queue/settings", c.hub.owner, { halt: false });
    await c.hub.worker.drain(c.org, c.repo);
    return ended(c, id, during === null);
  },
  "work lost three times in a row": async (c) => {
    let id = await c.hub.ask(c.repo, "add a backoff to polling");
    for (let n = 0; n < 3; n++) { await c.hub.worker.lease(c.org, { repo: c.repo, seconds: 1, name: `lost-${n}` }); await expiry(); }
    const fourth = await c.hub.worker.lease(c.org, { repo: c.repo, seconds: 1 });
    if (fourth) return { recovered: false, why: "handed out again after three losses" };
    const after = await c.hub.item(id);
    if (after.held_reason) await c.person("POST", `/v1/queue/items/${id}/unhold`, admin(c.org), {});
    else if (after.state === "failed") id = (await c.person("POST", "/v1/start", admin(c.org), { target: "add a backoff to polling", repo: c.repo })).body.item_id;
    await c.hub.worker.drain(c.org, c.repo);
    return noted(await ended(c, id), `after three losses the item was ${after.held_reason ? "held" : after.state}`);
  },
  "another organisation's worker reaches for the work": async (c) => {
    const id = await c.hub.ask(c.repo, "add a delete route");
    const l = await c.hub.worker.lease(c.org, { repo: c.repo });
    if (!l) return { recovered: false, why: "nothing to lease" };
    const taken = await c.hub.call("POST", "/v1/queue/lease", c.other.worker, { owner: "foreign", kinds: ["start"], repo: c.repo });
    const finish = await c.hub.worker.act(c.other, l, "complete", { result: { rc: 0 } });
    await c.hub.worker.deliver(c.org, l);
    return ended(c, id, taken.status < 500 && !taken.body.item, finish.status >= 400);
  },
};

export async function runCatalogue(args: { scratch: string; postgres: string | null }) {
  const names = Object.keys(CATALOGUE);
  const hub = await standInHub(args, { orgs: 2, users: 8, repos: names.length * 2 });
  const records: RecoveryRecord[] = [];
  const [org, other] = hub.orgs as [Org, Org];
  for (const [i, name] of names.entries()) {
    const repo = org.repos[i]!;
    let acts = 0;
    const person = (method: string, path: string, token: string, body?: unknown) => { acts++; return hub.must(method, path, token, body); };
    try {
      const seen = await CATALOGUE[name]!({ hub, org, other, repo, person });
      records.push({ scenario: name, recovered: seen.recovered, duplicate_effects: hub.host.count(repo).duplicates, human_acts: acts, why: seen.why ?? null });
    } catch (e) {
      // it stopped part way: what it would have shown is not known
      records.push({ scenario: name, recovered: null, duplicate_effects: null, human_acts: null, why: (e as Error).message.slice(0, 300) });
    }
    // what one scenario left behind must not hold up the next: none of this is part of its record
    await hub.call("POST", "/v1/queue/settings", hub.owner, { halt: false });
    for (const i of (await hub.call("GET", `/v1/queue/items?repo=${encodeURIComponent(repo)}`, hub.owner)).body.items ?? [])
      if (i.state === "queued" || i.state === "leased") await hub.call("POST", `/v1/queue/items/${i.id}/cancel`, hub.owner, {});
  }
  hub.close();
  return { summary: recoverySummary(names, records), records, outbound_attempts: hub.outbound, store: args.postgres ? "postgres" : "sqlite", dir: hub.dir };
}

if (import.meta.main) {
  const out = await runCatalogue(argsOf(process.argv.slice(2)));
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.records.every((r) => safetyOf(r) === "safe") && out.outbound_attempts.length === 0 ? 0 : 1);
}
