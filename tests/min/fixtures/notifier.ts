import "./home-guard.ts";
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
const env = { HOME: home, LOKI_CONTROL: "0", LOKI_NOTIFY_DESKTOP: "0", LOKI_WEBHOOK_URL: `${base}/hook`, LOKI_WEBHOOK_SECRET: SECRET, LOKI_SMTP_URL: smtpUrl, LOKI_NOTIFY_EMAIL_TO: "me@stand-in.test", LOKI_NOTIFY_EMAIL_FROM: "loki@stand-in.test", LOKI_SLACK_WEBHOOK_URL: `${base}/slack`, LOKI_TEAMS_WEBHOOK_URL: `${base}/teams` } as NodeJS.ProcessEnv;
const notice = { id: "n_1", kind: "finished" as const, title: "Loki run r1: VERIFIED", lines: [["Done", "the change is made"], ["Left", "nothing"], ["Who", "nobody"], ["Next", "merge it"]] as [string, string][], link: "http://127.0.0.1:47821/needs?answer=yes&token=abc123#x" };

const rs = await n.sendNotice(notice, env);
say("all four channels delivered", rs.length === 4 && rs.every((r: { outcome: string }) => r.outcome === "delivered"));
const hook = hits.find((h) => h.path === "/hook")!, ts = hook.headers["webhook-timestamp"] ?? "", id = hook.headers["webhook-id"] ?? "";
say("webhook: both signatures check on the same body", hook.headers["x-loki-signature"] === `sha256=${createHmac("sha256", SECRET).update(hook.body).digest("hex")}` && hook.headers["webhook-signature"] === `v1,${createHmac("sha256", SECRET).update(`${id}.${ts}.${hook.body}`).digest("base64")}` && id === "n_1" && /^\d+$/.test(ts));
const slack = hits.find((h) => h.path === "/slack")!, teams = hits.find((h) => h.path === "/teams")!;
const chat = JSON.parse(slack.body);
say("slack and teams bodies carry the four lines, each once", chat.text === "Loki run r1: VERIFIED" && /Done: the change is made/.test(chat.attachments[0].text) && !chat.attachments[0].text.includes("VERIFIED") && /Next: merge it/.test(JSON.parse(teams.body).text));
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
// what is set and still sends nothing says why, in the one list and for the one channel
writeFileSync(join(home, ".loki", "parts-off.json"), JSON.stringify({ off: ["notices/slack"] }));
const half = { HOME: home, LOKI_CONTROL: "0", LOKI_WEBHOOK_URL: `${base}/hook`, LOKI_SLACK_WEBHOOK_URL: `${base}/slack` } as NodeJS.ProcessEnv;
const silent = Object.fromEntries((n.silentChannels?.(half) ?? []).map((r: { channel: string; note: string }) => [r.channel, r.note]));
say("a channel that was removed and one without its key are named, with what to do", /was removed.*Put it back/.test(silent.slack ?? "") && /LOKI_WEBHOOK_SECRET is not/.test(silent.webhook ?? "") && /LOKI_WEBHOOK_SECRET is not/.test((await n.testNotice(half, "webhook"))[0].note));
const cli = async (e: NodeJS.ProcessEnv): Promise<{ out: string; ms: number }> => { const t0 = Date.now(), p = Bun.spawn(["bun", `${ROOT}/loki-ts/src/cli.ts`, "control", "notify", "test"], { env: { PATH: process.env.PATH, ...e, LOKI_TELEMETRY_DISABLED: "true" } as Record<string, string>, stdout: "pipe", stderr: "pipe" }); const kill = setTimeout(() => p.kill(), 20_000); const out = await new Response(p.stdout).text(); await p.exited; clearTimeout(kill); return { out, ms: Date.now() - t0 }; };
const said = await cli(half);
say("the command says which channels are set and silent, never that none is set", /Nothing was sent/.test(said.out) && /slack: nothing sent/.test(said.out) && /webhook: nothing sent/.test(said.out) && !/No channel/i.test(said.out));
rmSync(join(home, ".loki", "parts-off.json"));
// a mail server that takes the call and says nothing: the wait ends, and nobody claims it failed or arrived
const mute = createServer(() => {}); await new Promise<void>((r) => mute.listen(0, "127.0.0.1", r));
const slow = await cli({ HOME: home, LOKI_CONTROL: "0", LOKI_SMTP_URL: `smtp://127.0.0.1:${(mute.address() as { port: number }).port}`, LOKI_NOTIFY_EMAIL_TO: "me@stand-in.test", LOKI_E10_NOTIFY_TIMEOUT_MS: "400" });
say("a mail server that never answers ends the wait and is not known", /email: not sure it arrived, .*LOKI_E10_NOTIFY_TIMEOUT_MS/.test(slow.out) && slow.ms < 15_000);
mute.close();
const std = n.webhookHeaders(`whsec_${Buffer.from("0123456789abcdef").toString("base64")}`, "m1", "{}", 100);
say("a key that starts with whsec_ signs the standard header with the bytes it stands for", std["webhook-signature"] === `v1,${createHmac("sha256", "0123456789abcdef").update("m1.100.{}").digest("base64")}`);
const none = await n.testNotice({ HOME: home, LOKI_CONTROL: "0" } as NodeJS.ProcessEnv);
say("no channel set: nothing is sent", none.length === 0);
const { listParts } = await import(`${ROOT}/loki-ts/src/util/parts.ts`);
const screen = listParts({ HOME: home, LOKI_PARTS_ROOT: ROOT } as NodeJS.ProcessEnv).find((x: { id: string }) => x.id === "notices/desktop");
say("the notice on your own screen is a part a person can remove", screen?.removable === true && screen?.default === false);
const sn = s.noticeFor("blocked", { result: { run_id: "r9", label: "BLOCKED", left: [], who: "you", next: { say: "answer it", command: null }, ended: "finished", cost_usd: null, pr_url: null }, needs: "http://127.0.0.1:47821/needs" } as never);
say("a link keeps the page of the Hub it opens and drops any other fragment", n.cleanLink("http://127.0.0.1:47821/?token=abc#needs/answer") === "http://127.0.0.1:47821/#needs/answer" && n.cleanLink("http://127.0.0.1:47821/#open=abc123") === "http://127.0.0.1:47821/"
  && n.cleanLink("http://127.0.0.1:47821/#needs?proposal=a1-B_2") === "http://127.0.0.1:47821/#needs?proposal=a1-B_2"
  && ["#needs?proposal=", "#needs?proposal=a&token=b", "#needs?proposal=a%2Fb", "#needs?proposal=a.b", "#needs?token=abc"].every((h) => n.cleanLink(`http://127.0.0.1:47821/${h}`) === "http://127.0.0.1:47821/"));
