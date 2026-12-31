// A full Hub under load: 24 organisations, 200 people, 300 repositories and 10,000 runs, then a real Hub process that 20 readers ask for every
// list, count and search while 50 workers write. Prints the median and the 95th percentile of each address and judges nothing.
// New file: enterprise.ts is one request for each repository through the in-process app; this fills the store and times a served Hub.
//
// Run by hand only:  HOME=$(mktemp -d) bun tests/night/load.ts <scratch dir> [--postgres <url on this machine, database name starting with night>]
// LOKI_LOAD_RUNS, _SECONDS and _ROUNDS change the sizes of a run (10000 runs, 60 seconds under load, 3 quiet rounds), and _USERS, _REPOS, _READERS and _WRITERS the company.
import "../min/fixtures/home-guard.ts";
import { argsOf, standInHub, type Person } from "./scenarios.ts";

const num = (name: string, d: number): number => Number(process.env[name] ?? d) || d;
const RUNS = num("LOKI_LOAD_RUNS", 10_000), SECONDS = num("LOKI_LOAD_SECONDS", 60), ROUNDS = num("LOKI_LOAD_ROUNDS", 3);
const READERS = num("LOKI_LOAD_READERS", 20), WRITERS = num("LOKI_LOAD_WRITERS", 50), SIZE = { orgs: 24, users: num("LOKI_LOAD_USERS", 200), repos: num("LOKI_LOAD_REPOS", 300) };
const realFetch = globalThis.fetch.bind(globalThis);

const spread = (ms: number[]) => {
  const s = [...ms].sort((a, b) => a - b), at = (q: number) => (s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]!) : null);
  return { n: s.length, p50_ms: at(0.5), p95_ms: at(0.95) };
};

const DAY = 86_400_000;
/** The events of one run, as a runner sends them. kind decides how it ended, so every list has each sort of row. */
function eventsOf(run: string, repo: string, n: number, end: number): unknown[] {
  const at = (s: number) => new Date(end - 600_000 + s * 1000).toISOString();
  const ev = (seq: number, s: number, type: string, data: Record<string, unknown>, stage: string | null = null) => ({ v: 1, seq, ts: at(s), run, type, stage, data });
  const kind = n % 20, e: unknown[] = [ev(0, 0, "run.started", { provider: "claude", model: n % 3 ? "sonnet" : "haiku", task_source: "text", origin_repo: repo })];
  e.push(ev(1, 1, "stage.completed", { title: `Work ${n} on ${repo}`, task: `add a health check number ${n}` }, "intake"));
  if (kind === 0) return e; // still running
  const verdict = kind < 3 ? "FAILED" : kind < 5 ? "NOT_PROVEN" : "VERIFIED", pr = kind >= 5 ? `https://github.com/${repo}/pull/${(n % 9000) + 1}` : null;
  if (pr) e.push(ev(e.length, 400, "pr.opened", { url: pr, draft: false }));
  e.push(ev(e.length, 500, "receipt.sealed", { verdict, signed: false, receipt_sha256: "c".repeat(64), path: null, not_proven: [] }, "seal"));
  e.push(ev(e.length, 600, "run.completed", { verdict, not_proven: verdict === "NOT_PROVEN" ? ["a check did not run"] : [], ...(pr ? { pr_url: pr } : {}), cost_usd: 0.5, wall_s: 600 }));
  return e;
}

/** Every list, count and search a screen asks for, with the parameters the screen sends. {repo}, {q}, {from} and {to} are filled per call. An address that
 *  answers 403, 404 or 409 on this Hub (a switch that is off, no copy of the repository) stays in the list and says so beside its times. */
export const READS = [
  "/v1/work?state=all", "/v1/work?state=all&limit=1", "/v1/work?state=running&limit=1", "/v1/work?state=all&q={q}", "/v1/work?state=all&repo={repo}", "/v1/work/counts?by=repo",
  "/v1/runs", "/v1/runs?q={q}", "/v1/needs", "/v1/queue/items", "/v1/queue/items?handed_to=me", "/v1/queue/stats", "/v1/fleet/summary", "/v1/runners", "/v1/repos",
  "/v1/programs", "/v1/proposals", "/v1/jobs", "/v1/wide", "/v1/holes", "/v1/holes/groups", "/v1/knowledge/facts", "/v1/knowledge/facts?q={q}", "/v1/org/people",
  "/v1/org/tokens", "/v1/org/invites", "/v1/orgs", "/v1/audit/records", "/v1/montrics", "/v1/montrics/split", "/v1/montrics/levels", "/v1/montrics/stages",
  "/v1/montrics/model-rates", "/v1/montrics/accepted-cost?from={from}&to={to}", "/v1/views?page=work", "/v1/learning?repo={repo}", "/v1/looks?kind=finding",
  "/v1/estate", "/v1/book?repo={repo}", "/v1/stations", "/v1/envs", "/v1/backlog?repo={repo}", "/v1/unreadable", "/v1/expected", "/v1/footprints",
  "/v1/teams/pools", "/v1/grants", "/v1/numbers", "/v1/switches", "/v1/talk/threads", "/v1/tools", "/v1/events/out", "/v1/ship/history?repo={repo}",
  "/v1/ship/services", "/v1/pr-state", "/v1/edge?repo={repo}", "/v1/stop",
];

