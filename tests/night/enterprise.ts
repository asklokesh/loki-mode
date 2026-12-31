// The large rehearsal: 100 users, 24 organisations and 300 repositories through the real Hub routes, with stand-ins for every outside system
// (the stand-in Hub of scenarios.ts). Each repository gets one request from a person, workers finish them, everybody reads their lists, and
// everybody probes what is not theirs. Timings are reported and judged by nobody here.
// New file: scenarios.ts is the catalogue of failures; this is the same Hub under many people at once.
//
// Run by hand only:  HOME=$(mktemp -d) bun tests/night/enterprise.ts <scratch dir> [--postgres <url on this machine, database name starting with night>]
import "../min/fixtures/home-guard.ts";
import { argsOf, standInHub, type Answer, type Org, type Person } from "./scenarios.ts";

const SIZE = { orgs: 24, users: 100, repos: 300 };
const READS = ["/v1/whoami", "/v1/work", "/v1/runs", "/v1/needs", "/v1/queue/items"];

const spread = (ms: number[]) => {
  const s = [...ms].sort((a, b) => a - b), at = (q: number) => (s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]! * 10) / 10 : null);
  return { calls: s.length, p50_ms: at(0.5), p95_ms: at(0.95), max_ms: at(1) };
};

export async function rehearse(args: { scratch: string; postgres: string | null }) {
  const hub = await standInHub(args, SIZE);
  const failures: string[] = [], times: Record<string, number[]> = {};
  const note = (name: string, r: Answer) => { (times[name] ??= []).push(r.ms); return r; };
  const expect = (ok: boolean, what: string) => { if (!ok) failures.push(what); };
  const foreign = (org: Org, text: string) => (text.match(/night-o\d\d\/svc-\d{3}/g) ?? []).find((r) => !r.startsWith(`${org.id}/`));
  const everybody: [Org, Person][] = hub.orgs.flatMap((o) => o.people.map((p): [Org, Person] => [o, p]));
  const starters = (o: Org) => o.people.filter((p) => p.role === "admin" || p.role === "operator");

  // 1. one request for each repository, by a person who may start work there, all at once
  const items = new Map<string, string>();
  await Promise.all(hub.orgs.flatMap((o) => o.repos.map(async (repo, i) => {
    const who = starters(o)[i % starters(o).length]!;
    const r = note("POST /v1/start", await hub.call("POST", "/v1/start", who.token, { target: `add a health check to ${repo}`, repo, request_id: crypto.randomUUID() }));
    if (r.status === 200 && r.body.item_id) items.set(repo, r.body.item_id);
    else failures.push(`start in ${repo} by a ${who.role} answered ${r.status}`);
  })));

  // 2. who may not start, does not: in their own organisation without the right, and in another organisation with it
  await Promise.all(everybody.map(async ([o, p]) => {
    const may = p.role === "admin" || p.role === "operator";
    const other = hub.orgs[(hub.orgs.indexOf(o) + 1) % hub.orgs.length]!;
    const repo = (may ? other : o).repos[0]!;
    const r = note("POST /v1/start (refused)", await hub.call("POST", "/v1/start", p.token, { target: "add a second health check", repo, request_id: crypto.randomUUID() }));
    expect(r.status >= 400 && r.status < 500, `start in ${repo} by a ${p.role} of ${o.id} answered ${r.status}`);
  }));

  // 3. each organisation's workers, one item at a time in each (the queue's own limits stay as they are)
  let delivered = 0;
  for (const o of hub.orgs) {
    try { delivered += await hub.worker.drain(o); }
    catch (e) { failures.push(`workers of ${o.id}: ${(e as Error).message.slice(0, 200)}`); }
  }

  // 4. everybody reads their lists at once, and nothing of another organisation is in them
  await Promise.all(everybody.flatMap(([o, p]) => READS.map(async (path) => {
    const r = note(`GET ${path}`, await hub.call("GET", path, p.token));
    expect(r.status === 200, `${path} for a ${p.role} of ${o.id} answered ${r.status}`);
    const seen = foreign(o, r.text);
    expect(!seen, `${path} for ${p.id} of ${o.id} names ${seen}`);
  })));

  // 5. everybody asks for another organisation's item by its address
  await Promise.all(everybody.map(async ([o, p]) => {
    const other = hub.orgs[(hub.orgs.indexOf(o) + 1) % hub.orgs.length]!, id = items.get(other.repos[0]!);
    if (!id) return;
    const r = note("GET another organisation's item", await hub.call("GET", `/v1/queue/items/${id}`, p.token));
    expect(r.status === 403 || r.status === 404, `${p.id} of ${o.id} read an item of ${other.id}: ${r.status}`);
  }));

  // 6. what ended, and what the code host was asked for
  let done = 0;
  for (const id of items.values()) if ((await hub.item(id)).state === "done") done++;
  const effects = hub.host.count();
  expect(done === SIZE.repos, `${done} of ${SIZE.repos} requests ended done`);
  expect(effects.made === SIZE.repos && effects.duplicates === 0, `${effects.made} pull requests for ${SIZE.repos} requests, ${effects.duplicates} of them repeats`);
  expect(hub.outbound.length === 0, `something tried to reach ${hub.outbound.slice(0, 3).join(", ")}`);
  hub.close();
  return {
    size: SIZE, requests: items.size, delivered, done, duplicate_effects: effects.duplicates,
    timings: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, spread(v)])),
    failures: failures.length, first_failures: failures.slice(0, 40), outbound_attempts: hub.outbound, store: args.postgres ? "postgres" : "sqlite", dir: hub.dir,
  };
}

if (import.meta.main) {
  const out = await rehearse(argsOf(process.argv.slice(2)));
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.failures ? 1 : 0);
}
