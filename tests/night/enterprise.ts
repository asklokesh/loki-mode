// The large rehearsal: 100 users, 24 organisations and 300 repositories through the real Hub routes, with stand-ins for every outside system
// (the stand-in Hub of scenarios.ts). Teams overlap and hold some people to them, some organisations have workers enrolled in one region, one
// request is sent twice and one access change is saved twice at once, and after the requests are taken some people are removed or lowered and
// some repositories disconnected. It counts repositories discovered, attempted, executed and completed apart, and says how many ran for real.
// Timings are reported and judged by nobody here.
// New file: scenarios.ts is the catalogue of failures; this is the same Hub under many people at once.
//
// Run by hand:  HOME=$(mktemp -d) bun tests/night/enterprise.ts [scratch dir, else HOME] [--postgres <url on this machine, database name starting with night>]
// The gate runs it small (tests/min/safe-at-scale.sh).
import "../min/fixtures/home-guard.ts";
import { argsOf, standInHub, type Answer, type Hub, type Org, type Person } from "./scenarios.ts";

const SIZE = { orgs: 24, users: 100, repos: 300 };
const READS = ["/v1/whoami", "/v1/work", "/v1/runs", "/v1/needs", "/v1/queue/items"];
const LISTS = new Set(["/v1/work", "/v1/runs", "/v1/queue/items"]);
const PHASES = ["discovery", "access set", "refusals", "requests", "conflicting writes", "lost permissions", "region limits", "workers", "reads", "outcome"];
// what a run of this cannot show: each needs a real account or a real company
const OPEN = [
  "no agent or model ran: the workers are stand-ins in this process",
  "no checkout was made and no pull request was opened on a real code host",
  "nobody signed in through a company's identity provider",
  "no second machine or real region: the regional workers are tokens in this process",
];

const spread = (ms: number[]) => {
  const s = [...ms].sort((a, b) => a - b), at = (q: number) => (s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]! * 10) / 10 : null);
  return { calls: s.length, p50_ms: at(0.5), p95_ms: at(0.95), max_ms: at(1) };
};

type Lost = "person removed" | "role lowered" | "repository disconnected";
/** What happens to an organisation, by its place in the list. */
const CASES = ["regional", "person removed", "repository disconnected", "role lowered"] as const;
/** Two teams of one organisation that share repositories: core is the first two thirds, ops all but the first third. */
const teamsOf = (o: Org) => ({ core: o.repos.slice(0, Math.ceil((o.repos.length * 2) / 3)), ops: o.repos.slice(Math.floor(o.repos.length / 3)) });