export async function load(args: { scratch: string; postgres: string | null }) {
  const hub = await standInHub(args, SIZE);
  const ingest = (await import("../../packages/control-plane/src/server/ingest.ts")).ingest;
  const { openDb } = await import("../../packages/control-plane/src/db/migrate.ts");
  const dbPath = args.postgres ?? `${hub.dir}/control.db`;
  const seedBegan = performance.now();
  const repos = hub.orgs.flatMap((o) => o.repos), now = Date.now();
  // queued work first, through the route, so the queue, the audit list and the work index hold what a real Hub holds
  const starters = hub.orgs.map((o) => o.people.filter((p) => p.role === "admin" || p.role === "operator"));
  for (let i = 0; i < repos.length * 4; i++) {
    const repo = repos[i % repos.length]!, o = i % repos.length % SIZE.orgs, who = starters[o]![i % starters[o]!.length]!;
    await hub.call("POST", "/v1/start", who.token, { target: `add a health check ${i} to ${repo}`, repo, request_id: crypto.randomUUID() });
  }
  const { db, sqlite } = openDb(dbPath);
  let refused = 0;
  for (let n = 0; n < RUNS; n++) {
    const repo = repos[n % repos.length]!, run = `load-${n}`, end = now - Math.floor((n / RUNS) * 90 * DAY);
    const r = ingest(db, { source: `src-${n % repos.length}`, run_id: run, events: eventsOf(run, repo, n, end) });
    if (r.status !== 200) refused++;
  }
  sqlite.close();
  hub.close();
  const seeded_s = Math.round((performance.now() - seedBegan) / 1000);

  // the Hub itself, in its own process, asked over its port
  const port = 20_000 + (process.pid % 20_000);
  const server = Bun.spawn([process.execPath, `${import.meta.dir}/../../packages/control-plane/src/server/serve.ts`], {
    cwd: hub.dir, env: { ...process.env, PORT: String(port), LOKI_CONTROL_DB: dbPath, LOKI_CONTROL_TOKEN: hub.owner, LOKI_QUEUE: "control" }, stdout: "ignore", stderr: Bun.file(`${hub.dir}/server.log`),
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    const ask = async (path: string, token: string, init?: { method: string; body: unknown }): Promise<{ status: number; ms: number }> => {
      const began = performance.now();
      const r = await realFetch(`${base}${path}`, { method: init?.method ?? "GET", headers: { authorization: `Bearer ${token}`, ...(init ? { "content-type": "application/json" } : {}) }, ...(init ? { body: JSON.stringify(init.body) } : {}) });
      await r.arrayBuffer();
      return { status: r.status, ms: performance.now() - began };
    };
    for (let i = 0; ; i++) {
      try { await realFetch(`${base}/health`); break; } catch { if (i > 1200) throw new Error("the Hub did not answer in 10 minutes"); await Bun.sleep(500); }
    }
    const people: Person[] = hub.orgs.flatMap((o) => o.people);
    // who reads: the owner, then people of each role across organisations
    const readers = [hub.owner, ...Array.from({ length: READERS - 1 }, (_, i) => people[(i * 11) % people.length]!.token)];
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const fill = (p: string, i: number) => p.replace("{q}", "health").replace("{repo}", encodeURIComponent(repos[i % repos.length]!)).replace("{from}", day(now - 30 * DAY)).replace("{to}", day(now));
    const statuses: Record<string, Set<number>> = {};
    const seen = (path: string, status: number) => (statuses[path] ??= new Set()).add(status);

    const quiet: Record<string, number[]> = {};
    for (let round = 0; round < ROUNDS; round++) {
      for (const [i, path] of READS.entries()) {
        const r = await ask(fill(path, i + round), hub.owner);
        seen(path, r.status);
        (quiet[path] ??= []).push(r.ms);
      }
    }

    const busy: Record<string, number[]> = {}, writes: number[] = [];
    const until = performance.now() + SECONDS * 1000;
    let written = 0, writeErrors = 0;
    // each worker reports a run about once a second, as a runner does
    const writer = async (w: number) => {
      while (performance.now() < until) {
        const n = RUNS + written++, repo = repos[n % repos.length]!, run = `load-live-${n}`;
        const r = await ask("/v1/ingest", hub.owner, { method: "POST", body: { source: `src-${n % repos.length}`, run_id: run, events: eventsOf(run, repo, n, Date.now()) } });
        writes.push(r.ms);
        if (r.status !== 200) writeErrors++;
        await Bun.sleep(Math.max(0, 1000 - r.ms) + (w % 7));
      }
    };
    const reader = async (i: number) => {
      for (let k = i * 7; performance.now() < until; k++) {
        const path = READS[k % READS.length]!, r = await ask(fill(path, k), readers[i]!);
        if (i === 0) seen(path, r.status); // only the owner's answers say whether an address works; others may be refused
        (busy[path] ??= []).push(r.ms);
      }
    };
    await Promise.all([...Array.from({ length: WRITERS }, (_, w) => writer(w)), ...Array.from({ length: READERS }, (_, i) => reader(i))]);
    return {
      store: args.postgres ? "postgres" : "sqlite", size: { ...SIZE, runs: RUNS, readers: READERS, writers: WRITERS, seconds: SECONDS }, seeded_s, refused,
      writes: { ...spread(writes), errors: writeErrors },
      reads: READS.map((path) => ({ path, status: [...(statuses[path] ?? [])].join(","), quiet: spread(quiet[path] ?? []), busy: spread(busy[path] ?? []) })),
      dir: hub.dir,
    };
  } finally {
    server.kill();
    await server.exited;
  }
}

if (import.meta.main) {
  console.log(JSON.stringify(await load(argsOf(process.argv.slice(2))), null, 1));
  process.exit(0);
}
