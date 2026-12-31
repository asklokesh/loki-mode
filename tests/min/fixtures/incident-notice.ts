import "./home-guard.ts";
// Driver for tellIncidents (packages/control-plane/src/server/notices.ts) and the repair brief (server/follow.ts), run by tests/min/outcome-metrics.sh
// with a HOME of its own. The channel is a webhook on this machine. Prints "ok <row>" or "bad <row>: why". Usage: bun incident-notice.ts <repo root> <workdir>
import { join } from "node:path";

const [ROOT] = process.argv.slice(2) as [string, string];
for (const k of Object.keys(process.env)) if (/^LOKI_(WEBHOOK|SMTP|SLACK|TEAMS|NOTIFY|CONTROL_URL|CONTROL_PUBLIC)/.test(k)) delete process.env[k];
const cp = (p: string): string => join(ROOT, "packages/control-plane/src", p);
const { createApp } = await import(cp("server/app.ts"));
const { tellIncidents } = await import(cp("server/notices.ts"));
const { deliveryPass, repairBrief } = await import(cp("server/follow.ts"));
const { recordAction } = await import(cp("server/audit.ts"));
const { ensureOwnerTenant } = await import(cp("db/tenancy.ts"));
const schema = await import(cp("db/schema.ts"));

let bad = 0;
const say = (name: string, pass: boolean, got?: unknown): void => {
  if (!pass) bad++;
  console.log(pass ? `ok ${name}` : `bad ${name}: ${JSON.stringify(got)?.slice(0, 600)}`);
};

const { db } = createApp({ dbPath: ":memory:", repoDir: join(ROOT, "no-such-folder") });
db.delete(schema.localRepos).run();
const sql = db.$client, own = ensureOwnerTenant(db, "owner").org;
const got: string[] = [];
const hook = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => { got.push(await req.text()); return new Response("ok"); } });
const env = { LOKI_CONTROL: "", LOKI_NOTIFY_ORDER: "webhook", LOKI_WEBHOOK_URL: `http://127.0.0.1:${hook.port}/x`, LOKI_WEBHOOK_SECRET: "stand-in-secret", LOKI_CONTROL_PUBLIC_URL: "http://127.0.0.1:1" };

const secret = `gh${"p_"}${"a1B2".repeat(9)}`; // shaped like a login, and none
const AT = "2027-03-01T10:00:00.000Z";
const flip = (org: string, state: string): void => {
  sql.query("delete from org_switches where org_id = ? and name = 'signals'").run(org);
  sql.query("insert into org_switches (org_id, name, state, by, at) values (?, 'signals', ?, 'test', ?)").run(org, state, AT);
};
const incident = (id: string, org: string, state: string, cause: unknown): void => {
  sql.query("insert into proposals (id, org_id, repo, title, why, state, at, updated_at, kind, cause) values (?, ?, 'acme/api', ?, ?, ?, ?, ?, 'incident', ?)")
    .run(id, org, `Outside title ${secret}`, `Outside reason ${secret}`, state, AT, AT, JSON.stringify(cause));
  for (const [n, source, at, over] of [[1, "sentry", AT, null], [2, "pager", "2027-03-01T11:00:00.000Z", null], [3, "old", "2027-02-01T00:00:00.000Z", null], [4, "old", "2027-02-02T00:00:00.000Z", "resolved"]] as const)
    sql.query("insert into signals (id, org_id, source, text, count, proposal_id, stand_in, at, key, state) values (?, ?, ?, ?, 1, ?, 0, ?, ?, ?)")
      .run(`${id}-${n}`, org, source, `Outside text ${secret}`, id, at, `${id}-${source}`, over);
};
const one = { change: "4", pr_url: "https://github.com/acme/api/pull/4" };

