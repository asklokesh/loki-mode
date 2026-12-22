// The notifier against stand-ins on this machine: a loopback receiver, a small mail catcher on a socket, a stand-in chat address.
// Usage: HOME=<throwaway> bun notifier.ts <repo root> <temp dir>. Prints "ok <name>" or "NO <name>" per check.
import { createServer, type Server } from "node:net";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [ROOT, TMP] = process.argv.slice(2) as [string, string];
const n = await import(`${ROOT}/loki-ts/src/util/notify.ts`), s = await import(`${ROOT}/loki-ts/src/util/slack_events.ts`);
const say = (name: string, c: boolean): void => console.log(`${c ? "ok" : "NO"} ${name}`);
const home = mkdtempSync(join(TMP, "notifier-")), SECRET = "whsec-stand-in-secret", PASS = "stand-in-pass";
type Hit = { path: string; headers: Record<string, string>; body: string };
const hits: Hit[] = [];
const http = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) { hits.push({ path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body: await req.text() }); return new Response("ok"); } });
const mails: string[] = [], auths: string[] = [];
const smtp: Server = createServer((c) => {
  let buf = "", data = false, msg = "";
  c.write("220 stand-in\r\n");
  c.on("data", (d) => {
    buf += d.toString();
    for (let i; (i = buf.indexOf("\r\n")) >= 0;) {
      const l = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data) { if (l === ".") { data = false; mails.push(msg); c.write("250 taken\r\n"); } else msg += `${l}\n`; continue; }
      if (/^EHLO/i.test(l)) c.write("250-stand-in\r\n250 AUTH PLAIN\r\n");
      else if (/^AUTH PLAIN/i.test(l)) { auths.push(Buffer.from(l.slice(11), "base64").toString()); c.write("235 ok\r\n"); }
      else if (/^DATA/i.test(l)) { data = true; msg = ""; c.write("354 go\r\n"); }
      else if (/^QUIT/i.test(l)) { c.write("221 bye\r\n"); c.end(); }
      else c.write("250 ok\r\n");
    }
  });
});
await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
const dead = await new Promise<number>((r) => { const t = createServer(); t.listen(0, "127.0.0.1", () => { const p = (t.address() as { port: number }).port; t.close(() => r(p)); }); });
const base = `http://127.0.0.1:${http.port}`, smtpUrl = `smtp://loki:${PASS}@127.0.0.1:${(smtp.address() as { port: number }).port}`;
const env = { HOME: home, LOKI_CONTROL: "0", LOKI_WEBHOOK_URL: `${base}/hook`, LOKI_WEBHOOK_SECRET: SECRET, LOKI_SMTP_URL: smtpUrl, LOKI_NOTIFY_EMAIL_TO: "me@stand-in.test", LOKI_NOTIFY_EMAIL_FROM: "loki@stand-in.test", LOKI_SLACK_WEBHOOK_URL: `${base}/slack`, LOKI_TEAMS_WEBHOOK_URL: `${base}/teams` } as NodeJS.ProcessEnv;
const notice = { id: "n_1", kind: "finished" as const, title: "Loki run r1: VERIFIED", lines: [["Done", "the change is made"], ["Left", "nothing"], ["Who", "nobody"], ["Next", "merge it"]] as [string, string][], link: "http://127.0.0.1:47821/needs?answer=yes&token=abc123#x" };

