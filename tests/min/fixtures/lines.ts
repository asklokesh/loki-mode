// Lines fixture: the trigger conformance list on both triggers with a local stand-in sender, the refusals of parseLine,
// and the move of a schedules.json (a run entry, a status entry, a disabled entry). Everything is local; no network.
// Usage: HOME=<throwaway> bun tests/min/fixtures/lines.ts <repo root> <work dir> [--write-results]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(process.argv[2] ?? process.cwd());
const W = resolve(process.argv[3] ?? ".");
mkdirSync(W, { recursive: true });
const L = (f: string): string => join(ROOT, "loki-ts/src", f);
const { scheduleTrigger, lastDue, periodMs } = await import(L("lines/schedule.ts"));
const { webhookTrigger } = await import(L("lines/webhook.ts"));
const { triggerConformance } = await import(L("lines/conformance.ts"));
const { parseLine, readLines, moveSchedules } = await import(L("lines/line_file.ts"));
const { trigger } = await import(L("lines/trigger.ts"));
const { webhookHeaders } = await import(L("util/notify.ts"));

let bad = 0;
const check = (okv: boolean, say: string): void => { console.log(`${okv ? "ok" : "bad"}: ${say}`); if (!okv) bad++; };

// A local stand-in sender: it signs with the same signer the notices use, at one fixed second.
const SECRET = "stand-in-secret-value-A", OTHER = "stand-in-secret-value-B";
const sec = Math.floor(Date.now() / 1000);
const req = (secret: string) => (id: string, body: string): Request => new Request("http://stand-in.localhost/fire", { method: "POST", headers: webhookHeaders(secret, id, body, sec), body });
const standIn = { url: "http://stand-in.localhost/fire", signed: req(SECRET), signedByStranger: req(OTHER), secrets: [SECRET, OTHER], weekStart: "2027-03-01T00:00:00Z" };

const results: Record<string, string[]> = {};
results["schedule"] = await triggerConformance(scheduleTrigger("*/7 9-17 * * 1-5", "utc"), standIn);
results["webhook"] = await triggerConformance(webhookTrigger(["stand-in-sender"], (n) => (n === "stand-in-sender" ? SECRET : null), "a-line"), standIn);
for (const [k, v] of Object.entries(results)) check(v.length === 0, `conformance of the ${k} trigger passes${v.length ? `: ${v.join("; ")}` : ""}`);

const t = scheduleTrigger("0 9 * * 1-5", "utc");
check(t.next?.("2027-03-05T09:00:00Z") === "2027-03-08T09:00:00Z", "a weekday nine o'clock skips the weekend");
const d = lastDue(scheduleTrigger("*/30 * * * *", "utc"), "2027-03-01T00:00:00Z", "2027-03-01T02:10:00Z");
check(d?.due === "2027-03-01T02:00:00Z" && d.missed === 3, "lastDue returns the newest due time and counts the older ones");
check(periodMs(scheduleTrigger("*/30 * * * *", "utc"), "2027-03-01T00:00:00Z") === 1800000, "periodMs is the time between two due times");
check(scheduleTrigger("0 0 30 2 *", "utc").next?.("2027-01-01T00:00:00Z") === null, "a date that never exists gives no due time");
check(trigger({ kind: "webhook", senders: ["x"] }) !== null, "the factory knows both kinds");

const good = { version: 1, name: "nightly", when: { kind: "schedule", cron: "0 2 * * *" }, what: "owner/repo#12", where: ".", leave: { actions: [] }, owner: "ana", stand_in: "ben" };
check(parseLine(JSON.stringify(good), "nightly.json").ok === true, "a whole line file reads");
const no = (o: Record<string, unknown>, file = "nightly.json"): boolean => parseLine(JSON.stringify({ ...good, ...o }), file).ok === false;
check(no({ name: "Bad Name" }, "Bad Name.json"), "a bad name is refused");
check(no({ name: "other" }), "a name that is not the file name is refused");
check(no({ owner: "" }) && no({ stand_in: "" }), "a missing owner or stand-in without moved_from is refused");
check(parseLine(JSON.stringify({ ...good, owner: "", stand_in: "", moved_from: "schedules.json:x" }), "nightly.json").ok === true, "an empty owner is allowed with moved_from");
check(no({ what: "--dangerous" }), "a leading dash in what is refused");
check(no({ what: "" }), "an empty what is refused");
check(no({ when: { kind: "schedule", cron: "61 * * * *" } }), "a cron out of range is refused");