incident("p1", own, "proposed", { named_by: "deployment", changes: [one] });
flip(own, "off");
await tellIncidents(db, env);
say("I1 with signals off nothing is told", got.length === 0, got);
flip(own, "on");
incident("p2", own, "accepted", { named_by: "deployment", changes: [one] });
await tellIncidents(db, {});
say("I2 with no channel nothing is sent or kept", got.length === 0 && sql.query("select 1 from notice_record").all().length === 0, got);
await deliveryPass(db, { env: { ...process.env, ...env } }); // no repository delivers here
await tellIncidents(db, env);
say("I3 a new incident is told once over two passes, and an accepted one not at all", got.length === 1, got);
say("I4 the notice names repository, signals that still fire, first sight and the deployed change",
  ["Production has a problem", "acme/api", "2 from sentry, pager", "2027-03-01 10:00 UTC", "4 https://github.com/acme/api/pull/4", "http://127.0.0.1:1/#needs"].every((s) => got[0]?.includes(s)), got[0]);
say("I5 no title, reason, signal text or secret is sent", !got.join().includes("Outside") && !got.join().includes(secret), got);

recordAction(sql, { actor: "test", kind: "proposal.again", target: "p1", result: "ok", org: own, detail: "{}" });
await tellIncidents(db, env);
await tellIncidents(db, env);
say("I6 an incident that came back is told once more", got.length === 2 && !!got[1]?.includes("A problem came back after its fix"), got);

incident("p3", own, "proposed", { named_by: "time", changes: [one] });
await tellIncidents(db, env);
say("I7 a cause named by time says Not known", got.length === 3 && !!got[2]?.includes('"Likely cause":"Not known"') && !got[2].includes(one.pr_url), got[2]);

incident("p4", "red", "proposed", { named_by: "deployment", changes: [one] });
flip("red", "on");
await tellIncidents(db, env);
say("I8 another organisation's incident is never told here", got.length === 3 && sql.query("select 1 from notice_record where question_key like 'incident:p4:%'").all().length === 0, got);

incident("p5", own, "proposed", { named_by: "deployment", changes: [one] });
await tellIncidents(db, { ...env, LOKI_WEBHOOK_URL: "http://127.0.0.1:1/x" }); // the channel is down
await tellIncidents(db, env);
say("I10 a notice that was not delivered is not tried again at once", got.length === 3 && sql.query("select 1 from notice_record where question_key like 'incident:p5:%' and outcome <> 'delivered'").all().length === 1, got);
sql.query("update notice_record set at = '2000-01-01T00:00:00.000Z' where question_key like 'incident:p5:%'").run();
await tellIncidents(db, env);
await tellIncidents(db, env);
say("I11 it is sent once the channel is back and the wait is over, and then no more", got.length === 4, got);

// What the Hub shows later is told once to the channel that took the first notice. p2 was never told, so it gets no follow-up.
const touch = (id: string, set: string): void => { sql.query(`update proposals set ${set}, updated_at = ? where id = ?`).run(new Date().toISOString(), id); };
const rejected = `state = 'rejected', decided_at = '${new Date().toISOString()}'`;
touch("p3", rejected);
touch("p2", rejected);
await tellIncidents(db, env);
await tellIncidents(db, env);
say("I12 an incident set aside in the Hub is told once, and only where the first notice arrived", got.length === 5 && !!got[4]?.includes("set aside in the Hub"), got.slice(4));
touch("p5", `well_at = '2030-01-01T00:00:00.000Z', well_say = 'ada confirmed it is well at today.'`);
await tellIncidents(db, env);
await tellIncidents(db, env);
say("I13 an incident confirmed well is told once", got.length === 6 && !!got[5]?.includes("Production is reported well again") && !got.join().includes("Outside"), got.slice(5));

// a decision older than a day stays untold, even when a later signal moves the row
sql.query("delete from notice_record where question_key like 'incident-rejected:p3:%'").run();
touch("p3", "decided_at = '2000-01-01T00:00:00.000Z'");
await tellIncidents(db, env);
say("I14 an old decision is not told as news after a later signal", got.length === 6, got.slice(6));

const sentence = (fails: string): string => `First add a test, where this repository keeps its tests, that fails ${fails} and passes with your fix.`;
for (const live of [true, false]) {
  const brief = repairBrief("acme/api", "4", "Paging", "It failed.", live, "") as string;
  say(`I9 the repair brief asks for the test first (${live ? "live" : "taken back"}), outside the tags`, brief.split("<untrusted-")[0]!.includes(sentence(live ? "on the code as it is live" : "with the change as it went live")), brief);
}

hook.stop(true);
process.exit(bad ? 1 : 0);
