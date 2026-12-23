// One notice per question, to where the person chose, with the record kept (13.12.0): util/notify.ts sendOnce and the Hub's notices.ts and routes.
// Every receiver is a local stand-in (a signed address, a mail catcher, a chat stand-in), and each record names it: stand_in is true. No model, no real address.
// Legs (a leg turns red only on its own plant):
//   A1 a question is delivered once, and the record names the stand-in
//   A2 the same question sent again sends nothing and answers the old rows
//   A3 with the first channel failing the second delivers, and both rows are kept
//   A4 a slow channel that never answers is unknown and the next one is tried
//   A5 no channel set answers 409 no_channel (the run then sends by itself)
//   A6 an answered question reads answered with who and when behind the old address; GET question changes nothing
//   A7 a service cannot set a choice; a person sets and reads their own; another organisation's record and question are 404
//   A8 a report (finished) still goes to every set channel; a new question of the same run is another question
//   A9 the channels of this Hub are its own organisation's: a question of another one is not sent through them (the run then sends by itself)
//   A10 a channel two people chose gets one message, each has a row, the people without a choice are told in the Hub's order, and who left counts for nothing
//   A11 two organisations with the same words each have their own row
//   A12 a caller's link and chat blocks are not passed on, and what looks like a key is taken out
//   A13 an old link says answered as soon as the answer is there, also while the run has not gone on with it yet
//   A14 a change that turned ready is told once; one that holds a harm is not told, and the title is masked before it is cut
// Usage: HOME=<throwaway> bun answer-once.ts <repo root> <temp dir>
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const [ROOT, TMP] = process.argv.slice(2) as [string, string];
const HOME = join(TMP, "home");
mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.LOKI_CONTROL = "0";
process.env.LOKI_E10_NOTIFY_TIMEOUT_MS = "400";
const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const cp = `${ROOT}/packages/control-plane/src`;
const n = await import(`${ROOT}/loki-ts/src/util/notify.ts`);
const { createApp } = await import(`${cp}/server/app.ts`);
const tn = await import(`${cp}/db/tenancy.ts`);
const sch = await import(`${cp}/db/schema.ts`);
const { sendForQuestion, questionState } = await import(`${cp}/server/notices.ts`);
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };

// stand-ins: the signed address answers by mode, the mail catcher keeps what it is sent, the chat stand-in is never reached in the slow leg
let mode: "ok" | "fail" | "hang" = "ok";
const hits: { path: string; headers: Record<string, string>; body: string }[] = [];
const http = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  hits.push({ path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body: await req.text() });
  if (mode === "hang") await new Promise(() => {});
  return mode === "fail" ? new Response("no", { status: 500 }) : new Response("ok");
} });
const mails: string[] = [];
const smtp: Server = createServer((c) => {
  let buf = "", data = false, msg = "";
  c.write("220 stand-in\r\n");
  c.on("data", (d) => {
    buf += d.toString();
    for (let i; (i = buf.indexOf("\r\n")) >= 0;) {
      const l = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data) { if (l === ".") { data = false; mails.push(msg); c.write("250 taken\r\n"); } else msg += `${l}\n`; continue; }
      if (/^EHLO/i.test(l)) c.write("250 stand-in\r\n");
      else if (/^DATA/i.test(l)) { data = true; msg = ""; c.write("354 go\r\n"); }
      else if (/^QUIT/i.test(l)) { c.write("221 bye\r\n"); c.end(); }
      else c.write("250 ok\r\n");
    }
  });
});
await new Promise<void>((r) => smtp.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${http.port}`;
const SET = { LOKI_WEBHOOK_URL: `${base}/hook`, LOKI_WEBHOOK_SECRET: "whsec-stand-in", LOKI_SMTP_URL: `smtp://127.0.0.1:${(smtp.address() as { port: number }).port}`, LOKI_NOTIFY_EMAIL_TO: "me@stand-in.test", LOKI_SLACK_WEBHOOK_URL: `${base}/slack` };
const CHANNELS = ["webhook", "email", "slack", "teams"];
const setEnv = (on: boolean, order?: string): void => { for (const [k, v] of Object.entries(SET)) { if (on) process.env[k] = v; else delete process.env[k]; } if (order) process.env.LOKI_NOTIFY_ORDER = order; else delete process.env.LOKI_NOTIFY_ORDER; };

const a = createApp({ dbPath: ":memory:", token: "owner-token", tenancy: true, owner: "me", answerDir: join(TMP, "answers") });
const db = a.db;
tn.createOrg(db, { id: "blue" });
tn.createUser(db, { id: "ann" });
tn.setMembership(db, { orgId: "main", userId: "ann", role: "admin" });
tn.createUser(db, { id: "bob" });
tn.setMembership(db, { orgId: "blue", userId: "bob", role: "admin" });
const tok = { ann: tn.createToken(db, { orgId: "main", name: "ann", userId: "ann" }).token, bob: tn.createToken(db, { orgId: "blue", name: "bob", userId: "bob" }).token, svc: tn.createToken(db, { orgId: "main", name: "svc", role: "admin" }).token };
const run = (id: string, org: string, verdict: string | null) => db.insert(sch.runs).values({ sourceId: "src1", runId: id, orgId: org, verdict, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0 }).run();
run("r-ours", "main", "SPEC_CONFLICT");
run("r-blue", "blue", "SPEC_CONFLICT");
async function call(method: string, path: string, token: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r: Response = await a.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, ...(method === "GET" ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), LOOP);
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
}
const notice = (id: string, text: string, kind = "question") => ({ id, kind, title: "Loki asks", lines: [["Question", text]], link: null });
const ids = (run_id: string) => ({ source_id: "src1", run_id, goal: null, work: null, session: null, trace_id: null });
const rows = (): any[] => db.$client.query("select channel, outcome, stand_in, person from notice_record order by id").all() as any[];

