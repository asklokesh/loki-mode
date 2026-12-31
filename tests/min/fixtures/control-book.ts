import "./home-guard.ts";
// Driver for the night round: the Hub's product book (packages/control-plane/src/server/routes/book.ts). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: no fixture calls /v1/book. A stand-in takes the model's place through __setBookAskForTests, so no model is called.
// Usage: bun control-book.ts <repo root> <temp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!, CP = join(ROOT, "packages/control-plane/src");
delete process.env.LOKI_JUDGE;
const { createApp } = await import(join(CP, "server/app.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const { __setBookAskForTests, bookIdle, writerOf } = await import(join(CP, "server/routes/book.ts"));
const { CHAPTERS, CHAPTER_KINDS } = await import(join(ROOT, "loki-ts/src/knowledge/book.ts"));
const { bookMarkdown, bookText, BOOK_USAGE } = await import(join(ROOT, "loki-ts/src/commands/book.ts"));
const WRITTEN = (CHAPTERS as { key: string; written: boolean }[]).filter((c) => c.written).map((c) => c.key);
const ORDER = [...WRITTEN].sort((a, b) => (CHAPTER_KINDS as Record<string, string[]>)[a]!.length - (CHAPTER_KINDS as Record<string, string[]>)[b]!.length);
const keyOf = (prompt: string): string | undefined => (CHAPTERS as { key: string; title: string }[]).find((c) => prompt.startsWith(`Chapter: ${c.title}\n`))?.key;
let asked: (string | undefined)[] = [], systems: string[] = [];

const out: string[] = [], says: string[] = [];
const leg = (name: string, f: () => Promise<void>) => f().then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };

mkdirSync(join(T, "api"), { recursive: true });
const repo = realpathSync(join(T, "api"));
const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a]);
git("init", "-q"); writeFileSync(join(repo, "README.md"), "# Api\n\nThis product keeps orders. A buyer places an order and a seller ships it.\n"); git("add", "README.md"); git("commit", "-qm", "a");
git("remote", "add", "origin", "https://example.invalid/acme/api.git");

const app = createApp({ dbPath: join(T, "control.db"), repoDir: repo, answerDir: join(T, "a"), loopbackOnly: false, token: "book-owner", tenancy: true, owner: "owner" });
const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.app.fetch });
ten.createOrg(app.db, { id: "acme" }); ten.addProjectRepos(app.db, { orgId: "acme", repos: ["acme/api"] });
ten.createUser(app.db, { id: "ada" }); ten.setMembership(app.db, { orgId: "acme", userId: "ada", role: "admin" });
const A = ten.createToken(app.db, { orgId: "acme", name: "t-ada", userId: "ada" }).token as string;
const service = ten.createToken(app.db, { orgId: "acme", name: "svc", role: "admin" }).token as string;
ten.createUser(app.db, { id: "mel" }); ten.setMembership(app.db, { orgId: "acme", userId: "mel", role: "member" });
const M = ten.createToken(app.db, { orgId: "acme", name: "t-mel", userId: "mel" }).token as string;
const sql = app.db.$client;
sql.query("insert or ignore into local_repos (source_id, realpath, name, discovered_at) values ('api', ?, 'api', ?)").run(repo, new Date().toISOString());

let calls = 0, failAt = 0, hold: Promise<void> | null = null;
__setBookAskForTests(async (system: string, prompt: string) => {
  asked.push(keyOf(prompt)); systems.push(system);
  const n = ++calls;
  if (hold) await hold;
  if (n === failAt) return { text: null, usd: null, why: "stand-in failure" };
  return { text: JSON.stringify({ paragraphs: [{ text: "A buyer places an order.", from: [1] }, { text: "A seller ships it.", from: [1] }] }), usd: 0.01, why: null };
});