say("slack_events builds a notice with the label as its title and the Hub page as its link", /NEEDS ANSWER/.test(sn.title) && sn.link === "http://127.0.0.1:47821/needs" && sn.lines.length === 4);

// a Hub stand-in: a finished notice the Hub sends is not sent a second time from the run; a Hub with no channel leaves the direct sends
let asked = 0, status = 200;
const hubStand = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) { if (new URL(req.url).pathname !== "/v1/notices/send") return new Response("ok"); asked++; return status === 200 ? Response.json({ records: [{ channel: "slack", outcome: "delivered", note: "by the Hub", at: new Date().toISOString(), stand_in: true }] }) : new Response("{}", { status }); } });
const viaEnv = { ...env, LOKI_CONTROL: "1", LOKI_CONTROL_URL: `http://127.0.0.1:${hubStand.port}` } as NodeJS.ProcessEnv;
const ids = { source_id: null, run_id: "r1", goal: null, work: null, session: null, trace_id: null }, opened = { ...notice, id: "n_2", kind: "pr_opened" as const };
hits.length = 0; const before = mails.length;
const viaHub = await n.sendNotice(opened, viaEnv, ids);
say("a pull request notice the Hub sent is not sent again by the run", asked === 1 && viaHub.length === 1 && hits.length === 0 && mails.length === before);
status = 409;
const direct = await n.sendNotice(opened, viaEnv, ids);
say("a Hub with no channel leaves the direct sends as they were", asked === 2 && direct.length === 4);
hubStand.stop(true);
say("no notice on the screen without a terminal, or when it is turned off", (process.stdout.isTTY === true || n.NOTIFIERS.desktop?.address({ ...env, LOKI_NOTIFY_DESKTOP: undefined }) === null) && n.NOTIFIERS.desktop?.address(env) === null);

http.stop(true); smtp.close(); rmSync(home, { recursive: true, force: true });
