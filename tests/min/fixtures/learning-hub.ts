// The night rows of the Hub's learning routes (13.22.0, packages/control-plane routes/improve.ts: GET /v1/learning and the four acts). A Hub on a store of
// its own, with stub functions behind the route's one seam (learningIo), so no loop, policy or record of a real repository is read. Prints "PASS <row>" or
// "FAIL <row>: why". Run by tests/min/control-ui.sh. New file: no fixture drove these routes.
// Usage: bun --no-env-file learning-hub.ts <repo root> <workdir>
//
// Plants (each alone, its row red, then restored): H1 answer local true with no checkout; H2 drop the person check in act(), so a service token allows a kind;
// H3 drop sameOrigin; H4 inOrg answers true; H5 a second audit row on success; H6 can_act always true; H7 answer 200 when the function refused; H8 one try
// around all three reads; H9 remove one of the five ROUTE_SCOPES rows.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = process.argv[3]!, CP = join(ROOT, "packages/control-plane/src");
process.env["LOKI_WORKSPACE_FILE"] = join(T, "workspace.json");
const { createApp } = await import(join(CP, "server/app.ts"));
const { ROUTE_SCOPES } = await import(join(CP, "server/auth.ts"));
const { learningIo, NO_CHECKOUT } = await import(join(CP, "server/routes/improve.ts"));
const ten = await import(join(CP, "db/tenancy.ts"));
const { mintAgentToken } = await import(join(ROOT, "loki-ts/src/util/agent_identity.ts"));

let bad = 0;
const row = async (name: string, f: () => Promise<void>): Promise<void> => {
  try { await f(); console.log(`PASS ${name}`); } catch (e) { bad++; console.log(`FAIL ${name}: ${(e as Error).message}`); }
};
const eq = (a: unknown, b: unknown, w: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };

const UNDER = "docs: 3 of the 10 settled changes that are needed; 3 reviewed or checked and stood, none taken back. Not enough yet.";
const calls: string[] = [];
let signed = "";
const loop = () => ({ mode: "observe", candidates: [{ id: "c-1", can: ["try"] }] });
const alone = () => ({ repo: "acme/api", kinds: [{ category: "docs", can: ["allow"] }], say: "none", log: [] });
Object.assign(learningIo, {
  loopView: async () => loop(),
  decide: async (_d: string, id: string, what: string) => { calls.push(`${what} ${id}`); return { ok: true, say: `${what} ${id} done` }; },
  aloneState: async () => alone(),
  allowAlone: async (_d: string, kind: string, by: string) => { calls.push(`allow ${kind}`); signed = by; return kind === "docs" ? { ok: false, say: UNDER } : { ok: true, say: `${kind} allowed` }; },
  takeBackAlone: async (_d: string, kind: string) => { calls.push(`take-back ${kind}`); return { ok: true, say: `${kind} taken back`, reach_complete: kind !== "tests" }; },
  cardParts: async () => null,
});