const api = async (method: string, path: string, tok: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${s.port}${path}`, { method, headers: { authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = (await r.json().catch(() => null)) as any;
  for (const v of [j?.say, j?.job?.say, j?.plan?.say]) if (v) says.push(v);
  return { status: r.status, json: j };
};
const make = (more: object = {}, tok = A) => api("POST", "/v1/book/make", tok, { repo: "acme/api", ...more });
const read = async () => (await api("GET", "/v1/book?repo=acme/api", A)).json;
const rows = () => (sql.query("select count(*) n from book_sections").get() as { n: number }).n;
const wipe = () => { sql.query("delete from book_sections").run(); calls = 0; failAt = 0; };

await leg("plan starts nothing", async () => {
  const r = await make();
  eq([r.status, !!r.json.plan, rows(), calls], [200, true, 0, 0], "plan");
});
await leg("agent cannot write", async () => { eq((await make({ yes: true }, service)).status, 403, "status"); });
await leg("who may not start work cannot spend on a book", async () => {
  eq([(await make({ yes: true }, M)).status, calls, (await api("GET", "/v1/book?repo=acme/api", M)).json.can.make], [403, 0, false], "member");
});
await leg("a stop refuses", async () => {
  sql.query("insert into stops (id, kind, target, org_id, stopped_by, stopped_at) values ('s1', 'org', 'acme', 'acme', 'ada', ?)").run(new Date().toISOString());
  const r = await make({ yes: true });
  eq([r.status, r.json.code, calls], [409, "stopped", 0], "answer");
  sql.query("delete from stops").run();
});
await leg("second press", async () => {
  let free = () => {};
  hold = new Promise<void>((done) => { free = done; });
  eq((await make({ yes: true })).json.job.state, "running", "first");
  await Bun.sleep(100);
  const r = await make({ yes: true });
  eq([r.status, r.json.code, calls], [409, "writing", 1], "second");
  hold = null; free();
  await bookIdle();
});
await leg("chapters in reading order", async () => {
  const b = await read();
  const want = (CHAPTERS as { key: string }[]).map((c) => c.key).filter((k) => b.chapters.some((c: any) => c.key === k));
  eq(b.chapters.map((c: any) => c.key), want, "order");
  eq(want.filter((k) => k !== "builders"), WRITTEN, "written");
  eq(b.sections.some((x: any) => x.id.startsWith("_")), false, "job row");
});
await leg("_job is no paragraph", async () => { eq((await api("PUT", "/v1/book/sections/_job", A, { repo: "acme/api", text: "x" })).status, 404, "status"); });
await leg("an edit of a removed paragraph is gone", async () => {
  const id = (await read()).sections[0].id;
  const e = (await api("PUT", `/v1/book/sections/${id}`, A, { repo: "acme/api", text: "New words." })).json.edits[0].id;
  await Bun.sleep(20);
  await make({ yes: true }); await bookIdle();
  const r = await api("POST", `/v1/book/edits/${e}/decide`, A, { act: "start" });
  eq([r.status, r.json.code], [409, "gone"], "decide");
});
// Plant: briefOf cutting the new paragraph at 2500.
await leg("a long edit reaches the brief whole", async () => {
  const id = (await read()).sections[0].id;
  const put = await api("PUT", `/v1/book/sections/${id}`, A, { repo: "acme/api", text: `${"a ".repeat(1900)}END-OF-EDIT` });
  const all = sql.query("select id from book_edits where text like '%END-OF-EDIT'").get() as { id: string };
  const r = await api("POST", `/v1/book/edits/${all.id}/decide`, A, { act: "start" });
  eq([put.status, r.status, String(r.json.brief).includes("END-OF-EDIT"), String(r.json.brief).length <= 8000], [200, 200, true, true], "brief");
});
// Plant: decide without the set of edits being started.
await leg("a second answer while a start is being answered is refused, not told something else", async () => {
  const dir = join(T, "here"), there = join(dir, "repo"); mkdirSync(there, { recursive: true });
  for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/main/shop.git"]]) execFileSync("git", ["-C", there, ...a]);
  let free = () => {};
  const gate = new Promise<void>((done) => { free = done; });
  const h = createApp({ dbPath: join(dir, "control.db"), repoDir: there, answerDir: join(dir, "a"), loopbackOnly: true, token: "here-owner", tenancy: true, queue: false, owner: "owner",
    spawnImpl: (async () => { await gate; return { error: "could not start loki" }; }) as never });
  const hs = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: h.app.fetch });
  const hsql = h.db.$client, org = (hsql.query("select id from orgs where owner = 1").get() as { id: string }).id;
  hsql.query("insert into book_sections (org_id, repo, id, title, text, sources, commit_sha, made_at) values (?, 'main/shop', 'what-1', 'What it is', 'Old words.', '[]', null, '2026-01-01T00:00:00Z')").run(org);
  const call = async (method: string, path: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${hs.port}${path}`, { method, headers: { authorization: "Bearer here-owner", "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  try {
    const e = (await call("PUT", "/v1/book/sections/what-1", { repo: "main/shop", text: "New words." })).json.edits[0].id;
    const first = call("POST", `/v1/book/edits/${e}/decide`, { act: "start", yes: true });
    await Bun.sleep(200);
    const second = await call("POST", `/v1/book/edits/${e}/decide`, { act: "drop" });
    free();
    eq([second.status, second.json.code, (await first).json.code], [409, "starting", "not_started"], "answers");
  } finally { free(); hs.stop(true); h.close(); }
});
const jobRow = () => JSON.parse((sql.query("select text from book_sections where id = '_job'").get() as { text: string }).text);
const elsewhereRow = () => sql.query("update book_sections set text = ? where id = '_job'").run(JSON.stringify({ ...jobRow(), state: "running", pid: 1 }));
const refused = async (more: object, code: string) => { const r = await make(more); eq([r.status, r.json.code, calls], [409, code, 0], "answer"); return r; };
await leg("a write of another process reads writing elsewhere", async () => {
  elsewhereRow(); calls = 0;
  const b = await read();
  eq([b.job.state, b.job.go_on, b.job.say.startsWith("Another Hub is writing this book since"), b.say === b.job.say, typeof b.job.beat_at, calls], ["writing_elsewhere", false, true, true, "string", 0], "job");
});
await leg("a press without take over is refused", async () => {
  for (const more of [{ yes: true }, { yes: true, go_on: true }]) eq((await refused(more, "writing_elsewhere")).json.error.endsWith("press Take over the writing."), true, "say");
});
await leg("take over shows the plan first", async () => {
  const r = await make({ take_over: true });
  eq([r.status, !!r.json.plan, calls], [200, true, 0], "plan");
});
await leg("a stop refuses the take over", async () => {
  sql.query("insert into stops (id, kind, target, org_id, stopped_by, stopped_at) values ('s3', 'org', 'acme', 'acme', 'ada', ?)").run(new Date().toISOString());
  await refused({ yes: true, take_over: true }, "stopped");
  sql.query("delete from stops").run();
});
await leg("who may not start cannot take over", async () => { eq([(await make({ yes: true, take_over: true }, M)).status, calls], [403, 0], "member"); });
await leg("a third Hub that took the book over meanwhile is not taken over by the same press", async () => { // plant: drop the writer test in the claim
  const real = sql.transaction, moved = sql.query("update book_sections set text = json_set(text, '$.start', ?) where id = '_job'");
  let n = 0;
  // every transaction finds another writer than the read before it did
  (sql as any).transaction = (f: any) => { moved.run(`hub-${++n}`); return real.call(sql, f); };
  try { await refused({ yes: true, take_over: true }, "writing_elsewhere"); } finally { (sql as any).transaction = real; }
  eq([n > 0, (await read()).job.state], [true, "writing_elsewhere"], "job");
});
await leg("a writer of this computer that is gone is not called another Hub", async () => { // plant: writerGone returns false
  sql.query("update book_sections set text = json_set(text, '$.pid', 99999999) where id = '_job'").run();
  const b = await read();
  eq([b.job.state, b.job.say.startsWith("The Hub on this computer that was writing this book stopped before it was done."), "host" in b.job], ["writing_elsewhere", true, false], "job");
  elsewhereRow();
});
await leg("take over keeps the chapters", async () => {
  sql.query("delete from book_sections where id like ?").run(`${ORDER.at(-1)}-%`);
  await make({ yes: true, take_over: true }); await bookIdle();
  eq([calls, (await read()).job.state], [1, "done"], "asks");
});
await leg("nothing to take over", async () => { calls = 0; await refused({ yes: true, take_over: true }, "not_elsewhere"); });
await leg("book-cli-take-over", async () => { eq(BOOK_USAGE.includes("--take-over"), true, "usage"); });
await leg("a failed chapter keeps the earlier ones", async () => {
  wipe(); failAt = 3;
  await make({ yes: true }); await bookIdle();
  const b = await read();
  eq([b.job.state, b.chapters.map((c: any) => c.key)], ["failed", WRITTEN.slice(0, 2)], "book");
});
await leg("go on keeps chapters", async () => {
  calls = 0; failAt = 0;
  await make({ yes: true, go_on: true }); await bookIdle();
  eq([calls, (await read()).job.state], [WRITTEN.length - 2, "done"], "asks");
});
await leg("going on after a failed rewrite writes the old chapters anew", async () => {
  await Bun.sleep(20);
  calls = 0; failAt = 3;
  await make({ yes: true }); await bookIdle();
  calls = 0; failAt = 0;
  await make({ yes: true, go_on: true }); await bookIdle();
  eq(calls, WRITTEN.length - 2, "asks");
});
/** Starts a write, does f while the first model call is open, then lets it end. */
const during = async (f: () => Promise<void> | void) => {
  let free = () => {};
  hold = new Promise<void>((done) => { free = done; });
  calls = 0;
  await make({ yes: true }); await Bun.sleep(100);
  try { await f(); await Bun.sleep(20); } finally { hold = null; free(); await bookIdle(); }
};
await leg("an edit proposed while its chapter is written anew is gone", async () => {
  let e = "";
  await during(async () => { e = (await api("PUT", "/v1/book/sections/what-1", A, { repo: "acme/api", text: "Words for the old one." })).json.edits[0].id; });
  const r = await api("POST", `/v1/book/edits/${e}/decide`, A, { act: "start" });
  eq([r.status, r.json.code], [409, "gone"], "decide");
});
await leg("a stop halfway ends the write, and the log names who started it", async () => {
  await during(() => { sql.query("insert into stops (id, kind, target, org_id, stopped_by, stopped_at) values ('s2', 'org', 'acme', 'acme', 'ada', ?)").run(new Date().toISOString()); });
  sql.query("delete from stops").run();
  eq([calls, (await read()).job.state], [1, "stopped"], "job");
  const log = sql.query("select actor, result from actions where kind = 'book.make' order by rowid desc limit 2").all() as { actor: string; result: string }[];
  eq([log.map((x) => x.result), log.every((x) => x.actor !== "service:loki-hub")], [["stopped", "started"], true], "log");
});
await leg("a writer that lost its claim stores nothing", async () => {
  const kept = () => sql.query("select id, made_at from book_sections where id <> '_job' order by id").all();
  const before = kept();
  await during(() => { sql.query("update book_sections set text = json_set(text, '$.start', 'another Hub') where id = '_job'").run(); });
  eq([calls, kept()], [1, before], "store");
  eq((sql.query("select result from actions where kind = 'book.make' order by rowid desc limit 1").get() as { result: string }).result, "taken_over", "log");
});
await leg("process 1 after a restart is another writer", async () => { eq(writerOf(1).start === writerOf(1).start, false, "start"); });
await leg("raw notes of an older Loki are not shown as a book", async () => {
  wipe();
  sql.query("insert into book_sections (org_id, repo, id, title, text, sources, commit_sha, made_at) values ('acme', 'acme/api', 'wiki-architecture-1', 'Architecture', 'Old words.', '[]', null, '2026-01-01T00:00:00Z')").run();
  const b = await read();
  eq([b.sections.length, b.chapters.length, b.made_at, b.say.startsWith("No book")], [0, 0, null, true], "answer");
});
await leg("book-cli-old-hub", async () => {
  const t = bookText({ say: "x", sections: [{ id: "a", title: "T", text: "p", sources: [], made_at: "2026-01-01T00:00:00Z" }] });
  eq([t.includes("T"), t.includes("[a] p"), bookText({})], [true, true, ""], "text");
});
await leg("book-cli-clean", async () => {
  const section = { id: "what-1", title: "What it is", text: "\u001b[2J# x\n# x", sources: [{ path: "src/a.ts", symbol: "a" }], made_at: "2026-01-01T00:00:00Z" };
  const md = bookMarkdown({ chapters: [{ key: "what", title: "What it is", sections: [section] }] }, "o/r");
  eq([md.includes("\u001b"), md.split("\n").some((l: string) => l.startsWith("# x"))], [false, false], "outside text");
  const before = md.split("<details><summary>Sources</summary>")[0];
  eq([before.includes("src/a.ts"), md.includes("src/a.ts")], [false, true], "a path only under Sources");
});
const whole = async () => { wipe(); asked = []; systems = []; await make({ yes: true }); await bookIdle(); };
const oldOne = (...keys: string[]) => { for (const k of keys) sql.query("update book_sections set commit_sha = null where id like ?").run(`${k}-%`); calls = 0; asked = []; systems = []; };
const shas = (but: string) => sql.query("select id, commit_sha, made_at from book_sections where id <> '_job' and id not like ? and id not like 'builders-%' order by id").all(`${but}-%`);
const TITLE = (k: string) => (CHAPTERS as { key: string; title: string }[]).find((c) => c.key === k)!.title;
await leg("a full write asks in the order of writing", async () => {
  await whole();
  const b = await read();
  eq([asked, b.job.keys.length, b.job.of, b.older, b.language], [ORDER, b.job.of, WRITTEN.length, [], "english"], "write");
});
await leg("a commit makes chapters older, named by title", async () => {
  writeFileSync(join(repo, "README.md"), "# Api\n\nThis product keeps orders and returns. A buyer places an order and a seller ships it.\n"); git("add", "README.md"); git("commit", "-qm", "b");
  const b = await read();
  eq([b.older.length > 0, b.say.endsWith(`older than the code: ${b.older.map((o: any) => o.title).join(", ")}.`)], [true, true], "answer");
});
await leg("only older writes those alone", async () => {
  await whole(); oldOne("who");
  const before = shas("who");
  const plan = await make({ only: "older" });
  eq([plan.json.plan.chapters, calls], [[TITLE("who")], 0], "plan");
  await make({ only: "older", yes: true }); await bookIdle();
  eq([calls, asked, shas("who")], [1, ["who"], before], "write");
});
await leg("none older starts nothing", async () => {
  calls = 0;
  const kept = () => [sql.query("select text from book_sections where id = '_job'").get(), sql.query("select count(*) n from actions where kind = 'book.make'").get()];
  const before = kept();
  const r = await make({ only: "older", yes: true });
  eq([r.status, r.json.say, calls, kept()], [200, "No chapter is older than the code. Nothing was written.", 0, before], "answer");
});
await leg("older during a write is refused", async () => {
  await during(async () => { const r = await make({ only: "older", yes: true }); eq([r.status, r.json.code], [409, "writing"], "second"); });
});
await leg("going on keeps the part and the language", async () => {
  await whole();
  const english = systems[0];
  oldOne("who", "words"); failAt = 1;
  await make({ only: "older", language: "documents", yes: true }); await bookIdle();
  calls = 0; failAt = 0; systems = [];
  eq([(await make({ go_on: true })).json.plan.chapters, calls], [[TITLE("who"), TITLE("words")], 0], "the plan of going on");
  await make({ yes: true, go_on: true }); await bookIdle();
  const job = (await read()).job;
  eq([calls, job.language, job.keys, systems[0] === english], [2, "documents", ["who", "words"], false], "go on");
});
await leg("only takes older", async () => { eq((await make({ only: "x" })).status, 400, "status"); });
await leg("book-cli-older", async () => {
  const t = bookText({ older: [{ title: "Who uses it", changed: ["\u001b[2Ja.ts", "b.ts", "c.ts", "d.ts"] }] });
  eq([t.includes("\u001b"), t.includes("Older than the code: Who uses it ([2Ja.ts, b.ts, c.ts and 1 more)")], [false, true], "line");
});
await leg("no path in say", async () => { eq(says.filter((t) => /\/\w+\.|loki /.test(t)), [], "says"); });

s.stop(true); app.close();
console.log(out.join("\n"));
process.exit(out.some((l) => l.startsWith("FAIL")) ? 1 : 0);