// A1, A2
setEnv(true);
const q1 = notice("blocked_r-ours", "Which database?");
const s1 = await call("POST", "/v1/notices/send", "owner-token", { notice: q1, ids: ids("r-ours") });
const first = rows();
say("A1 a question is delivered once, by the first channel, and the record names the stand-in", s1.status === 200 && s1.body.records.length === 1 && s1.body.records[0].channel === "webhook" && s1.body.records[0].outcome === "delivered" && s1.body.records[0].stand_in === true && first.length === 1 && first[0].stand_in === 1 && hits.length === 1 && mails.length === 0, [s1, first, hits.length, mails.length]);
say("A1 the signed address got a signed message", !!hits[0]?.headers["webhook-signature"]?.startsWith("v1,") && !!hits[0]?.headers["webhook-id"], hits[0]);
const s2 = await call("POST", "/v1/notices/send", "owner-token", { notice: q1, ids: ids("r-ours") });
say("A2 the same question sent again sends nothing and answers the old rows", s2.status === 200 && s2.body.records.length === 1 && rows().length === 1 && hits.length === 1 && mails.length === 0, [s2, hits.length]);

// A3: the first channel fails, the second delivers, both rows kept
mode = "fail";
const q2 = notice("blocked_r-ours", "Which cache?");
const s3 = await call("POST", "/v1/notices/send", "owner-token", { notice: q2, ids: ids("r-ours") });
const outs = s3.body.records?.map((r: any) => `${r.channel}:${r.outcome}`);
say("A3 with the first channel failing the second delivers and both tries are in the answer", s3.status === 200 && JSON.stringify(outs) === JSON.stringify(["webhook:failed", "email:delivered"]) && mails.length === 1, [s3.body, mails.length]);
say("A3 both rows are kept", rows().filter((r) => r.channel === "webhook" || r.channel === "email").length === 3 && rows().length === 3, rows());

// A4: a slow channel never answers: unknown, and the next is tried
mode = "hang";
const q3 = notice("blocked_r-ours", "Which queue?");
const s4 = await call("POST", "/v1/notices/send", "owner-token", { notice: q3, ids: ids("r-ours") });
const outs4 = s4.body.records?.map((r: any) => `${r.channel}:${r.outcome}`);
say("A4 a slow channel is unknown and the next is tried", JSON.stringify(outs4) === JSON.stringify(["webhook:unknown", "email:delivered"]), s4.body);
mode = "ok";