const OWNER = "learning-hub-owner", SHA = createHash("sha256").update(OWNER).digest("hex");
const repoDir = join(T, "api");
// a real repository: the delivery page asks git for the origin of a folder before it does anything in it
for (const args of [["init", "-q", "-b", "main", repoDir], ["-C", repoDir, "remote", "add", "origin", "https://github.com/acme/api.git"]]) Bun.spawnSync(["git", ...args]);
const hub = createApp({ dbPath: join(T, "control.db"), repoDir: T, answerDir: join(T, "a"), loopbackOnly: false, token: OWNER, tenancy: true, owner: "owner" });
const sqlite = hub.db.$client;
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: hub.app.fetch });
ten.createOrg(hub.db, { id: "acme" }); ten.addProjectRepos(hub.db, { orgId: "acme", repos: ["acme/api", "acme/web"] });
ten.createOrg(hub.db, { id: "beta" }); ten.addProjectRepos(hub.db, { orgId: "beta", repos: ["beta/app"] });
sqlite.query("insert into local_repos (source_id, realpath, name, discovered_at) values (?, ?, ?, ?)").run("s-api", repoDir, "api", new Date().toISOString());
const person = (org: string, id: string, role: string): string => {
  ten.createUser(hub.db, { id }); ten.setMembership(hub.db, { orgId: org, userId: id, role });
  return ten.createToken(hub.db, { orgId: org, name: `t-${id.slice(0, 40)}`, userId: id }).token as string;
};
const api = async (method: string, path: string, tok: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { authorization: `Bearer ${tok}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
};
const WRITES: [path: string, body: Record<string, unknown>, kind: string, target: string][] = [
  ["/v1/learning/lessons/c-1/try", { repo: "acme/api" }, "learning.lesson.try", "acme/api/c-1"],
  ["/v1/learning/lessons/c-1/take-back", { repo: "acme/api" }, "learning.lesson.take_back", "acme/api/c-1"],
  ["/v1/learning/lessons/c-1/accept", { repo: "acme/api" }, "learning.lesson.accept", "acme/api/c-1"],
  ["/v1/learning/lessons/c-1/refuse", { repo: "acme/api" }, "learning.lesson.refuse", "acme/api/c-1"],
  ["/v1/learning/alone/allow", { repo: "acme/api", kind: "tests" }, "learning.alone.allow", "acme/api/tests"],
  ["/v1/learning/alone/take-back", { repo: "acme/api", kind: "tests" }, "learning.alone.take_back", "acme/api/tests"],
];
const rows = () => sqlite.query("select kind, target, result, detail from actions where kind like 'learning.%' order by id").all() as { kind: string; target: string; result: string; detail: string }[];

await row("H1 a repository with no checkout answers local false with the sentence", async () => {
  const r = await api("GET", "/v1/learning?repo=acme/web", OWNER);
  const { read, review_notes, reviewer_scores, dropped, ...rest } = r.json;
  eq([r.status, rest], [200, { repo: "acme/web", local: false, say: NO_CHECKOUT }], "answer");
  eq([read.changes, read.notes_waiting, review_notes, reviewer_scores, dropped], [0, 0, [], null, []], "and nothing is made up about its reviews");
});
await row("H2 a service token and an agent credential get 403 on each of the four writes, and nothing is done", async () => {
  const service = ten.createToken(hub.db, { orgId: "acme", name: "a-admin", role: "admin" }).token as string;
  const agent = mintAgentToken(SHA, { v: 1, run: "r1", session: "it1", for: "ada", exp: Math.floor(Date.now() / 1000) + 600, role: "builder" });
  const before = calls.length;
  for (const [path, body] of WRITES) {
    const s = await api("POST", path, service, body);
    eq([s.status, s.json?.code], [403, "person_only"], `service ${path}`);
    const a = await api("POST", path, agent, body);
    eq([a.status, a.json?.code], [403, "scope_missing"], `agent ${path}`); // the guard refuses an agent before the route: it reads and nothing else
  }
  eq(calls.length, before, "no act reached loki-ts");
});
await row("H3 another origin gets 403", async () => {
  for (const [path, body] of WRITES) {
    const r = await api("POST", path, OWNER, body, { origin: "http://elsewhere.example" });
    eq([r.status, r.json?.code], [403, "origin_not_allowed"], path);
  }
});
await row("H4 a user of another organisation gets 404 on read and write", async () => {
  const bo = person("beta", "bo", "admin");
  const g = await api("GET", "/v1/learning?repo=acme/api", bo);
  eq([g.status, g.json?.code], [404, "repo_not_found"], "read");
  for (const [path, body] of WRITES) {
    const r = await api("POST", path, bo, body);
    eq([r.status, r.json?.code], [404, "repo_not_found"], path);
  }
});
await row("H5 each write leaves exactly one audit row with its kind and say", async () => {
  const ada = person("acme", "ada", "admin");
  for (const [path, body, kind, target] of WRITES) {
    const before = rows().length;
    const r = await api("POST", path, ada, body);
    eq(r.status, 200, path);
    const added = rows().slice(before);
    eq(added.length, 1, `rows for ${path}`);
    eq([added[0]!.kind, added[0]!.target, added[0]!.result], [kind, target, "ok"], "row");
    eq(JSON.parse(added[0]!.detail), { trace_id: null, source: null, run: null, goal: null, work: null, session: null, say: r.json.say }, "detail");
  }
});
await row("H6 a viewer gets can_act false and every can empty", async () => {
  const r = await api("GET", "/v1/learning?repo=acme/api", person("acme", "vi", "viewer"));
  eq([r.status, r.json.can_act, r.json.loop.candidates[0].can, r.json.alone.kinds[0].can], [200, false, [], []], "viewer");
  const o = await api("GET", "/v1/learning?repo=acme/api", OWNER);
  eq([o.json.can_act, o.json.loop.candidates[0].can, o.json.alone.kinds[0].can], [true, ["try"], ["allow"]], "owner");
});
await row("H7 an allow under the bar answers 409 with the record's sentence", async () => {
  const r = await api("POST", "/v1/learning/alone/allow", OWNER, { repo: "acme/api", kind: "docs" });
  eq([r.status, r.json.error, r.json.code], [409, UNDER, "refused"], "answer"); // the four plain parts of every error came with 13.18.0 and are read by the error-words legs
  eq(rows().at(-1)!.result, "refused", "audit row");
});
await row("H10 an allow is signed with a name the signed record takes: the signed-in person's own", async () => { // plant: pass the actor's label (user:cy@acme), which no signed line takes
  const r = await api("POST", "/v1/learning/alone/allow", person("acme", "cy", "admin"), { repo: "acme/api", kind: "tests" });
  eq([r.status, signed], [200, "cy"], "signed by");
});
await row("H11 a person who is no administrator is not offered an allow and is refused one, and may still take back", async () => { // plant: the allow route's scope back to work:start
  const di = person("acme", "di", "operator");
  const g = await api("GET", "/v1/learning?repo=acme/api", di);
  eq([g.json.can_act, g.json.loop.candidates[0].can, g.json.alone.kinds[0].can], [true, ["try"], []], "offered");
  const no = await api("POST", "/v1/learning/alone/allow", di, { repo: "acme/api", kind: "tests" });
  eq(no.status, 403, "allow");
  const back = await api("POST", "/v1/learning/alone/take-back", di, { repo: "acme/api", kind: "tests" });
  eq([back.status, back.json.ok, back.json.reach_complete], [200, true, false], "policy taken back, cancellation incomplete");
  const complete = await api("POST", "/v1/learning/alone/take-back", di, { repo: "acme/api", kind: "docs" });
  eq([complete.status, complete.json.ok, complete.json.reach_complete], [200, true, true], "all known requests reached");
});
await row("H8 a failing loopView leaves loop null and alone still there", async () => {
  Object.assign(learningIo, { loopView: async () => { throw new Error("the ledger is unreadable"); } });
  const r = await api("GET", "/v1/learning?repo=acme/api", OWNER);
  eq([r.status, r.json.loop, typeof r.json.loop_say, r.json.alone?.kinds.length], [200, null, "string", 1], "answer");
});
// the reviewer's test cases: a taken back note and its case file in the repository's record, under a home of this run
process.env["HOME"] = join(T, "home");
const { repoRecord } = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
const { proposeFromTakenBack } = await import(join(ROOT, "loki-ts/src/util/pr_lessons.ts"));
const { existsSync, readFileSync } = await import("node:fs");
proposeFromTakenBack(repoDir, { run_id: "r9", pr: "acme/api#41", pr_url: "https://github.com/acme/api/pull/41", how: "reverted", title: "Add an export", files: ["a.ts"] });
const evalHome = join(repoRecord(repoDir).dir, "review-eval");
mkdirSync(join(evalHome, "cases"), { recursive: true });
const noteId = `tb-${createHash("sha256").update("acme/api#41").digest("hex").slice(0, 12)}`, casePath = join(evalHome, "cases", `${noteId}.json`);
writeFileSync(casePath, JSON.stringify({ format: "loki-review-eval-case/1", id: noteId, repository: "acme/api", base: "a".repeat(40), head: "b".repeat(40), kind: "bug", bug: "Add an export", fix: { commit: "c".repeat(40), files: [{ path: "a.ts", lines: [[1, 2]] }] }, source: "taken back", held_back: false, date: "2026-12-01", confirmed: false, method: "taken-back" }));
const caseNote = async () => ((await api("GET", "/v1/learning?repo=acme/api", OWNER)).json.review_notes as any[]).find((n) => n.id === noteId);
const press = (tok: string, shown: string) => api("POST", `/v1/learning/reviews/${noteId}/case`, tok, { repo: "acme/api", shown });
await row("H19 a service token and an agent credential cannot confirm a case, and the file stays", async () => { // plant: drop the person check in act()
  eq((await caseNote()).case.state, "proposed", "state");
  const shown = (await caseNote()).case.shown, before = readFileSync(casePath, "utf8");
  const s = await press(ten.createToken(hub.db, { orgId: "acme", name: "c-admin", role: "admin" }).token as string, shown);
  eq([s.status, s.json?.code], [403, "person_only"], "service");
  eq((await press(mintAgentToken(SHA, { v: 1, run: "r1", session: "it1", for: "ada", exp: Math.floor(Date.now() / 1000) + 600, role: "builder" }), shown)).status, 403, "agent");
  eq(readFileSync(casePath, "utf8"), before, "file");
});
await row("H20 a changed case is refused; a person's press confirms it and writes the audit row", async () => {
  const no = await press(OWNER, "0".repeat(64));
  eq([no.status, no.json.error], [409, "This case changed since you read it. Read it again."], "changed");
  eq((await press(OWNER, (await caseNote()).case.shown)).status, 200, "press");
  eq([JSON.parse(readFileSync(casePath, "utf8")).confirmed, (await caseNote()).case.state], [true, "confirmed"], "confirmed");
  eq([rows().at(-1)!.kind, rows().at(-1)!.result], ["learning.review.case", "ok"], "audit row");
});
await row("H21 scores of another format answer null, and a cost that was not measured stays null", async () => {
  const scores = async () => (await api("GET", "/v1/learning?repo=acme/api", OWNER)).json.reviewer_scores;
  writeFileSync(join(evalHome, "scores.json"), JSON.stringify({ format: "other/1", at: "2026-12-23", cases: 1, rows: [] }));
  eq(await scores(), null, "other format");
  const line = { arm: "A", model: null, runs: 1, found: 0, of: 1, extra: null, usd: null };
  writeFileSync(join(evalHome, "scores.json"), JSON.stringify({ format: "loki-review-eval-scores/1", at: "2026-12-23", cases: 1, rows: [line] }));
  eq((await scores()).rows, [line], "rows");
});
await row("H22 reading the page makes no record of the repository", async () => { // plant: find the folder with repoRecord
  const held = process.env["HOME"], fresh = join(T, "home-read");
  process.env["HOME"] = fresh;
  try {
    const r = await api("GET", "/v1/learning?repo=acme/api", OWNER);
    eq([r.status, r.json.reviewer_scores, existsSync(join(fresh, ".loki", "repos"))], [200, null, false], "read");
  } finally { process.env["HOME"] = held; }
});
// a note with a yes: what it replaces, and the yes taken back. The store is the real one, under the home of this run.
const { lessonsPath, loadLessons, retrieveLessons, textSha } = await import(join(ROOT, "loki-ts/src/util/pr_lessons.ts"));
const stored = (id: string, n: number, text: string, state: string) => ({ id, text, source: { pr: `acme/api#${n}`, pr_url: `https://github.com/acme/api/pull/${n}`, comment_url: "", kind: "review_comment", author: "c" }, learned_at: "2026-12-01T00:00:00Z", uses: [], approval: { state, text_sha256: textSha(text) } });
const OLDER = "prl-00000000000a", NEWER = "prl-00000000000b", oldText = "Return the divide error as a value", newText = "Throw the divide error, never return it";
const seedNotes = (): void => writeFileSync(lessonsPath(repoDir), JSON.stringify({ version: 2, lessons: [stored(OLDER, 51, oldText, "approved"), stored(NEWER, 52, newText, "proposed")] }));
const learnt = async (): Promise<any> => (await api("GET", "/v1/learning?repo=acme/api", OWNER)).json;
const yes = (body: Record<string, unknown>, tok = OWNER) => api("POST", `/v1/learning/reviews/${NEWER}/approve`, tok, { repo: "acme/api", ...body });
const readByRuns = (): string => { process.env["LOKI_PR_LESSONS"] = "1"; try { return retrieveLessons(repoDir, "the divide error", 20).map((l: { id: string }) => l.id.slice(-1)).sort().join(""); } finally { delete process.env["LOKI_PR_LESSONS"]; } };
await row("H23 a yes names the older note it replaces: that one is listed as replaced and by which words, and no run reads it", async () => { // plant: the approve route calls approveLesson with no `said`
  seedNotes();
  eq([(await learnt()).approved.map((n: any) => [n.id, n.read, n.say]), readByRuns()], [[[OLDER, true, "Later runs read it."]], "a"], "before");
  const unknown = await yes({ shown: textSha(newText), replaces: ["prl-ffffffffffff"] });
  eq([unknown.status, loadLessons(repoDir)[1].approval.state], [409, "proposed"], "a note that is not listed");
  const r = await yes({ shown: textSha(newText), replaces: [OLDER] });
  eq([r.status, r.json.say], [200, "Approved. Later runs here are told this once, at their start. The older note is kept, and no run reads it."], "press");
  eq((await learnt()).approved.map((n: any) => [n.id, n.read, n.say]), [[OLDER, false, `Replaced by: "${newText}". No run reads this one.`], [NEWER, true, `Later runs read it. It replaces: "${oldText}".`]], "listed");
  eq(readByRuns(), "b", "read by runs");
});
await row("H24 the yes is taken back by a person only: the note waits again and the older one is read again", async () => { // plant: takeBackYes answers with no takeBackApproval
  const agent = mintAgentToken(SHA, { v: 1, run: "r1", session: "it1", for: "ada", exp: Math.floor(Date.now() / 1000) + 600, role: "builder" });
  eq([(await yes({ undo: true }, agent)).status, readByRuns()], [403, "b"], "agent");
  const r = await yes({ undo: true });
  eq([r.status, r.json.say], [200, "Taken back. The note waits for a yes again, and no run reads it until then. The older note it replaced is not replaced any more."], "press");
  const now = await learnt();
  eq([now.approved.map((n: any) => [n.id, n.read]), now.review_notes.map((n: any) => n.id), readByRuns()], [[[OLDER, true]], [NEWER], "a"], "after");
  eq([rows().at(-1)!.kind, rows().at(-1)!.result, (await yes({ undo: true })).status], ["learning.review.take_back", "ok", 409], "audit row, and a second press");
});
await row("H25 a yes may carry an end: the list says when it ends or why no run reads it, and a word that is no end is refused", async () => { // plant: saidWith leaves `until` out
  seedNotes();
  const no = await yes({ shown: textSha(newText), until: "soon" });
  eq([no.status, no.json.error.startsWith("Not approved: an end is a day"), loadLessons(repoDir)[1].approval.state], [409, true, "proposed"], "no end");
  const r = await yes({ shown: textSha(newText), until: "2999-01-31" });
  eq([r.status, r.json.say], [200, "Approved. Later runs here are told this once, at their start. Its last day is 2999-01-31."], "press");
  eq((await learnt()).approved[1].say, "Later runs read it. Its last day is 2999-01-31.", "ahead");
  const ls = loadLessons(repoDir); ls[1].approval.until = { date: "2026-01-31" }; ls[0].approval.until = { package: "widget", version: "19" };
  writeFileSync(lessonsPath(repoDir), JSON.stringify({ version: 2, lessons: ls }));
  eq((await learnt()).approved.map((n: any) => [n.read, n.say]), [[true, "Later runs read it. Its end, widget@19, cannot be read (no manifest at the root of this project names the package), so runs still read it."], [false, "Ended: its last day was 2026-01-31. No run reads it."]], "unread and past");
  eq(readByRuns(), "a", "read by runs");
});
await row("H9 the routes each have a scope row", async () => {
  eq((ROUTE_SCOPES as [string, string, string][]).filter(([, p]) => p.startsWith("/v1/learning")), [
    ["GET", "/v1/learning", "runs:read"],
    ["POST", "/v1/learning/lessons/:id/try", "work:start"],
    ["POST", "/v1/learning/lessons/:id/take-back", "work:start"],
    ["POST", "/v1/learning/lessons/:id/accept", "work:start"],
    ["POST", "/v1/learning/lessons/:id/refuse", "work:start"],
    ["POST", "/v1/learning/reviews/:id/approve", "work:start"],
    ["POST", "/v1/learning/reviews/:id/drop", "work:start"],
    ["POST", "/v1/learning/reviews/:id/case", "work:start"],
    ["POST", "/v1/learning/alone/allow", "org:admin"],
    ["POST", "/v1/learning/alone/take-back", "work:start"],
  ], "rows");
});
// delivery and journeys (routes/ship.ts, 13.23.0): the command and the two views are stood in for, so nothing runs
const { deliveryIo } = await import(join(CP, "server/routes/ship.ts"));
const ran: string[][] = [];
Object.assign(deliveryIo, {
  run: async (argv: string[]) => (ran.push(argv), { exit: 0, stdout: `{"ok":true,"say":"done"}\n`, stderr: "" }),
  deliveryOf: async () => ({ repo: "acme/api", say: "Never turned on.", can: ["on", "off"], changes: [{ change: "1", steps: [{ n: 0, can_undo: true }] }], batches: [], taken_back: [] }),
  journeysState: () => ({ repo: "acme/api", journeys: [{ id: "buy", review: "a".repeat(64), coverage: { cases: [{ body: "example for admins" }] }, say: "Proposed.", can: ["confirm", "remove", "check"] }], can: ["propose"], say: "none" }),
});
await row("H12 a person who may start work is refused delivery on, journey confirm and journey remove, and may turn delivery off", async () => { // plant: give the three scope rows work:start and drop the handler's role check
  const em = person("acme", "em", "operator");
  for (const path of ["/v1/ship/delivery/on", "/v1/ship/journeys/confirm", "/v1/ship/journeys/remove"]) eq((await api("POST", path, em, { repo: "acme/api", id: "buy" })).status, 403, path);
  eq(ran.length, 0, "no command ran");
  const off = await api("POST", "/v1/ship/delivery/off", em, { repo: "acme/api" });
  eq([off.status, ran.at(-1)!.slice(1)], [200, ["deliver", "off", "--by", "em", "--json"]], "off");
});
await row("H13 an agent credential gets 403 on every delivery and journey act", async () => {
  const agent = mintAgentToken(SHA, { v: 1, run: "r1", session: "it1", for: "ada", exp: Math.floor(Date.now() / 1000) + 600, role: "builder" });
  const before = ran.length;
  for (const path of ["delivery/on", "delivery/off", "delivery/undo", "delivery/merge", "delivery/merge-many", "delivery/unmerge", "delivery/yes", "delivery/wrong-call", "journeys/propose", "journeys/confirm", "journeys/remove", "journeys/check"])
    eq((await api("POST", `/v1/ship/${path}`, agent, { repo: "acme/api" })).status, 403, path);
  eq(ran.length, before, "no command ran");
});
await row("H17 a merge of a change this Hub does not know, or of another organisation's repository, runs no command", async () => { // plant: pass the change on without looking it up
  const before = ran.length, jo = person("acme", "jo", "operator"), body = { change: "7", head: "a".repeat(40) };
  for (const path of ["merge", "unmerge"]) {
    eq((await api("POST", `/v1/ship/delivery/${path}`, jo, { ...body, repo: "acme/api" })).status, 400, `${path} unknown`);
    eq((await api("POST", `/v1/ship/delivery/${path}`, jo, { ...body, repo: "beta/app" })).status, 404, `${path} other organisation`);
  }
  const items = [{ change: "7", head: "a".repeat(40) }], many = (over: object) => api("POST", "/v1/ship/delivery/merge-many", jo, { repo: "acme/api", items, yes: true, ...over });
  eq((await many({})).json.left?.map((x: { code: string }) => x.code), ["not_ready"], "merge-many unknown");
  eq([(await many({ repo: "beta/app" })).status, (await many({ yes: "true" })).status, (await many({ items: [] })).status], [404, 400, 400], "merge-many other organisation, no yes, no change");
  eq(ran.length, before, "no command ran");
});
await row("H18 a kind is offered to merge alone only when it earned it and nobody allowed it or took it back, and the card opens the tab where it is taken back", async () => { // plant: a link to a page that does not exist; drop the taken_back test
  const { needsOfAlone } = await import(join(CP, "server/routes/needs.ts"));
  const kind = (category: string, more: Record<string, unknown> = {}) => ({ category, allowed: false, taken_back: null, record: { meets: true, say: "earned" }, ...more });
  const cards = needsOfAlone("acme/api", [kind("docs"), kind("tests", { allowed: true }), kind("code", { taken_back: { at: "", why: "" } }), kind("schema"), kind("user-interface", { record: { meets: false, say: "" } })]);
  eq(cards.map((n: any) => [n.id, n.link]), [["alone:acme/api:docs", "#repo/acme%2Fapi/knowledge"]], "cards");
});
await row("H14 a viewer's GET of delivery and of journeys carries no act", async () => { // plant: answer the view as read
  const wi = person("acme", "wi", "viewer");
  const d = await api("GET", "/v1/ship/delivery?repo=acme/api", wi);
  eq([d.status, d.json.can, d.json.changes[0].steps[0].can_undo], [200, [], false], "delivery");
  const j = await api("GET", "/v1/ship/journeys?repo=acme/api", wi);
  eq([j.status, j.json.can, j.json.journeys[0].can], [200, [], []], "journeys");
});
await row("H14b only an administrator sees customer examples and the reviewed version travels with the decision", async () => {
  const read = (role: string) => api("GET", "/v1/ship/journeys?repo=acme/api", person("acme", role, role));
  for (const role of ["viewer", "operator"]) {
    const j = (await read(role)).json.journeys[0];
    eq(["coverage" in j, "review" in j], [false, false], role);
  }
  const j = (await read("admin")).json.journeys[0];
  eq([j.coverage.cases[0].body, j.review], ["example for admins", "a".repeat(64)], "reviewable");
  const admin = person("acme", "lea", "admin");
  for (const verb of ["confirm", "remove"]) {
    const submit = (review?: unknown) => api("POST", "/v1/ship/journeys/" + verb, admin, { repo: "acme/api", id: "buy", review });
    const before = ran.length;
    for (const bad of [undefined, "x".repeat(64), [j.review]]) eq((await submit(bad)).status, 400, "unreviewed");
    eq(ran.length, before, "no command");
    eq((await submit(j.review)).status, 200, "reviewed");
    eq(ran.at(-1)!.slice(1), ["journeys", verb, "buy", "--review", j.review, "--by", "lea", "--json"], "pin through to writer");
  }
});
const { needsOfDelivery } = await import(join(CP, "server/routes/needs.ts"));
const staged = () => ({
  repo: "github.com/acme/api", state: { on: true, targets: ["web"] }, can: ["off"], failing: [], taken_back: [],
  changes: [{ change: "1", pr_url: "https://github.com/acme/api/pull/1", title: "Add an export.", state: "waiting_for_yes", waits: null, run_id: "r1", steps: [{ n: 1, state: "waiting_for_yes", at: "2026-12-22T09:00:00Z" }] }],
  batches: [{ target: "web", commit: "a".repeat(40), target_sha256: "d".repeat(64), changes: ["1"], approvers: ["ana"], rehearsal: false, say: "" }],
});
const approval = (v: ReturnType<typeof staged>, by: string) => ({ ...needsOfDelivery("acme/api", v, by)[0].actions[0].body, confirm: "production" });
await row("H15b a stale batch, changed permission, stop or hold rejects production before any delivery command", async () => {
  const { stopNow, liftStop } = await import(join(CP, "server/stopper.ts"));
  const before = ran.length, who = person("acme", "ana", "admin"), saved = deliveryIo.deliveryAsks;
  let v = staged();
  const body = approval(v, "ana");
  const submit = async (want: string, data = body, token = who) => {
    const r = await api("POST", "/v1/ship/delivery/yes", token, data);
    eq([r.status, r.json.code, ran.length], [want === "bad_request" ? 400 : 409, want, before], want);
    v = staged();
  };
  try {
    deliveryIo.deliveryAsks = () => v;
    await submit("bad_request", { ...body, confirm: "yes" });
    await submit("bad_request", { ...body, digest: undefined });
    await submit("not_an_approver", body, person("acme", "walt", "admin"));
    v.batches = []; await submit("batch_changed");
    v.batches[0]!.target_sha256 = "b".repeat(64); await submit("batch_changed");
    v.batches[0]!.commit = "c".repeat(40); await submit("batch_changed");
    v.batches[0]!.approvers = ["walt"]; await submit("batch_changed");
    v.batches[0]!.rehearsal = true; await submit("batch_changed");
    v.batches[0]!.changes.push("2"); await submit("batch_changed");
    v.state.on = false; await submit("batch_held");
    v.state.targets = ["api"]; await submit("batch_held");
    v.changes[0]!.state = "stopped"; await submit("batch_held");
    Object.assign(v.changes[0]!, { waits: "A journey failed." }); await submit("batch_held");
    Object.assign(v, { failing: [{ change: "31" }] }); await submit("batch_held");
    for (const [kind, target] of [["all", "*"], ["org", "acme"], ["run", "r1"]]) {
      const stop = await stopNow(sqlite, { kind, target, org: kind === "all" ? null : "acme", reason: "fixture", by: "ana", driver: null });
      try { await submit("stopped"); } finally { liftStop(sqlite, stop.id, "ana"); }
    }
    deliveryIo.deliveryAsks = () => { throw new Error("unreadable ledger"); };
    await submit("unreadable");
  } finally { deliveryIo.deliveryAsks = saved; }
});
await row("delivery on binds exactly the displayed target settings and refuses unreadable, stale or new targets before any command", async () => {
  const first = ran.length, asks = deliveryIo.deliveryAsks, who = person("acme", "mai", "admin");
  const hash = "e".repeat(64), targets = [{ name: "web", target_sha256: hash, rehearsal: true }];
  const submit = (body: object) => api("POST", "/v1/ship/delivery/on", who, { repo: "acme/api", ...body });
  const picked = { targets: ["web"], target_sha256: [hash] };
  try {
    deliveryIo.deliveryAsks = () => ({ ...staged(), can: ["on"], available_targets: targets });
    for (const bad of [{}, { targets: ["web"] }, { ...picked, merge_only: true }, { targets: ["web", "web"], target_sha256: [hash, hash] }])
      eq((await submit(bad)).status, 400, "incomplete request");
    for (const old of [{ merge_only: true }, { ...picked, target_sha256: ["a".repeat(64)] }, { ...picked, targets: ["missing"] }])
      eq((await submit(old)).status, 409, "changed destination");
    deliveryIo.deliveryAsks = () => ({ ...staged(), can: ["on"], available_targets: undefined });
    eq((await submit(picked)).status, 409, "unreadable");
    eq(ran.length, first, "no command for any rejected request");
    deliveryIo.deliveryAsks = () => ({ ...staged(), can: ["on"], available_targets: targets });
    eq((await submit(picked)).status, 200, "target accepted by the stand-in");
    eq(ran.at(-1)!.slice(1), ["deliver", "on", "--target", "web", "--sha256", hash, "--by", "mai", "--json"], "exact target and digest");
    deliveryIo.deliveryAsks = () => ({ ...staged(), can: ["on"], available_targets: [] });
    eq((await submit({ merge_only: true })).status, 200, "no configured targets");
    eq(ran.at(-1)!.slice(1), ["deliver", "on", "--merge-only", "--by", "mai", "--json"], "merge only");
  } finally { deliveryIo.deliveryAsks = asks; }
});
await row("H15 a recorded yes stays a yes when the step after it fails, its row carries the ids of the step, and a name that cannot be signed is refused", async () => { // plant: refuse on any command that is not ok; sign with the machine's account
  const run = deliveryIo.run, ids = { goal: "g1", work: "w1", run: "r1", session: null };
  Object.assign(deliveryIo, { run: async (argv: string[]) => (ran.push(argv), argv[1] === "deploy" ? { exit: 0, stdout: "Recorded.\n", stderr: "" } : { exit: 1, stdout: `${JSON.stringify({ ok: false, say: "The host did not answer.", steps: [{ change: "1", ok: true, say: "s", ids, trace_id: "t1" }] })}\n`, stderr: "" }) });
  const v = staged(), asks = deliveryIo.deliveryAsks;
  v.batches[0]!.approvers = ["gu"];
  deliveryIo.deliveryAsks = () => v;
  const body = approval(v, "gu");
  const r = await api("POST", "/v1/ship/delivery/yes", person("acme", "gu", "admin"), body);
  const last = sqlite.query("select result, detail from actions where kind = 'delivery.yes' order by id desc").get() as { result: string; detail: string }, detail = JSON.parse(last.detail);
  eq([r.status, r.json.ok, last.result, detail.trace_id, detail.run], [200, true, "ok", "t1", "r1"], "yes");
  eq(ran.at(-2)?.slice(1), ["deploy", "yes", "--target", "web", "--environment", "production", "--commit", body.commit, "--sha256", body.target_sha256, "--by", "gu", "--via", "hub"], "only the reviewed policy");
  const before = ran.length;
  const odd = await api("POST", "/v1/ship/delivery/off", person("acme", "a".repeat(90), "admin"), { repo: "acme/api" });
  eq([odd.status, odd.json.code, ran.length], [409, "name_unusable", before], "odd name");
  Object.assign(deliveryIo, { run, deliveryAsks: asks });
});
await row("H16 a delivery card names its changes and when they came to wait, opens the Delivery tab, is a button for a named approver only, and goes when a person answered", async () => { // plant: always draw the button
  const view = (answered: boolean) => ({ ...staged(), taken_back: [{ change: "1", pr_url: staged().changes[0]!.pr_url, at: "2026-12-22T09:00:00Z", say: "The change was taken back.", revert_url: null, answered }] });
  const [taken, batch] = needsOfDelivery("acme/api", view(false), "ana");
  eq([taken.title, batch.why, batch.at, batch.link, batch.actions[0].instead], ["Taken back: Add an export", "Put it live? Add an export. Target web, build aaaaaaaaaaaa.", "2026-12-22T09:00:00Z", "#repo/acme%2Fapi/delivery", null], "for the approver");
  const rehearsal = staged(); rehearsal.batches[0]!.rehearsal = true;
  const [local] = needsOfDelivery("acme/api", rehearsal, "ana");
  eq([local.title, local.why, local.actions[0].label], ["Staging rehearsal passed for web", "Rehearse production locally? Add an export. Target web, build aaaaaaaaaaaa.", "Rehearse production"], "rehearsal");
  const other = needsOfDelivery("acme/api", view(true), "bo");
  eq([other.length, other[0].actions[0].instead], [1, "The yes to production comes from ana."], "for anybody else");
});
// Plant: readReviews without the look.at half of its retry rule (a merged pull request's state is never read again, so a failed look stayed failed for ever).
await row("a merged change's review is read once; a look that failed is tried again after a restart, not on a clock", async () => {
  const { changes, prState } = await import(join(CP, "db/schema.ts")), { readReviews } = await import(join(CP, "server/routes/improve.ts"));
  const prUrl = "https://github.com/acme/api/pull/7", began = new Date(Date.now() - 60_000).toISOString();
  hub.db.insert(changes).values({ changeId: "chg-review", repo: "acme/api", status: "running", prUrl, runCount: 1, tampered: 0, partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, decisionCount: 0, approvalCount: 0, orgId: "acme" }).run();
  hub.db.insert(prState).values({ prUrl, state: "merged", checkedAt: "2026-01-01T00:00:00.000Z" }).run();
  let asked = 0, broken = true;
  learningIo.learn = async () => { asked++; if (broken) throw new Error("the code host could not be read"); return { added: 2, duplicates: 0, skipped: 0 }; };
  const look = () => sqlite.query("select state, added from learn_looks where org_id = 'acme' and pr = 7").get();
  await readReviews(hub.db, sqlite, began);
  await readReviews(hub.db, sqlite, began);
  eq([asked, look()], [1, { state: "failed", added: 0 }], "one try, then no clock");
  broken = false;
  const again = new Date(Date.now() + 1000).toISOString();
  await readReviews(hub.db, sqlite, again);
  await readReviews(hub.db, sqlite, again);
  eq([asked, look()], [2, { state: "read", added: 2 }], "after a restart, once");
});
server.stop(true);
hub.close();
process.exit(bad ? 1 : 0);