const rs = await n.sendNotice(notice, env);
say("all four channels delivered", rs.length === 4 && rs.every((r: { outcome: string }) => r.outcome === "delivered"));
const hook = hits.find((h) => h.path === "/hook")!, ts = hook.headers["webhook-timestamp"] ?? "", id = hook.headers["webhook-id"] ?? "";
say("webhook: both signatures check on the same body", hook.headers["x-loki-signature"] === `sha256=${createHmac("sha256", SECRET).update(hook.body).digest("hex")}` && hook.headers["webhook-signature"] === `v1,${createHmac("sha256", SECRET).update(`${id}.${ts}.${hook.body}`).digest("base64")}` && id === "n_1" && /^\d+$/.test(ts));
const slack = hits.find((h) => h.path === "/slack")!, teams = hits.find((h) => h.path === "/teams")!;
say("slack and teams bodies carry the four lines", /Done: the change is made/.test(JSON.parse(slack.body).text) && /Next: merge it/.test(JSON.parse(teams.body).text));
const mail = mails[0] ?? "";
say("mail: the catcher got the four lines, the link on its own line, and the sign-in", /^Done: the change is made$/m.test(mail) && /^To: me@stand-in\.test$/m.test(mail) && auths[0] === `\0loki\0${PASS}` && /^http:\/\/127\.0\.0\.1:47821\/needs$/m.test(mail));
say("the link carries no answer, no token and no query anywhere", ![hook.body, slack.body, teams.body, mail].some((t) => /answer|token|abc123|\?/.test(t.replace(/Next: merge it/g, ""))));
say("no secret and no address in any record", !JSON.stringify(rs).match(new RegExp(`${SECRET}|${PASS}|127\\.0\\.0\\.1|stand-in\\.test|:${http.port}`)));
say("a record marks an address on this machine as a stand-in", rs.every((r: { stand_in: boolean }) => r.stand_in));

hits.length = 0;
const bad = { ...env, LOKI_SLACK_WEBHOOK_URL: `http://127.0.0.1:${dead}/x` } as NodeJS.ProcessEnv;
const two = await n.sendNotice(notice, bad), by = Object.fromEntries(two.map((r: { channel: string; outcome: string }) => [r.channel, r.outcome]));
say("one channel failing does not stop the next, and both are in the result", by.slack === "failed" && by.teams === "delivered" && by.webhook === "delivered" && two.length === 4 && !JSON.stringify(two).includes(String(dead)));

hits.length = 0; mkdirSync(join(home, ".loki"), { recursive: true });
writeFileSync(join(home, ".loki", "parts-off.json"), JSON.stringify({ off: ["notices/teams"] }));
const off = await n.sendNotice(notice, env);
say("a channel turned off gets nothing", !hits.some((h) => h.path === "/teams") && !off.some((r: { channel: string }) => r.channel === "teams") && off.length === 3);
const t = await n.testNotice(env, "teams");
say("a named channel that is off says so and sends nothing", t[0].outcome === "failed" && !hits.some((h) => h.path === "/teams"));
rmSync(join(home, ".loki", "parts-off.json"));
const test = await n.testNotice({ ...env, LOKI_SLACK_WEBHOOK_URL: "", LOKI_TEAMS_WEBHOOK_URL: "" } as NodeJS.ProcessEnv);
say("the test notice reaches the channels that are set", test.length === 2 && test.every((r: { outcome: string }) => r.outcome === "delivered"));
const none = await n.testNotice({ HOME: home, LOKI_CONTROL: "0" } as NodeJS.ProcessEnv);
say("no channel set: nothing is sent", none.length === 0);
const sn = s.noticeFor("blocked", { result: { run_id: "r9", label: "BLOCKED", left: [], who: "you", next: { say: "answer it", command: null }, ended: "finished", cost_usd: null, pr_url: null }, needs: "http://127.0.0.1:47821/needs" } as never);
say("a link keeps the page of the Hub it opens and drops any other fragment", n.cleanLink("http://127.0.0.1:47821/?token=abc#needs/answer") === "http://127.0.0.1:47821/#needs/answer" && n.cleanLink("http://127.0.0.1:47821/#open=abc123") === "http://127.0.0.1:47821/");
say("slack_events builds a notice with the label as its title and the Hub page as its link", /NEEDS ANSWER/.test(sn.title) && sn.link === "http://127.0.0.1:47821/needs" && sn.lines.length === 4);

http.stop(true); smtp.close(); rmSync(home, { recursive: true, force: true });
