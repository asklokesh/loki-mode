import "./home-guard.ts";
// Recurring jobs (lines in the code): the trigger conformance list on both triggers with a local stand-in sender, the refusals of parseLine,
// and the move of a schedules.json (a run entry, a status entry, a disabled entry). Everything is local; no network.
// Usage: HOME=<throwaway> bun tests/min/fixtures/lines.ts <repo root> <work dir> [--write-results]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(process.argv[2] ?? process.cwd());
const W = resolve(process.argv[3] ?? ".");
mkdirSync(W, { recursive: true });
const L = (f: string): string => join(ROOT, "loki-ts/src", f);
const { scheduleTrigger, lastDue, periodMs, cronOf } = await import(L("lines/schedule.ts"));
const { webhookTrigger } = await import(L("lines/webhook.ts"));
const { alertmanagerTrigger, ALERT_DATA_MAX } = await import(L("lines/alertmanager.ts"));
const { closingCheck } = await import(L("ship/after_deploy.ts"));
const { triggerConformance } = await import(L("lines/conformance.ts"));
const { parseLine, readLines, moveSchedules, oldFacts, oldRead, oldWaits } = await import(L("lines/line_file.ts"));
const { trigger } = await import(L("lines/trigger.ts"));
const { webhookHeaders } = await import(L("util/notify.ts"));

let bad = 0;
const check = (okv: boolean, say: string): void => { console.log(`${okv ? "PASS" : "FAIL"} ${say}`); if (!okv) bad++; };

// A local stand-in sender: it signs with the same signer the notices use, at one fixed second.
const SECRET = "stand-in-secret-value-A", OTHER = "stand-in-secret-value-B";
const sec = Math.floor(Date.now() / 1000);
const req = (secret: string) => (id: string, body: string): Request => new Request("http://stand-in.localhost/fire", { method: "POST", headers: webhookHeaders(secret, id, body, sec), body });
const standIn = { url: "http://stand-in.localhost/fire", signed: req(SECRET), signedByStranger: req(OTHER), secrets: [SECRET, OTHER], weekStart: "2027-03-01T00:00:00Z" };