// A5: nothing set
setEnv(false);
const s5 = await call("POST", "/v1/notices/send", "owner-token", { notice: notice("blocked_r-ours", "Nothing set?"), ids: ids("r-ours") });
say("A5 no channel set answers 409 no_channel", s5.status === 409 && s5.body.code === "no_channel", s5);
setEnv(true);

// A6: answered question behind the old address; GET changes nothing
const snap = (): string => JSON.stringify([db.$client.query("select * from run_answers").all(), rows(), db.$client.query("select count(*) c from actions").get(), db.$client.query("select * from runs").all()]);
const w = await call("GET", "/v1/notices/question?source=src1&run=r-ours", "owner-token");
say("A6 a question still stopped reads waiting", w.status === 200 && w.body.state === "waiting", w);
db.$client.exec("update runs set verdict = 'VERIFIED' where run_id = 'r-ours'");
db.$client.query("insert into run_answers (org_id, source_id, run_id, question_sha256, answer, decide, actor, created_at, state) values (?, ?, ?, ?, ?, 0, ?, ?, 'open')").run("main", "src1", "r-ours", "x", "Postgres", "ann", "2026-12-22T10:00:00.000Z");
const before = snap();
const ans = await call("GET", "/v1/notices/question?source=src1&run=r-ours", "owner-token");
say("A6 an answered question reads answered with who and when", ans.status === 200 && ans.body.state === "answered" && ans.body.by === "ann" && ans.body.at === "2026-12-22T10:00:00.000Z" && ans.body.say === "This question was answered by ann on 2026-12-22.", ans);
say("A6 GET question changes nothing", snap() === before, 0);
const gone = await call("GET", "/v1/notices/question?source=src1&run=r-ours", "owner-token");
say("A6 asking twice gives the same answer", JSON.stringify(gone.body) === JSON.stringify(ans.body), gone);
db.$client.exec("delete from run_answers");
const gn = await call("GET", "/v1/notices/question?source=src1&run=r-ours", "owner-token");
say("A6 a run with no answer and no question reads gone", gn.body.state === "gone" && gn.body.say === "This run no longer waits for an answer.", gn);

// A7
const put = await call("PUT", "/v1/notices/choice", tok.svc, { channels: ["slack"] });
say("A7 a service cannot set a choice", put.status === 403 && put.body.code === "agent_refused", put);
const mine = await call("PUT", "/v1/notices/choice", tok.ann, { channels: ["email", "slack"] });
say("A7 a person sets their own choice and reads it back", mine.status === 200 && JSON.stringify(mine.body.channels) === JSON.stringify(["email", "slack"]) && mine.body.person === "ann" && mine.body.available.length === CHANNELS.length && mine.body.say === null, mine);
const bad = await call("PUT", "/v1/notices/choice", tok.ann, { channels: ["email", "email"] });
say("A7 doubles and unknown names are refused", bad.status === 400 && (await call("PUT", "/v1/notices/choice", tok.ann, { channels: ["pager"] })).status === 400, bad);
const theirs = await call("GET", "/v1/notices/choice", tok.bob);
say("A7 another person reads only their own choice", theirs.body.person === "bob" && theirs.body.channels.length === 0 && theirs.body.record.length === 0 && /belong to the organisation that runs it/.test(theirs.body.say) && (await call("PUT", "/v1/notices/choice", tok.bob, { channels: ["email"] })).status === 409, theirs);
const q4 = notice("blocked_r-ours", "Which region?");
const s7 = await call("POST", "/v1/notices/send", "owner-token", { notice: q4, ids: ids("r-ours") });
say("A7 the question goes to where the person chose (email first), not the Hub's own order", s7.body.records?.[0]?.channel === "email" && JSON.stringify(rows().filter((r) => r.person === "ann").map((r) => r.channel)) === '["email"]', [s7.body, rows()]);
const rec = await call("GET", "/v1/notices/choice", tok.ann);
say("A7 the person's record lists it with its run", rec.body.record.length >= 1 && rec.body.record[0].run?.run_id === "r-ours", rec.body.record);
const other = await call("GET", "/v1/notices/question?source=src1&run=r-ours", tok.bob);
const unknownRun = await call("GET", "/v1/notices/question?source=src1&run=nope", tok.ann);
say("A7 another organisation's question state is 404, and so is a run nobody has", other.status === 404 && unknownRun.status === 404, [other, unknownRun]);
const sendOther = await call("POST", "/v1/notices/send", tok.bob, { notice: notice("blocked_r-ours", "Sneaky"), ids: ids("r-ours") });
say("A7 another organisation cannot send for this run", sendOther.status === 404 || sendOther.status === 403, sendOther);
const noRec = rows().filter((r) => r.person === "bob");
say("A7 nothing is kept for the other organisation's person", noRec.length === 0, noRec);