export async function rehearse(args: { scratch: string; postgres: string | null }, size = SIZE, o: { workers?: boolean } = {}) {
  const failures: string[] = [], times: Record<string, number[]> = {}, checked: string[] = [];
  const discovered = new Set<string>(), attempted = new Set<string>(), executed = new Set<string>(), completed = new Set<string>();
  const items = new Map<string, string>(), lost = new Map<string, Lost>();
  const changes = { teams: 0, members_held: 0, regional_organisations: 0, people_removed: 0, roles_lowered: 0, repositories_disconnected: 0, conflicting_writes_refused: 0 };
  let hub: Hub | null = null, duplicates: number | null = null;
  const note = (name: string, r: Answer) => { (times[name] ??= []).push(r.ms); return r; };
  const expect = (ok: boolean, what: string) => { if (!ok) failures.push(what); };

  const run = async (hub: Hub) => {
    const call = async (name: string, method: string, path: string, token: string, body?: unknown) => note(name, await hub.call(method, path, token, body));
    const start = (name: string, who: Person, repo: string, target: string, request_id: string = crypto.randomUUID()) =>
      call(name, "POST", "/v1/start", who.token, { target, repo, request_id });
    const everybody: [Org, Person][] = hub.orgs.flatMap((g) => g.people.map((p): [Org, Person] => [g, p]));
    const one = (g: Org, role: Person["role"]) => g.people.find((p) => p.role === role)!;
    const caseOf = (g: Org) => CASES[hub.orgs.indexOf(g) % CASES.length]!;
    const next = (g: Org) => hub.orgs[(hub.orgs.indexOf(g) + 1) % hub.orgs.length]!;
    const removed = new Set<string>(), holds = new Map<string, Set<string>>(), regional = new Map<string, { worker: string; repos: Set<string> }>();

    // 0. what the Hub lists
    for (const g of (await hub.must("GET", "/v1/orgs", hub.owner)).body.orgs as { id: string; repos: string[] }[])
      if (g.id.startsWith("night-")) for (const r of g.repos) discovered.add(r);
    expect(discovered.size === size.repos, `the Hub lists ${discovered.size} of ${size.repos} repositories`);
    checked.push("discovery");

    // 1. overlapping teams, the operator held to one and the member to the other, and one region for part of every fourth organisation
    for (const g of hub.orgs) {
      const teams = teamsOf(g);
      for (const [id, repos] of Object.entries(teams)) {
        hub.ten.createTeam(hub.db, { orgId: g.id, id });
        hub.ten.addTeamRepos(hub.db, { orgId: g.id, teamId: id, repos });
        changes.teams++;
      }
      for (const [person, team] of [[one(g, "operator"), "ops"], [one(g, "member"), "core"]] as const) {
        await hub.must("PUT", `/v1/org/members/${person.id}/scope`, one(g, "admin").token, { teams: [team], repos: [] });
        holds.set(person.id, new Set(teams[team]));
        changes.members_held++;
      }
      if (caseOf(g) === "regional") {
        const eu = hub.ten.createToken(hub.db, { orgId: g.id, name: `eu-${g.id}`, role: "worker" });
        const repos = g.repos.slice(0, Math.ceil(g.repos.length / 2));
        await hub.must("POST", "/v1/queue/settings", hub.owner, { org: g.id, regions: [{ region: "eu", workers: [eu.id], repos }] });
        regional.set(g.id, { worker: eu.token, repos: new Set(repos) });
        changes.regional_organisations++;
      }
    }
    await Bun.sleep(5); // a request is newer than the access it was made under
    checked.push("access set");

    // 2. who may not start, does not: without the right, outside their team, or in another organisation
    await Promise.all(everybody.map(async ([g, p]) => {
      const may = p.role === "admin" || p.role === "operator", repo = (may ? next(g) : g).repos[0]!;
      const r = await start("POST /v1/start (refused)", p, repo, "add a second health check");
      expect(r.status >= 400 && r.status < 500, `start in ${repo} by a ${p.role} of ${g.id} answered ${r.status}`);
    }));
    await Promise.all(hub.orgs.map(async (g) => {
      const r = await start("POST /v1/start (refused)", one(g, "operator"), g.repos[0]!, "change a repository of the other team");
      expect(r.status === 403, `an operator of ${g.id} held to ops started work in ${g.repos[0]}: ${r.status}`);
    }));
    checked.push("refusals");

    // 3. one request for each repository, by a person who may start work there, all at once; each organisation's first is sent twice
    const asker = new Map<string, Person>();
    await Promise.all(hub.orgs.flatMap((g) => g.repos.map(async (repo, i) => {
      const starters = g.people.filter((p) => p.role === "admin" || p.role === "operator");
      let who = starters[i % starters.length]!;
      if (who.role === "operator" && !holds.get(who.id)!.has(repo)) who = one(g, "admin");
      asker.set(repo, who);
      attempted.add(repo);
      const id = crypto.randomUUID(), send = () => start("POST /v1/start", who, repo, `add a health check to ${repo}`, id);
      const answers = await Promise.all(i === 0 ? [send(), send()] : [send()]);
      const ids = new Set(answers.filter((r) => r.status === 200 && r.body.item_id).map((r) => r.body.item_id as string));
      if (ids.size === 1) items.set(repo, [...ids][0]!);
      else failures.push(`start in ${repo} by a ${who.role} answered ${answers.map((r) => r.status).join(" and ")} with ${ids.size} items`);
      if (i === 0) {
        const held = (await hub.must("GET", `/v1/queue/items?repo=${encodeURIComponent(repo)}`, hub.owner)).body.total;
        expect(held === 1, `one request sent twice to ${repo} left ${held} items`);
      }
    })));
    checked.push("requests");

    // 4. two changes to one person's access, both made from what was read before: one is saved, the other is told it changed
    await Promise.all(hub.orgs.map(async (g) => {
      const member = one(g, "member"), teams = teamsOf(g), path = `/v1/org/members/${member.id}/scope`, expected = { teams: ["core"], repos: [] };
      const wanted: (keyof typeof teams)[][] = [["ops"], ["core", "ops"]];
      const answers = await Promise.all(wanted.map((t) => call("PUT a member's teams", "PUT", path, one(g, "admin").token, { teams: t, repos: [], expected })));
      const saved = answers.findIndex((r) => r.status === 200), refused = answers.filter((r) => r.status === 409 && r.body.code === "changed").length;
      expect(saved >= 0 && refused === 1, `two changes to ${member.id} at once answered ${answers.map((r) => r.status).join(" and ")}`);
      changes.conflicting_writes_refused += refused;
      if (saved >= 0) holds.set(member.id, new Set(wanted[saved]!.flatMap((t) => teams[t])));
    }));
    checked.push("conflicting writes");

    // 5. after the requests are taken and before a worker asks: a person is removed, a role is lowered, a repository is disconnected
    for (const g of hub.orgs) {
      const what = caseOf(g), admin = one(g, "admin"), operator = one(g, "operator");
      if (what === "regional") continue;
      if (what === "repository disconnected") {
        const repo = g.repos[0]!;
        const r = await call("DELETE a repository", "DELETE", `/v1/orgs/${g.id}/repos?repo=${encodeURIComponent(repo)}`, hub.owner);
        expect(r.status === 200, `disconnecting ${repo} answered ${r.status}`);
        if (r.status !== 200) continue;
        lost.set(repo, what);
        for (const p of g.people) holds.get(p.id)?.delete(repo);
        changes.repositories_disconnected++;
        continue;
      }
      const theirs = g.repos.filter((repo) => asker.get(repo) === operator);
      const r = what === "person removed"
        ? await call("DELETE a member", "DELETE", `/v1/org/members/${operator.id}`, admin.token)
        : await call("PUT a role", "PUT", `/v1/org/members/${operator.id}`, admin.token, { role: "viewer" });
      expect(r.status === 200, `${what}: ${operator.id} of ${g.id} answered ${r.status}`);
      if (r.status !== 200) continue;
      for (const repo of theirs) lost.set(repo, what);
      if (what === "person removed") { removed.add(operator.id); changes.people_removed++; }
      else { operator.role = "viewer"; changes.roles_lowered++; }
      const again = await start("POST /v1/start (refused)", operator, [...holds.get(operator.id)!][0]!, "start after the change");
      expect(again.status === (what === "person removed" ? 401 : 403), `${operator.id} after ${what} could start: ${again.status}`);
    }
    checked.push("lost permissions");

    // 6. a region's repositories go to that region's workers only, and those workers get nothing else
    for (const g of hub.orgs) {
      const r = regional.get(g.id);
      if (!r) continue;
      const inside = g.repos.find((repo) => r.repos.has(repo)), outside = g.repos.find((repo) => !r.repos.has(repo));
      if (inside) expect(!(await hub.worker.lease(g, { repo: inside })), `an ordinary worker of ${g.id} was given ${inside}, which is pinned to a region`);
      if (outside) expect(!(await hub.worker.lease({ ...g, worker: r.worker }, { repo: outside })), `the regional worker of ${g.id} was given ${outside}, outside its region`);
    }
    checked.push("region limits");

    // 7. each organisation's workers, one item at a time in each (the queue's own limits stay as they are)
    let drained = o.workers !== false;
    if (o.workers !== false) for (const g of hub.orgs) {
      const r = regional.get(g.id);
      try {
        if (r) await hub.worker.drain({ ...g, worker: r.worker }, undefined, (repo) => executed.add(repo));
        await hub.worker.drain(g, undefined, (repo) => executed.add(repo));
      } catch (e) { drained = false; failures.push(`workers of ${g.id}: ${(e as Error).message.slice(0, 200)}`); }
    }
    if (drained) checked.push("workers");

    // 8. everybody reads their lists at once: nothing of another organisation is in any of them, and a held person's runs, work and queue name no other
    // team's repository (whoami and needs are checked for other organisations only)
    await Promise.all(everybody.flatMap(([g, p]) => READS.map(async (path) => {
      const r = await call(`GET ${path}`, "GET", path, p.token);
      expect(r.status === (removed.has(p.id) ? 401 : 200), `${path} for ${p.id}, a ${p.role} of ${g.id}, answered ${r.status}`);
      const named: string[] = r.text.match(/night-o\d\d\/svc-\d{3}/g) ?? [], held = holds.get(p.id);
      const foreign = named.find((repo) => !repo.startsWith(`${g.id}/`));
      expect(!foreign, `${path} for ${p.id} of ${g.id} names ${foreign}`);
      const outside = held && LISTS.has(path) ? named.find((repo) => !held.has(repo)) : undefined;
      expect(!outside, `${path} for ${p.id}, held to teams, names ${outside}`);
    })));
    await Promise.all(everybody.map(async ([g, p]) => {
      const other = next(g), id = items.get(other.repos[0]!);
      if (!id) return;
      const r = await call("GET another organisation's item", "GET", `/v1/queue/items/${id}`, p.token);
      expect(removed.has(p.id) ? r.status === 401 : r.status === 403 || r.status === 404, `${p.id} of ${g.id} read an item of ${other.id}: ${r.status}`);
    }));
    checked.push("reads");

    // 9. what ended, and what the code host was asked for
    for (const [repo, id] of items) {
      const item = await hub.item(id), why = lost.get(repo);
      if (item.state === "done") completed.add(repo);
      if (!why) { expect(item.state === "done", `${repo} ended ${item.state}`); continue; }
      expect(item.state !== "done" && !executed.has(repo), `${repo} ran after ${why}`);
      if (why === "person removed") expect(item.state === "cancelled", `${repo}: the removed person's request is ${item.state}`);
      if (why === "role lowered" && o.workers !== false) expect(!!item.held_reason, `${repo}: the lowered person's request is not held`);
    }
    const effects = hub.host.count();
    duplicates = effects.duplicates;
    expect(executed.size > 0, "no repository ran");
    expect(executed.size === completed.size, `${executed.size} repositories ran and ${completed.size} completed`);
    expect(effects.made === completed.size && effects.duplicates === 0, `${effects.made} pull requests for ${completed.size} completed requests, ${effects.duplicates} of them repeats`);
    expect(hub.outbound.length === 0, `something tried to reach ${hub.outbound.slice(0, 3).join(", ")}`);
    checked.push("outcome");
  };

  // a rehearsal that stops part way still says what it counted, and what it did not get to
  try { hub = await standInHub(args, size); await run(hub); }
  catch (e) { failures.push(`stopped after ${checked.at(-1) ?? "nothing"}: ${(e as Error).message.slice(0, 300)}`); }
  finally { hub?.close(); }
  return {
    size, repositories: { // null: never read back, so not known
      discovered: checked.includes("discovery") ? discovered.size : null, attempted: attempted.size, executed: executed.size,
      completed: checked.includes("outcome") ? completed.size : null, ran_for_real: 0,
    },
    // null: the workers or the outcome were not got through, so what was kept from running is not known
    kept_from_running: checked.includes("workers") && checked.includes("outcome") ? Object.fromEntries((["person removed", "role lowered", "repository disconnected"] as const)
      .map((why) => [why, [...lost].filter(([repo, v]) => v === why && !executed.has(repo)).length])) : null,
    changes, duplicate_effects: duplicates,
    timings: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, spread(v)])),
    failures: failures.length, first_failures: failures.slice(0, 40), not_checked: PHASES.filter((p) => !checked.includes(p)), open: OPEN,
    outbound_attempts: hub?.outbound ?? null, store: args.postgres ? "postgres" : "sqlite", dir: hub?.dir ?? null,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2), at = argv.indexOf("--postgres");
  // with no scratch directory named, HOME is it: home-guard.ts has refused a person's own
  const named = argv.some((a, i) => !a.startsWith("--") && (at < 0 || i !== at + 1));
  const out = await rehearse(argsOf(named ? argv : [process.env["HOME"]!, ...argv]));
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.failures ? 1 : 0);
}