// The alert stand-in presents a bearer token and posts bodies in the open format.
const AM_TOKEN = "stand-in-alert-token-A", AM_OTHER = "stand-in-alert-token-B";
const amBody = (o: { group?: string; status?: string; at?: string; note?: string; n?: number } = {}): string => JSON.stringify({ version: "4", groupKey: o.group ?? "{}:{alertname=\"HighErrors\"}", status: o.status ?? "firing", receiver: "loki", commonLabels: { alertname: "HighErrors", ...(o.note ? { note: o.note } : {}) }, commonAnnotations: { summary: "Errors are up", ...(o.note ? { description: o.note } : {}) }, alerts: Array.from({ length: o.n ?? 1 }, (_, i) => ({ status: o.status ?? "firing", labels: { alertname: "HighErrors", pod: `p${i}` }, annotations: {}, startsAt: o.at ?? "2027-03-01T10:00:00Z", fingerprint: `f${i}` })) });
const amReq = (token: string) => (id: string, body: string): Request => new Request("http://stand-in.localhost/fire", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
const amStandIn = { url: "http://stand-in.localhost/fire", signed: amReq(AM_TOKEN), signedByStranger: amReq(AM_OTHER), secrets: [AM_TOKEN, AM_OTHER], open: { firing: amBody(), again: amBody({ at: "2027-03-01T10:00:00Z", n: 3 }), resolved: amBody({ status: "resolved" }), planted: (t: string) => amBody({ note: t }) } };

const results: Record<string, string[]> = {};
results["schedule"] = await triggerConformance(scheduleTrigger("*/7 9-17 * * 1-5", "utc"), standIn);
results["webhook"] = await triggerConformance(webhookTrigger(["stand-in-sender"], (n) => (n === "stand-in-sender" ? SECRET : null), "a-job"), standIn);
results["alertmanager"] = await triggerConformance(alertmanagerTrigger(["stand-in-alerts"], (n) => (n === "stand-in-alerts" ? AM_TOKEN : null), "a-job"), amStandIn);
for (const [k, v] of Object.entries(results)) check(v.length === 0, `conformance of the ${k} trigger passes${v.length ? `: ${v.join("; ")}` : ""}`);

const t = scheduleTrigger("0 9 * * 1-5", "utc");
check(t.next?.("2027-03-05T09:00:00Z") === "2027-03-08T09:00:00Z", "a weekday nine o'clock skips the weekend");
const d = lastDue(scheduleTrigger("*/30 * * * *", "utc"), "2027-03-01T00:00:00Z", "2027-03-01T02:10:00Z");
check(d?.due === "2027-03-01T02:00:00Z" && d.missed === 3, "lastDue returns the newest due time and counts the older ones");
check(periodMs(scheduleTrigger("*/30 * * * *", "utc"), "2027-03-01T00:00:00Z") === 1800000, "periodMs is the time between two due times");
check(scheduleTrigger("0 0 30 2 *", "utc").next?.("2027-01-01T00:00:00Z") === null, "a date that never exists gives no due time");
check(trigger({ kind: "webhook", senders: ["x"] }) !== null, "the factory knows both kinds");

const amT = alertmanagerTrigger(["stand-in-alerts"], (n) => (n === "stand-in-alerts" ? AM_TOKEN : null), "a-job");
const amBig = await amT.accept!(amReq(AM_TOKEN)("x", amBody({ note: "x".repeat(50000) })));
check(amBig.ok && amBig.value?.data !== null && (amBig.value?.data?.length ?? 0) <= ALERT_DATA_MAX, "a very long alert is cut to the data limit");
check(trigger({ kind: "alertmanager", senders: ["x"] })?.kind === "alertmanager", "the factory knows the alert kind");

const good = { version: 1, name: "nightly", when: { kind: "schedule", cron: "0 2 * * *" }, what: "owner/repo#12", where: ".", leave: { actions: [] }, owner: "ana", stand_in: "ben" };
check(parseLine(JSON.stringify(good), "nightly.json").ok === true, "a whole job file reads");
const no = (o: Record<string, unknown>, file = "nightly.json"): boolean => parseLine(JSON.stringify({ ...good, ...o }), file).ok === false;
check(no({ name: "Bad Name" }, "Bad Name.json"), "a bad name is refused");
check(no({ name: "other" }), "a name that is not the file name is refused");
const amFile = no({ when: { kind: "alertmanager" } });
check(amFile && /names no sender/.test((parseLine(JSON.stringify({ ...good, when: { kind: "alertmanager" } }), "nightly.json") as { why: string }).why), "an alert job that names no sender is refused in plain words");
check(parseLine(JSON.stringify({ ...good, when: { kind: "alertmanager", senders: ["s"] } }), "nightly.json").ok === true, "an alert job with a sender reads");

const day = { live_at: "2027-03-01T00:00:00Z", window_h: 24, fired_since: 0, before: 5, after: 2, count_read: true };
const say = (o: Record<string, unknown>) => closingCheck({ ...day, now: "2027-03-02T00:00:01Z", ...o });
check(say({ fired_since: 2, now: "2027-03-01T05:00:00Z" }).say === "Still happening: the alert came 2 times since the fix went live.", "a problem that came again is still happening, inside the window too");
check(say({ now: "2027-03-01T05:00:00Z" }).state === "live" && say({ now: "2027-03-01T05:00:00Z" }).say === "The fix is live. Watching until 2027-03-02 00:00 UTC.", "inside the window the fix is live");
check(say({ after: null }).state === "cannot_tell" && say({ after: null }).say === "Cannot tell: the error count could not be read.", "a count that could not be read is cannot tell, never zero");
check(say({ before: 5, after: 5 }).say === "Still happening: 5 errors before the fix, 5 after.", "errors not below the count before are still happening");
check(say({}).state === "stopped" && say({}).say === "The alert stopped: it did not come again in 24 hours. 2 errors still counted, 5 before the fix.", "a stop with errors left says the errors that are left");
check(say({ after: 0 }).say === "Stopped: not seen again in 24 hours (5 errors before, 0 after).", "no errors left is stopped");
check(say({ count_read: false, before: null, after: null }).state === "cannot_tell", "with no count, no further alert is insufficient to declare recovery");
check(no({ owner: "" }) && no({ stand_in: "" }), "a missing owner or stand-in without moved_from is refused");
check(parseLine(JSON.stringify({ ...good, owner: "", stand_in: "", moved_from: "schedules.json:x" }), "nightly.json").ok === true, "an empty owner is allowed with moved_from");
check(no({ what: "--dangerous" }), "a leading dash in what is refused");
check(no({ what: "" }), "an empty what is refused");
check(no({ when: { kind: "schedule", cron: "61 * * * *" } }), "a cron out of range is refused");

const repo = join(W, "repo");
mkdirSync(join(repo, ".loki/triggers"), { recursive: true });
mkdirSync(join(repo, "loki/jobs"), { recursive: true });
writeFileSync(join(repo, "loki/jobs/taken.json"), "{}");
writeFileSync(join(repo, ".loki/triggers/schedules.json"), JSON.stringify([
  { name: "Nightly Fix", cron_expr: "0 2 * * *", action: "run", args: ["owner/repo#7"], enabled: true, last_run: null },
  { name: "report", cron_expr: "0 9 * * 1-5", action: "status", args: [], enabled: true, last_run: null },
  { name: "paused one", cron_expr: "*/30 * * * *", action: "run 42", args: [], enabled: false, last_run: null },
  { name: "bare", cron_expr: "0 5 * * *", action: "run", args: ["31"], enabled: true, last_run: null },
  { name: "nightly fix", cron_expr: "0 6 * * *", action: "run", args: ["owner/repo#9"], enabled: true, last_run: null },
  { name: "taken", cron_expr: "0 1 * * *", action: "run", args: ["owner/repo#8"], enabled: true, last_run: null },
]));
check(oldWaits(repo), "a folder with old schedules says they wait to be moved");
const m = moveSchedules(repo);
const why = (n: string): string => m.skipped.find((s: { name: string; why: string }) => s.name === n)?.why ?? "";
check(m.moved.join(",") === "nightly-fix,nightly-fix-2,taken-2", `two old schedules with one short name become two jobs (${m.moved.join(",")})`);
check(why("report") === "it printed a report and started no work", "a status entry is skipped with its reason");
check(readFileSync(join(repo, "loki/jobs/taken.json"), "utf8") === "{}", "an existing job file is never overwritten");
check(why("bare") !== "" && why("paused one") !== "", `a bare number where nothing says the repository is left out, not guessed (${why("bare")})`);
check(existsSync(join(repo, ".loki/triggers/schedules.json.moved")) && !oldWaits(repo), "the old file is renamed schedules.json.moved");
const f = oldFacts(repo);
check(f.left.length === 3 && f.disabled.join() === "schedules.json:paused one", `what was left out and what was disabled before are kept for the card (${JSON.stringify(f)})`);
oldRead(repo);
check(oldFacts(repo).left.length === 0 && oldFacts(repo).disabled.length === 1, "once read, what was left out is not said again");
const r = readLines(repo);
check(r.lines.length === 3 && r.bad.length === 1 && r.lines.find((x: { line: { name: string } }) => x.line.name === "nightly-fix")?.line.moved_from === "schedules.json:Nightly Fix", "the moved jobs read back; the planted bad file is listed with its reason");
check(/version/.test(r.bad[0].why), `a file that cannot be read names the field (${r.bad[0].why})`);
const git = join(W, "with-remote");
mkdirSync(join(git, ".loki/triggers"), { recursive: true });
execFileSync("git", ["init", "-q", git]); execFileSync("git", ["-C", git, "remote", "add", "origin", "https://github.com/acme/api.git"]);
writeFileSync(join(git, ".loki/triggers/schedules.json"), JSON.stringify([{ name: "bare", cron_expr: "0 5 * * *", action: "run", args: ["31"], enabled: true, last_run: null }]));
moveSchedules(git);
check(readLines(git).lines[0]?.line.what === "acme/api#31", `a bare number becomes the issue of this repository, so the job does the same work (${readLines(git).lines[0]?.line.what})`);

check(cronOf("every day at 02:00") === "0 2 * * *" && cronOf("every 30 minutes") === "*/30 * * * *" && cronOf("now and then") === null, "a time in plain words becomes a schedule, and words it does not know do not");
check(scheduleTrigger("*/30 * * * *", "local").describe().startsWith("every 30 minutes"), `a schedule is said in plain words (${scheduleTrigger("*/30 * * * *", "local").describe()})`);
const nokey = await webhookTrigger(["a"], () => "", "a-job").accept!(new Request("http://x.localhost/fire", { method: "POST", headers: webhookHeaders("", "m1", "{}", sec), body: "{}" }));
check(nokey.ok === false, "a sender whose secret is empty is refused");
// a time that the clocks skip in spring: 02:30 on the day the United States move ahead
const tz = process.env.TZ; process.env.TZ = "America/New_York";
check(scheduleTrigger("30 2 * * *", "local").next?.("2027-03-14T06:00:00Z") === "2027-03-14T07:30:00Z", `a time the clocks skip starts an hour later, not a day later (${scheduleTrigger("30 2 * * *", "local").next?.("2027-03-14T06:00:00Z")})`);
if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;

if (process.argv.includes("--write-results")) {
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const base = { contract: "trigger", default: false, stand_in: false, secret_names: [], mark: "stand-in", checked_at: at, loki_version: readFileSync(join(ROOT, "VERSION"), "utf8").trim(), failed: [], removable: false, remove_instead: "A job names what starts it in its file; change the file." };
  const files: Record<string, unknown> = {
    schedule: { ...base, adapter: "schedule", title: "A schedule", can: ["Starts a job at the times a five-field cron names (star, list, range, step), on this machine's clock or in UTC.", "Names the next due time, the newest one that passed and the time between two."], cannot: [{ call: "accept", why: "A schedule starts work by the clock; it takes no call from outside." }], key_where: "A schedule needs no key.", against: "a local stand-in: one week of minutes walked through next in UTC" },
    webhook: { ...base, adapter: "webhook", title: "A signed web call", can: ["Starts a job when a call signed with the Standard Webhooks headers comes from a sender the job names.", "Keeps the body as data; nothing in it picks a job, a time or a sender."], cannot: [{ call: "next", why: "A web call has no due time; it comes when its sender sends it." }], key_where: "Each sender is the name of a secret held where the Hub keeps its secrets; the file holds the name, never the value.", against: "a local stand-in sender that signs with the notice signer of loki-ts/src/util/notify.ts" },
    alertmanager: { ...base, adapter: "alertmanager", title: "An alert from your monitoring", can: ["Starts a job when an alert in the open Alertmanager webhook format comes from a sender the job names, proven by a bearer token or the Standard Webhooks headers.", "Counts the same problem coming again as one problem, and starts nothing for a resolved call.", "Keeps every label and note as data; nothing in them picks a job, a time, a key or a sender."], cannot: [{ call: "next", why: "An alert has no due time; it comes when its sender sends it." }], key_where: "Each sender is the name of a secret held where the Hub keeps its secrets; the file holds the name, never the value.", against: "a local stand-in alert sender that presents a bearer token and posts bodies in the open Alertmanager webhook format" },
  };
  for (const [k, v] of Object.entries(files)) {
    if (results[k]?.length) { check(false, `no result file for ${k}: the list did not pass`); continue; }
    const o = v as Record<string, unknown>;
    const had = JSON.parse(readFileSync(join(ROOT, "providers/conformance/trigger", `${k}.json`), "utf8")) as Record<string, unknown>;
    writeFileSync(join(ROOT, "providers/conformance/trigger", `${k}.json`), `${JSON.stringify({ contract: o["contract"], adapter: o["adapter"], title: o["title"], default: false, stand_in: false, can: o["can"], cannot: o["cannot"], key_where: o["key_where"], secret_names: [], mark: "stand-in", against: o["against"], checked_at: at, loki_version: o["loki_version"], failed: [], removable: false, remove_instead: o["remove_instead"], permissions: had["permissions"], on_failure: had["on_failure"], resumes: had["resumes"], stops: had["stops"] }, null, 2)}\n`);
  }
}
// Needs you: a job that was turned on and whose leave has ended has a card. A real Hub over a folder of this run, no network.
{
  const repo = join(W, "ended-repo");
  mkdirSync(join(repo, "loki/jobs"), { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start"]);
  writeFileSync(join(repo, "loki/jobs/ended.json"), JSON.stringify({ version: 1, name: "ended", when: { kind: "schedule", cron: "0 * * * *", zone: "utc" }, what: "do the chores", where: ".", leave: { actions: [], until: "2020-01-31" }, owner: "ann", stand_in: "bob" }));
  const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
  const hub = createApp({ dbPath: join(W, "ended-hub.db"), token: "owner-token", tenancy: true, owner: "me", repoDir: repo, startBin: "loki", spawnImpl: async () => ({ pid: 4242 }), answerDir: join(W, "ended-answers") }) as any;
  const call = async (method: string, path: string, body?: string): Promise<any> => (await hub.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: "Bearer owner-token", "content-type": "application/json" }, ...(body === undefined ? {} : { body }) }), { requestIP: () => ({ address: "127.0.0.1" }) })).json();
  await call("POST", "/v1/jobs/read", "{}");
  const job = (await call("GET", "/v1/jobs")).jobs.find((j: any) => j.name === "ended");
  await call("POST", `/v1/jobs/${job?.id}/on`, JSON.stringify({ sha256: job?.sha256 }));
  const card = (await call("GET", "/v1/needs")).items.find((n: any) => n.id === `job:${job?.id}`);
  check(!!card && /ended on 2020-01-31/.test(card.why) && card.actions.map((x: any) => x.id).join() === "off", `a job whose leave ended has a card that says why and can turn it off (${JSON.stringify(card)?.slice(0, 300)})`);
  await call("POST", `/v1/jobs/${job?.id}/off`, "{}");
  check(!(await call("GET", "/v1/needs")).items.some((n: any) => n.id === `job:${job?.id}`), "a job a person turned off has no such card");
  hub.close?.();
}
console.log(bad === 0 ? "all ok" : `${bad} bad`);
process.exit(bad === 0 ? 0 : 1);