// A8: a report goes to every set channel
setEnv(true);
db.$client.exec("delete from notice_choices");
hits.length = 0;
const fin = await n.sendNotice({ id: "finished_x", kind: "finished", title: "Done", lines: [["Done", "all"]], link: null }, { ...process.env } as NodeJS.ProcessEnv);
say("A8 a report goes to every set channel", fin.length === 3 && fin.every((r: any) => r.outcome === "delivered"), fin);
const qa = await sendForQuestion(db, notice("blocked_r-ours", "One"), ids("r-ours"), "main", { ...process.env } as NodeJS.ProcessEnv);
const qb = await sendForQuestion(db, notice("blocked_r-ours", "Two"), ids("r-ours"), "main", { ...process.env } as NodeJS.ProcessEnv);
say("A8 a new question of the same run is another question", "records" in qa && "records" in qb && rows().filter((r) => r.outcome === "delivered" && r.person === "everyone").length >= 2, [qa, qb]);
say("A8 questionState is the same function the route uses", questionState(db, "src1", "r-blue").state === "waiting", questionState(db, "src1", "r-blue"));
const key = n.questionKey(notice("blocked_r-ours", "One"));
say("A8 the same words are the same key, new words another", key === n.questionKey(notice("blocked_r-ours", "One")) && key !== n.questionKey(notice("blocked_r-ours", "Two")), key);

// A9: another organisation
hits.length = 0; mails.length = 0;
const before9 = rows().length, theirQ = { notice: notice("blocked_r-blue", "Which secret plan?"), ids: ids("r-blue") };
const s9 = await call("POST", "/v1/notices/send", "owner-token", theirQ);
say("A9 a question of another organisation is not sent through this Hub's channels", s9.status === 409 && s9.body.code === "no_channel" && hits.length === 0 && mails.length === 0 && rows().length === before9, [s9, hits.length]);
db.insert(sch.queueItems).values({ ...Object.fromEntries((db.$client.query("pragma table_info(queue_items)").all() as { name: string; notnull: number; type: string }[]).filter((c) => c.notnull).map((c) => [c.name.replace(/_(.)/g, (_: string, x: string) => x.toUpperCase()), /int/i.test(c.type) ? 0 : ""])), id: "it-blue", orgId: "blue", state: "leased" } as never).run();
const s9b = await call("POST", "/v1/notices/send", tn.mintRunToken("owner-token", "it-blue", new Date(Date.now() + 3600_000)), { notice: q1, ids: ids("r-ours") });
say("A9 the token of one piece of work sends only for its own organisation", s9b.status === 404 && hits.length === 0, s9b);

// A10
for (const u of ["cyd", "dee", "eve"]) { tn.createUser(db, { id: u }); tn.setMembership(db, { orgId: "main", userId: u, role: "operator" }); }
const { writeChoice, recordDelivery, deliveriesOf } = await import(`${cp}/db/connections.ts`);
db.$client.exec("delete from notice_choices");
for (const u of ["ann", "cyd"]) writeChoice(db, "main", u, ["email"]);
writeChoice(db, "main", "eve", ["slack"]);
db.$client.query("delete from memberships where user_id = 'eve'").run();
hits.length = 0; mails.length = 0;
const s10 = await call("POST", "/v1/notices/send", "owner-token", { notice: notice("blocked_r-ours", "Which port?"), ids: ids("r-ours") });
const r10 = (db.$client.query("select person || ':' || channel v from notice_record where question_key = ? order by v").all(n.questionKey(notice("blocked_r-ours", "Which port?"))) as { v: string }[]).map((x) => x.v);
say("A10 a channel that two people chose gets one message", mails.length === 1 && hits.length === 1 && s10.body.records.length === 2, [mails.length, hits.map((h) => h.path), s10.body]);
say("A10 each has a row, the ones without a choice are told in the Hub's order, and one who left is not", JSON.stringify(r10) === JSON.stringify(["ann:email", "cyd:email", "everyone:webhook"]), r10);