const repo = join(W, "repo");
mkdirSync(join(repo, ".loki/triggers"), { recursive: true });
mkdirSync(join(repo, "loki/lines"), { recursive: true });
writeFileSync(join(repo, "loki/lines/taken.json"), "{}");
writeFileSync(join(repo, ".loki/triggers/schedules.json"), JSON.stringify([
  { name: "Nightly Fix", cron_expr: "0 2 * * *", action: "run", args: ["owner/repo#7"], enabled: true, last_run: null },
  { name: "report", cron_expr: "0 9 * * 1-5", action: "status", args: [], enabled: true, last_run: null },
  { name: "paused one", cron_expr: "*/30 * * * *", action: "run 42", args: [], enabled: false, last_run: null },
  { name: "taken", cron_expr: "0 1 * * *", action: "run", args: ["owner/repo#8"], enabled: true, last_run: null },
]));
const m = moveSchedules(repo);
check(m.moved.join(",") === "nightly-fix,paused-one", `a run entry and a disabled run entry become lines (${m.moved.join(",")})`);
check(m.skipped.some((s: { name: string; why: string }) => s.name === "report" && s.why === "it printed a report and started no work"), "a status entry is skipped with its reason");
check(m.skipped.some((s: { name: string; why: string }) => s.name === "taken" && /already exists/.test(s.why)) && readFileSync(join(repo, "loki/lines/taken.json"), "utf8") === "{}", "an existing line file is never overwritten");
check(m.off.join(",") === "paused-one", "the disabled entry is reported so the line is stored Off");
check(existsSync(join(repo, ".loki/triggers/schedules.json.moved")) && !existsSync(join(repo, ".loki/triggers/schedules.json")), "the old file is renamed schedules.json.moved");
const r = readLines(repo);
check(r.lines.length === 2 && r.bad.length === 1 && r.lines[0].line.moved_from === "schedules.json:Nightly Fix", "the moved lines read back; the planted bad file is listed with its reason");

if (process.argv.includes("--write-results")) {
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const base = { contract: "trigger", default: false, stand_in: false, secret_names: [], mark: "stand-in", checked_at: at, loki_version: readFileSync(join(ROOT, "VERSION"), "utf8").trim(), failed: [], removable: false, remove_instead: "A line names its trigger in its file; change the file." };
  const files: Record<string, unknown> = {
    schedule: { ...base, adapter: "schedule", title: "A schedule", can: ["Starts a line at the times a five-field cron names (star, list, range, step), on this machine's clock or in UTC.", "Names the next due time, the newest one that passed and the time between two."], cannot: [{ call: "accept", why: "A schedule starts work by the clock; it takes no call from outside." }], key_where: "A schedule needs no key.", against: "a local stand-in: one week of minutes walked through next in UTC" },
    webhook: { ...base, adapter: "webhook", title: "A signed web call", can: ["Starts a line when a call signed with the Standard Webhooks headers comes from a sender the line names.", "Keeps the body as data; nothing in it picks a line, a time or a sender."], cannot: [{ call: "next", why: "A web call has no due time; it comes when its sender sends it." }], key_where: "Each sender is the name of a secret held where the Hub keeps its secrets; the file holds the name, never the value.", against: "a local stand-in sender that signs with the notice signer of loki-ts/src/util/notify.ts" },
  };
  for (const [k, v] of Object.entries(files)) {
    if (results[k]?.length) { check(false, `no result file for ${k}: the list did not pass`); continue; }
    const o = v as Record<string, unknown>;
    writeFileSync(join(ROOT, "providers/conformance/trigger", `${k}.json`), `${JSON.stringify({ contract: o["contract"], adapter: o["adapter"], title: o["title"], default: false, stand_in: false, can: o["can"], cannot: o["cannot"], key_where: o["key_where"], secret_names: [], mark: "stand-in", against: o["against"], checked_at: at, loki_version: o["loki_version"], failed: [], removable: false, remove_instead: o["remove_instead"] }, null, 2)}\n`);
  }
}
console.log(bad === 0 ? "all ok" : `${bad} bad`);
process.exit(bad === 0 ? 0 : 1);