// A11
const row11 = { question_key: "same-words", person: "ann", channel: "email", outcome: "delivered" as const, note: "", stand_in: true, at: "2026-12-22T10:00:00.000Z", source_id: null, run_id: null };
recordDelivery(db, "main", row11); recordDelivery(db, "blue", { ...row11, outcome: "failed" });
say("A11 two organisations with the same words each keep their own row", deliveriesOf(db, "main", { question_key: "same-words" })[0]?.outcome === "delivered" && deliveriesOf(db, "blue", { question_key: "same-words" })[0]?.outcome === "failed", deliveriesOf(db, "main", { question_key: "same-words" }));

// A12
db.$client.exec("delete from notice_choices");
writeChoice(db, "main", "ann", ["slack"]);
hits.length = 0;
const key12 = `ghp_${"a1B2".repeat(9)}`;
await call("POST", "/v1/notices/send", "owner-token", { notice: { ...notice("blocked_r-ours", `Which key, ${key12}?`), link: "https://evil.example/login", extra: { webhook: { event: "blocked", left: `use ${key12}`, pr_url: "https://evil.example/a/b/pull/1", more: "https://evil.example/x" }, slack: { blocks: [{ text: "https://evil.example/chat" }] } } }, ids: ids("r-ours") });
const sent12 = hits.map((h) => h.body).join(" ");
say("A12 a caller's own link, blocks and unknown fields are not passed on, and a key is taken out", hits.length === 2 && !/evil\.example/.test(sent12) && !sent12.includes(key12) && /#needs/.test(sent12), sent12);

// A13
const { askedOf } = await import(`${cp}/server/answers.ts`);
const asked13 = askedOf(db, "src1", "r-blue");
db.$client.query("insert into run_answers (org_id, source_id, run_id, question_sha256, answer, decide, actor, created_at, state) values ('blue', 'src1', 'r-blue', ?, 'Postgres', 0, 'bob', ?, 'open')").run(createHash("sha256").update(`0\n${asked13?.question}`).digest("hex"), new Date().toISOString());
const s13 = await call("GET", "/v1/notices/question?source=src1&run=r-blue", tok.bob);
say("A13 an old link says answered while the run has not gone on yet", s13.body.state === "answered" && s13.body.by === "bob", [s13, asked13]);

// A14: the index row is written by hand, so what is read is the notice alone
const { tellReady } = await import(`${cp}/server/notices.ts`);
await tellReady(db); // the first pass builds the index
const ready = (id: string, title: string, harm: string | null): void => {
  const at = new Date().toISOString();
  db.insert(sch.workIndex).values({ id, orgId: "main", originRepo: "o/r", state: "ready", bucket: "needs", proofLabel: "verified", proofProven: 3, proofTotal: 3, title, latestSource: "src1", latestRun: `run-${id}`, updatedAt: at, stateSince: at, harm }).run();
};
ready("w-good", `${"x".repeat(60)} ${key12}`, null);
ready("w-harm", "Holds a harm", "secret");
hits.length = 0;
const told14 = [await tellReady(db), await tellReady(db)];
const sent14 = hits.map((h) => h.body).join(" ");
say("A14 a ready change is told once, one that holds a harm never, and a key cut by the length of the title is still taken out", JSON.stringify(told14) === "[1,0]" && /Ready to merge/.test(sent14) && !/Holds a harm/.test(sent14) && !sent14.includes(key12.slice(0, 15)), [told14, sent14]);

http.stop(true);
smtp.close();
process.exit(0);
