import "./home-guard.ts";
// Connect many on the Hub (GAPS F2): the routes /v1/knowledge/connect, knownToKnowledge and addRepo's reading for search, through the real Hub app on a throwaway
// HOME. New file: no other fixture holds these routes. The organisation leg uses a local host listing and real Git checkouts.
// Usage: bun tests/min/fixtures/connect-hub.ts <repository root> <scratch folder>   (prints PASS or FAIL per leg; exit 1 on any FAIL)
// Legs (each turns red only on its own plant):
//   C1 a folder, an owner's address, a secret in an address and a bad body are answered with a sentence and nothing is added
//   C2 a list written by hand is read back with no folder path in it, counted, and shown among the open ones
//   C3 on a Hub people sign in to: an admin reads and adds, a viewer is refused, another organisation's list is not found, a folder place is refused
//   C4 knownToKnowledge connects every checkout the Hub knows and no other, a second call connects none, and a name clash says one sentence with no path
//   C5 addRepo makes the clone searchable (a source of the layer), and a failed clone adds none
// Needs the scope rows of routes/knowledge.ts in auth.ts (GET and POST /v1/knowledge/connect, GET /v1/knowledge/connect/:id: machine, and org:admin on a Hub people sign in to), and
// knowledge/connect_many.ts placeKind for the C3 folder leg.
// Plants (each restored): the clean() in routes/knowledge.ts removed -> C2; the headOf test in knownToKnowledge removed -> C4; the org:admin rows removed -> C3.
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

const root = process.argv[2]!;
const scratch = realpathSync(process.argv[3]!);
const cp = `${root}/packages/control-plane/src`;
const HOME = join(scratch, "home");
mkdirSync(HOME, { recursive: true });
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE_CODE|OPENROUTER|OPENCODE|GH_HOST|GH_TOKEN|GITHUB_TOKEN|LOKI_CONTROL_URL|LOKI_CONTROL_TOKEN|LOKI_ENTERPRISE|_LOKI)/.test(k)) delete process.env[k];
process.env.HOME = HOME;
process.env.LOKI_CONTROL = "0";
process.env.LOKI_CONTROL_ALLOW_TMP = "1"; // the made checkouts live in the temp folder, which a Hub does not list
process.env.LOKI_APPS_DIR = join(scratch, "apps");

let bad = 0;
const say = (name: string, ok: unknown, got?: unknown): void => { if (!ok) bad++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`); };
const { createApp } = await import(`${cp}/server/app.ts`);
const tn = await import(`${cp}/db/tenancy.ts`);
const people = await import(`${cp}/db/people.ts`);
const { addedRepos, addRepo, knownToKnowledge, rememberRepo } = await import(`${cp}/server/repos.ts`);
const { Knowledge } = await import(`${root}/loki-ts/src/knowledge/knowledge.ts`);
const { CodeIndex } = await import(`${root}/loki-ts/src/knowledge/code_index.ts`);
const { knowledgeDir, KnowledgeStore } = await import(`${root}/loki-ts/src/knowledge/store.ts`);
const { holdTo } = await import(`${cp}/db/company.ts`);
const { listPlace } = await import(`${root}/loki-ts/src/knowledge/connect_many.ts`);
const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };
const GIT = ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false"];
const repo = (dir: string): string => {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  writeFileSync(join(dir, "a.ts"), `export const name = ${JSON.stringify(dir.split("/").at(-1))};\n`);
  execFileSync("git", ["-C", dir, "add", "a.ts"]);
  execFileSync("git", ["-C", dir, ...GIT, "commit", "-q", "-m", "first"]);
  return realpathSync(dir);
};
const record = (id: string, org: string | null, over: Record<string, unknown> = {}): void => {
  const rows = [
    { name: "web", address: "https://host.example.test/acme/web", folder: "/private/secret/place/web", archived: false, fork: false, empty: false, size_kb: 100, state: "to_add", why: null },
    { name: "old", address: "https://host.example.test/acme/old", folder: null, archived: true, fork: false, empty: false, size_kb: 50, state: "skipped", why: "archived" },
  ];
  mkdirSync(join(knowledgeDir(), "many"), { recursive: true });
  writeFileSync(join(knowledgeDir(), "many", `${id}.json`), JSON.stringify({ schema: 1, id, place: "https://host.example.test/acme", kind: "owner", org, by: "me", at: "2026-12-22T09:00:00.000Z", listed: 2, rows, need_kb: 150, free_kb: 9999, said: "Listed: what this sign-in may read.", done_at: null, ...over }));
};
type Res = { status: number; body: any; text: string };
const call = async (a: { app: { fetch: (r: Request, e: unknown) => Promise<Response> } }, method: string, path: string, token: string, body?: unknown, json = true): Promise<Res> => {
  const r = await a.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, ...(method === "GET" || !json ? {} : { "content-type": "application/json" }), origin: "http://127.0.0.1" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), LOOP);
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text), text }; } catch { return { status: r.status, body: text, text }; }
};

// ---- the owner's own machine ----
const mine = createApp({ dbPath: join(scratch, "mine.db"), token: "owner-token", owner: "me", loopbackOnly: true, repoDir: scratch, startBin: "/bin/false" });
const O = "owner-token", POST = "/v1/knowledge/connect";
{
  const secret = await call(mine, "POST", POST, O, { place: "https://ann:tok3n@host.example.test/acme" });
  say("C1 an address with a user name or a token is refused, and the answer does not repeat it", secret.status === 400 && secret.body.code === "secret_in_address" && !secret.text.includes("tok3n"), secret);
  const empty = await call(mine, "POST", POST, O, { place: "  " });
  say("C1 an empty place is answered with what to give", empty.status === 400 && empty.body.code === "bad_place" && /folder/.test(empty.body.error), empty);
  const anyway = await call(mine, "POST", POST, O, { place: "/tmp", add_anyway: [1] });
  say("C1 add_anyway must be names", anyway.status === 400 && anyway.body.code === "bad_anyway", anyway);
  const goNone = await call(mine, "POST", POST, O, { go: true });
  say("C1 go without a list is told to list first", goNone.status === 400 && goNone.body.code === "no_list", goNone);
  const goGone = await call(mine, "POST", POST, O, { go: true, id: "km-0123456789ab" });
  say("C1 go on a list that is not there is 404", goGone.status === 404 && goGone.body.code === "no_list", goGone);
  const goOdd = await call(mine, "POST", POST, O, { go: true, id: "../../etc/passwd" });
  say("C1 an id that is not km-and-twelve-hex never reads a file", goOdd.status === 400, goOdd);
  const plain = await call(mine, "POST", POST, O, { place: "/tmp" }, false);
  say("C1 a request that is not JSON is refused", plain.status === 403 || plain.status === 415, plain);
}
{
  record("km-aaaaaaaaaaaa", null);
  record("km-bbbbbbbbbbbb", null, { done_at: "2026-12-22T09:30:00.000Z" });
  const one = await call(mine, "GET", `${POST}/km-aaaaaaaaaaaa`, O);
  say("C2 a list is read back, counted, with no folder path", one.status === 200 && one.body.listed === 2 && one.body.counts.to_add === 1 && one.body.counts.skipped === 1 && one.body.rows.every((r: any) => r.folder === null) && !one.text.includes("/private/secret"), one);
  const all = await call(mine, "GET", POST, O);
  say("C2 the open lists are summarised without rows, a finished one is not open", all.status === 200 && all.body.open.length === 1 && all.body.open[0].id === "km-aaaaaaaaaaaa" && all.body.open[0].rows === undefined && all.body.open[0].running === false, all);
  const nope = await call(mine, "GET", `${POST}/km-cccccccccccc`, O);
  say("C2 a list that is not there is 404", nope.status === 404, nope);
}

// ---- a Hub people sign in to ----
const net = createApp({ dbPath: ":memory:", token: "owner-token", owner: "me", tenancy: true, repoDir: scratch });
tn.createOrg(net.db, { id: "red" });
tn.createOrg(net.db, { id: "blue" });
people.setProvider(net.db, "red", { kind: "oidc", issuer: "https://idp.example.test", client_id: "client", default_role: "viewer", base_url: "https://hub.example.test" });
const tok: Record<string, string> = {};
for (const [u, org, role] of [["ann", "red", "admin"], ["vic", "red", "viewer"], ["bo", "blue", "admin"]] as const) {
  tn.createUser(net.db, { id: u });
  tn.setMembership(net.db, { orgId: org, userId: u, role });
  tok[u] = tn.createToken(net.db, { orgId: org, name: u, userId: u }).token;
}
{
  record("km-dddddddddddd", "red");
  record("km-eeeeeeeeeeee", "blue");
  const ann = await call(net, "GET", `${POST}/km-dddddddddddd`, tok.ann!);
  say("C3 an admin reads their organisation's list", ann.status === 200 && ann.body.listed === 2, ann);
  const other = await call(net, "GET", `${POST}/km-eeeeeeeeeeee`, tok.ann!);
  say("C3 another organisation's list is not found, and says nothing of it", other.status === 404 && !other.text.includes("blue"), other);
  const list = await call(net, "GET", POST, tok.ann!);
  say("C3 the open lists are the organisation's own", list.status === 200 && list.body.open.length === 1 && list.body.open[0].id === "km-dddddddddddd", list);
  const vic = await call(net, "GET", `${POST}/km-dddddddddddd`, tok.vic!);
  say("C3 a viewer is refused", vic.status === 403, vic);
  const vicPost = await call(net, "POST", POST, tok.vic!, { place: "https://host.example.test/acme" });
  say("C3 a viewer cannot list an owner's address", vicPost.status === 403, vicPost);
  const folder = await call(net, "POST", POST, tok.ann!, { place: scratch });
  say("C3 an admin cannot list a folder of the Hub's machine", folder.status === 403 && folder.body.code === "owner_address_only", folder);
  const goOther = await call(net, "POST", POST, tok.ann!, { go: true, id: "km-eeeeeeeeeeee" });
  say("C3 go on another organisation's list is 404 and starts nothing", goOther.status === 404, goOther);
}

// ---- the one list ----
{
  const db = mine.db;
  const store = new KnowledgeStore(db.$client, knowledgeDir(), "", undefined, () => "test");
  const index = new CodeIndex(knowledgeDir());
  const k = new Knowledge(store, index, { env: process.env });
  const nine = Array.from({ length: 3 }, (_, i) => repo(join(scratch, "known", `r${i}`)));
  for (const d of nine) rememberRepo(db, d);
  mkdirSync(join(scratch, "known", "plain"), { recursive: true });
  rememberRepo(db, join(scratch, "known", "plain"));
  execFileSync("git", ["init", "-q", "-b", "main", join(scratch, "known", "empty")]); // a checkout with no commit is listed, and there is nothing in it to read
  rememberRepo(db, join(scratch, "known", "empty"));
  const first = await knownToKnowledge(db, k);
  say("C4 every checkout the Hub knows is connected, and a folder that is no checkout is not", first.connected === 3 && first.known === 3 && store.sources().length === 3, { first, n: store.sources().length });
  const again = await knownToKnowledge(db, k);
  say("C4 a second call connects none", again.connected === 0 && again.known === 3, again);
  const gone = store.sources().find((s) => s.location === nine[0])!;
  k.remove(gone);
  const after = await knownToKnowledge(db, k);
  say("C4 a repository a person disconnected is not connected again on its own", after.connected === 0 && !store.sources().some((s) => s.location === nine[0]), after);
  const listedAgain = await listPlace(k, dirname(nine[0]!), { dry: true });
  const row = listedAgain.rows.find((r) => r.folder === nine[0]);
  const { listedRepos, repoNames } = await import(`${cp}/server/repos.ts`);
  // Plants: repos.ts repoNames without the disconnect filter; the filter moved into listedRepos, which stop and withdraw read.
  say("C4 a disconnected repository is not shown, and stop still reaches its folder", !repoNames(db).includes("r0") && repoNames(db).length > 0 && listedRepos(db).some((r) => r.realpath === nine[0]), repoNames(db));
  say("C4 adding the folder that holds it leaves a disconnected repository out", row?.state === "skipped" && row.why?.startsWith("you disconnected it") === true, row);
  k.connect(nine[0]!);
  say("C4 adding it again ends the disconnect", !k.disconnected(nine[0]!) && store.sources().some((s) => s.location === nine[0]), store.sources().map((s) => s.name));
  const clash = repo(join(scratch, "other", "r1"));
  rememberRepo(db, clash);
  const third = await knownToKnowledge(db, k);
  say("C4 a repository with a name already connected from another folder is one sentence with no path", third.unread.length === 1 && third.unread[0]!.name === "r1" && !JSON.stringify(third).includes(scratch), third);
  index.close();
}

// ---- Add a repository also makes it searchable ----
{
  const db = mine.db;
  const ok = async (argv: string[]) => { repo(argv[3]!); return { code: 0, stdout: "", stderr: "" }; };
  const added = await addRepo(db, ok, "acme/storefront", process.env);
  const sources = new KnowledgeStore(db.$client, knowledgeDir(), "", undefined, () => "test").sources();
  say("C5 a repository added from the host is a source of the layer", added.ok && added.searchable === true && sources.some((s) => s.location.endsWith("/storefront")), { added, sources: sources.map((s) => s.name) });
  const hollow = async (argv: string[]) => { execFileSync("git", ["init", "-q", "-b", "main", argv[3]!]); return { code: 0, stdout: "", stderr: "" }; };
  const bare = await addRepo(db, hollow, "acme/hollow", process.env);
  say("C5 a clone with no commit is added and not called searchable", bare.ok && bare.searchable === false, bare);
  const none = await addRepo(db, async () => ({ code: 1, stdout: "", stderr: "not found" }), "acme/missing", process.env);
  // Plants: repos.ts addRepo without the set of running clones, or without remembering a finished one; the case-blind lookup removed.
  const slow = join(process.env.LOKI_APPS_DIR!, "slow"), git = (...a: string[]) => execFileSync("git", ["-C", slow, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a]);
  let release = (): void => {}, clones = 0;
  const held = new Promise<void>((r) => { release = r; });
  const late = async () => { clones++; mkdirSync(slow, { recursive: true }); git("init", "-q"); git("remote", "add", "origin", "https://github.com/acme/slow.git"); await held; return { code: 124, stdout: "", stderr: "timed out" }; };
  const add = (name: string) => addRepo(db, late, name, process.env);
  const first = add("acme/slow"), second = await add("acme/slow");
  release(); await first;
  const third = await add("acme/slow");
  say("C6 a clone that is running or unfinished is not called a repository", !second.ok && /still cloning/.test(second.error) && !third.ok && /not finished/.test(third.error), { second, third });
  // Plants: repos.ts without the folder in the two "press Add again" sentences.
  say("C6 the unfinished copy is named by its folder", !third.ok && third.error.includes(slow), third);
  // Plants: accessOf answering without asking the host, or asking the second question twice.
  const { accessOf } = await import(`${cp}/server/repos.ts`);
  const asked: string[] = [];
  const classic = async (argv: string[]) => { asked.push(argv.join(" ")); return { code: 0, stdout: 'HTTP/2 200\r\nx-oauth-scopes: repo\r\n\r\n{"permissions":{"push":true,"pull":true}}', stderr: "" }; };
  const access = await accessOf(classic, "acme/storefront");
  say("C7 an add says how far the sign-in reaches, and how to narrow it", !!access && access.wider.length === 1 && /gh auth login/.test(access.narrow) && asked.length === 1, { access, asked });
  say("C7 a sign-in the host did not describe is not called narrow", (await accessOf(async () => ({ code: 1, stdout: "", stderr: "no" }), "acme/storefront")) === null, asked);
  writeFileSync(join(slow, "a.txt"), "a\n"); git("add", "a.txt"); git("commit", "-q", "-m", "one");
  const fourth = await add("acme/slow");
  say("C6 a clone that finished late is added", fourth.ok && clones === 1, fourth);
  const work = repo(join(scratch, "cased-work"));
  execFileSync("git", ["-C", work, "remote", "add", "origin", "https://github.com/acme/cased.git"]);
  rememberRepo(db, work);
  const cased = await add("Acme/Cased");
  say("C6 a known checkout is found in any case of its name", !cased.ok && /already on this machine/.test(cased.error) && clones === 1, cased);
  // Pull request checks offers these by owner/name; a checkout outside Loki's apps folder was not added here
  const offered = addedRepos(db);
  say("C5 a copy that Add made is named by owner/name, another checkout is not", offered.includes("acme/slow") && !offered.includes("acme/cased"), offered);
  say("C5 a failed clone adds nothing", !none.ok && !new KnowledgeStore(db.$client, knowledgeDir(), "", undefined, () => "test").sources().some((s) => s.location.endsWith("/missing")), none);
}
{
  const id = "km-123456789abc", url = `${POST}/${id}`, dir = join(knowledgeDir(), "many");
  const folder = repo(join(scratch, "import-coordination", "selected"));
  const rows = [{ name: "selected", address: null, folder, archived: false, fork: false, empty: false, size_kb: null, state: "to_add", why: null }];
  record(id, null, { rows, listed: 1, free_kb: 9999 });
  const viewed = await call(mine, "GET", url, O);
  const legacy = await call(mine, "POST", POST, O, { id, go: true });
  say("C2b legacy Add without a reviewed token returns instructions before any effect", legacy.status === 409 &&
    legacy.body.code === "import_review_required" && /review_token/.test(legacy.body.error), legacy);
  record(id, null, { rows, listed: 1, free_kb: 3000 });
  const stale = await call(mine, "POST", POST, O, { id, go: true, review_token: viewed.body.review_token });
  const fresh = await call(mine, "GET", url, O);
  say("C2b a replaced import reading cannot authorize Add", stale.status === 409 && stale.body.code === "import_changed" &&
    /^[a-f0-9]{64}$/.test(fresh.body.review_token) && fresh.body.review_token !== viewed.body.review_token && fresh.body.running === false, { stale, fresh });
  const intent = { id, go: true, review_token: fresh.body.review_token };
  const lock = join(dir, `${id}.lock`);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname() }), { flag: "wx", mode: 0o600 });
  try {
    const blocked = await call(mine, "POST", POST, O, intent);
    const after = await call(mine, "GET", url, O);
    say("C2c a live lock cannot be taken over or credited as an accepted import", blocked.status === 409 &&
      blocked.body.code === "import_unconfirmed" && after.body.review_token === intent.review_token && after.body.running === false &&
      JSON.parse(readFileSync(lock, "utf8")).pid === process.pid, { blocked, after });
  } finally { unlinkSync(lock); }
  // Two tabs submit the same reviewed state. Treat the first response as
  // lost and recover solely through the exact existing import ID.
  const concurrent = await Promise.all([call(mine, "POST", POST, O, intent), call(mine, "POST", POST, O, intent)]);
  say("C2d concurrent Adds share one durable claim", concurrent.every(r => r.status === 202 && r.body.id === id) &&
    concurrent.filter(r => r.body.replayed === false).length === 1 && concurrent.filter(r => r.body.replayed === true).length === 1, concurrent);
  let current = await call(mine, "GET", url, O);
  for (let i = 0; i < 300 && (!current.body.done_at || current.body.running); i++) {
    await Bun.sleep(10);
    current = await call(mine, "GET", url, O);
  }
  const history = await call(mine, "GET", `${POST}?pending_only=1`, O);
  const replay = await call(mine, "POST", POST, O, intent);
  const legacyReplay = await call(mine, "POST", POST, O, { id, go: true });
  const persisted = readFileSync(join(dir, `${id}.json`), "utf8");
  say("C2e a lost response resolves by exact ID without another import", current.body.done_at && current.body.counts.added === 1 &&
    current.body.review_token !== intent.review_token && !!JSON.parse(persisted).add_attempt && !current.text.includes("add_attempt") &&
    !history.body.open.some((r: { id: string }) => r.id === id) && history.body.new.length === 0 &&
    replay.status === 202 && replay.body.state === "done" && replay.body.replayed === true &&
    legacyReplay.status === 202 && JSON.stringify(legacyReplay.body) === JSON.stringify({ id }) &&
    readFileSync(join(dir, `${id}.json`), "utf8") === persisted, { current, history, replay });
}

// Application bindings use the same caller, approved list, generation and add lock as the legacy import.
const apply = ({ id, review_token, yaml, revision }: { id: string; review_token: string; yaml: string; revision: string }) =>
  ({ id, review_token, yaml, revision, factory: "apply" });
const accept = (policy: any, view: any) => ({ factory: "baseline", id: policy.id,
  revision: policy.revision, review_token: policy.review_token, baseline_token: view.baseline_token });
const factories = POST + "?factories=1";
let retainedRevision = "";
{
  const place = join(scratch, "app");
  const folders = [repo(join(place, "api")), repo(join(place, "worker"))];
  execFileSync("git", ["init", "-q", "-b", "main", join(place, "empty")]);
  const listed = await call(mine, "POST", POST, O, { place });
  const { factory: generated, id } = listed.body;
  say("F1 generated application excludes skipped rows and local paths", generated?.state === "preview" && generated.review_token === listed.body.review_token &&
    generated.previous_revision === null && generated.repositories.slice().sort().join(",") === "local/api,local/worker" && !generated.yaml.includes(scratch), listed);
  const badScope = await call(mine, "POST", POST, O, { ...apply(generated), factory: "preview", yaml: generated.yaml.replace("name: api", "name: elsewhere") });
  const stale = await call(mine, "POST", POST, O, { ...apply(generated), yaml: generated.yaml + "\n# unchecked" });
  const invalid = await call(mine, "POST", POST, O, { ...apply(generated), factory: "preview", yaml: generated.yaml + "\nname: duplicate" });
  say("F2 no change on substituted scope, stale revision or malformed YAML", badScope.status === 400 && stale.status === 409 && invalid.status === 400 &&
    (await call(mine, "GET", factories, O)).body.factories.length === 0 && !(await call(mine, "GET", POST + "/" + id, O)).body.running, { badScope, stale, invalid });
  const a = await call(mine, "POST", POST, O, apply(generated));
  let current = await call(mine, "GET", POST + "/" + id, O);
  for (let i = 0; i < 300 && current.body.running; i++) {
    await Bun.sleep(10);
    current = await call(mine, "GET", POST + "/" + id, O);
  }
  const replay = await call(mine, "POST", POST, O, apply(generated));
  const saved = current.body.factory;
  say("F3 one apply actually indexes both selected checkouts and replay creates no duplicate", a.status === 202 && current.body.counts.added === 2 &&
    saved.state === "done" && replay.body.revision === generated.revision && saved.connected.length === 2 &&
    saved.connected.every((c: any) => folders.some(folder => execFileSync("git", ["-C", folder, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() === c.commit_sha)) &&
    (await call(mine, "GET", factories, O)).body.factories.length === 1, { a, current, replay });
  const overview = (key: string, query = "") => call(mine, "GET", POST + "/" + key + "/overview" + query, O);
  const original = await overview(id);
  say("O1 only a reviewed, uniquely mapped local checkout can open New work", original.status === 200 &&
    original.body.changed === null && original.body.impact.length === 2 && original.body.repositories.every((r: any) =>
      r.repository === "local/" + r.startRepo && r.saved === r.indexed && r.freshness === "indexed" && !r.work) &&
    !original.text.includes(scratch), original.body.repositories ?? original.body);
  const store = new KnowledgeStore(mine.db.$client, knowledgeDir(), "", undefined, () => "test");
  const api = saved.connected.find((c: any) => c.repository === "local/api");
  writeFileSync(join(folders[0]!, "a.ts"), "export const revision = 2;\n");
  execFileSync("git", ["-C", folders[0]!, ...GIT, "commit", "-qam", "advance api"]);
  const advanced = execFileSync("git", ["-C", folders[0]!, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const index = new CodeIndex(knowledgeDir());
  try { await new Knowledge(store, index, { env: process.env }).sync(store.source(api.source_id), { drift: false }); }
  finally { index.close(); }
  const update = { ...apply(saved), factory: "preview" };
  const contracts = `
  branches: {integration: main, supported: [stable]}
  versions: {serviceVersion: semver, releaseMode: coordinated}
  verification:
    checkSource: protected-base
    checks:
      delivered: {kind: outcome, repo: local/api, script: checks/private.sh, assertion: "deliver-test-text"}
  services:
    producer: {repo: local/api, provides: [orders]}
    reader: {repo: local/worker, consumes: [orders]}
  contracts:
    orders: {kind: asyncapi, source: producer, path: events.yaml, compatibility: backward}
`;
  const first = await call(mine, "POST", POST, O, { ...update, yaml: saved.yaml.replace("requestedMode: observe", "requestedMode: production") + contracts });
  const cycle = await call(mine, "POST", POST, O, { ...update, yaml: saved.yaml +
    contracts.replace("producer: {repo: local/api", "producer: {repo: local/api, consumes: [updates]").replace("repo: local/worker", "repo: local/worker, provides: [updates]") +
    "    updates: {kind: asyncapi, source: reader, path: updates.yaml, compatibility: backward}\n" });
  say("F3b producer precedes its consumer and an application cycle is refused", first.body.order?.join(",") === "local/api,local/worker" &&
    first.body.edges?.[0]?.contract === "orders" && first.body.edges[0].from === "local/api" && first.body.edges[0].to === "local/worker" &&
    cycle.status === 400 && /cycle/i.test(cycle.body.error), { first, cycle });
  const second = await call(mine, "POST", POST, O, { ...update, yaml: saved.yaml + "\n# alternative" });
  const applied = await call(mine, "POST", POST, O, apply(first.body));
  const conflict = await call(mine, "POST", POST, O, apply(second.body));
  retainedRevision = applied.body.revision;
  say("F4 caller intent never grants deployment, concurrent edit requires new preview", first.body.requestedMode === "production" && applied.body.effectiveMode === "observe" &&
    applied.body.warnings.length > 0 && applied.body.previous_revision === generated.revision && conflict.status === 409 &&
    mine.db.$client.query("select count(*) as n from knowledge_factories where list_id = ?").get(id)?.n === 2, { first, applied, conflict });
  const [producer, reader, unlisted, ambiguous] = await Promise.all([
    overview(id, "?changed=local%2Fapi"), overview(id, "?changed=local%2Fworker"),
    overview(id, "?changed=local%2Fempty"), overview(id, "?changed=local%2Fapi&changed=local%2Fworker"),
  ]);
  const row = producer.body.repositories?.[0];
  say("O2 dependency impact stays within the reviewed membership and YAML edits never move the baseline", producer.status === 200 &&
    producer.body.impact.join(",") === "local/api,local/worker" && reader.body.impact.join() === "local/worker" &&
    unlisted.status === 400 && ambiguous.status === 400 && row?.saved === api.commit_sha && row.indexed === advanced &&
    row.freshness === "changed" && !row.startRepo && producer.body.revision === applied.body.revision &&
    row.services[0].integration === "main" && row.services[0].version === "semver" && producer.body.verification.checkSource === "protected-base" &&
    producer.body.checks[0]?.id === "delivered" && !producer.text.includes("private.sh") && !producer.text.includes("deliver-test-text") &&
    !producer.text.includes(api.source_id), {row, producer:producer.body});
  const approve = accept(applied.body, producer.body);
  const post = (body: object) => call(mine, "POST", POST, O, body);
  const worker = saved.connected.find((c: any) => c.repository === "local/worker");
  store.noteSync(worker.source_id, "e".repeat(40), null);
  const drift = await post(approve);
  store.noteSync(worker.source_id, worker.commit_sha, "Refresh failed");
  const blocked = await post(approve);
  store.noteSync(worker.source_id, worker.commit_sha, null);
  say("B1 baseline confirmation binds every current commit, the list, the policy and the action", drift.status === 409 && blocked.status === 409 &&
    (await post({ ...approve, revision: generated.revision })).status === 409 &&
    (await post({ ...approve, review_token: generated.review_token })).status === 409 &&
    (await post({ ...approve, baseline_token: "a".repeat(64) })).status === 409 &&
    (await post({ ...approve, yaml: saved.yaml })).status === 400, { drift, blocked });
  const lock = new Database(join(scratch, "mine.db"));
  const timeout = mine.db.$client.query("pragma busy_timeout").get().timeout;
  try {
    mine.db.$client.exec("pragma busy_timeout=5");
    lock.exec("begin immediate");
    const busy = await post(approve);
    say("B8 concurrent writer returns a retryable conflict without leaking a database error",
      busy.status === 409 && busy.body.code === "factory_busy" && !busy.text.includes(scratch), busy.body);
  } finally {
    lock.exec("rollback");
    lock.close();
    mine.db.$client.exec("pragma busy_timeout=" + timeout);
  }
  const accepted = await post(approve), repeat = await post(approve);
  const refreshed = await overview(id);
  say("B2 explicit refresh keeps policy, restores New work and records a single audited generation", accepted.status === 200 &&
    accepted.body.previous_revision === applied.body.revision && accepted.body.yaml === applied.body.yaml &&
    accepted.body.review_token === applied.body.review_token && accepted.body.scopeRef === applied.body.scopeRef &&
    repeat.status === 200 && repeat.body.revision === accepted.body.revision && refreshed.body.repositories[0].saved === advanced &&
    refreshed.body.repositories.every((r: any) => r.freshness === "indexed" && r.startRepo) &&
    mine.db.$client.query("select count(*) as n from actions where kind = 'knowledge.factory.baseline' and target = ?").get(id)?.n === 1 &&
    mine.db.$client.query("select indexed_snapshot as s from knowledge_factories where generation=1 and list_id=?").get(id)?.s.includes(api.commit_sha),
    { status:accepted.status, revision:accepted.body.revision, repeated:repeat.status, view:refreshed.body });
  const edit = await post({ ...apply(accepted.body), factory: "preview", yaml: accepted.body.yaml + "\n# keep comparison" });
  const edited = await post(apply(edit.body));
  retainedRevision = edited.body.revision;
  say("B3 a newer YAML generation inherits the comparison and rejects stale confirmation", edited.status === 202 &&
    (await overview(id)).body.repositories[0].saved === advanced && (await post(approve)).status === 409, edited.body);
  const next = await call(mine, "POST", POST, O, { place });
  const joined = await call(mine, "POST", POST, O, apply(next.body.factory));
  const picker = await call(mine, "GET", factories + "&summary=1", O);
  say("F5 two applications share indexed sources and the picker omits YAML", next.body.done_at && joined.body.state === "done" &&
    joined.body.connected.length === 2 && picker.body.factories.length === 2 && picker.body.factories.every((r: any) => r.count === 2 && !r.yaml), { next, joined, picker });
  const joinedView = await overview(next.body.id);
  mine.db.$client.query("update knowledge_factories set indexed_snapshot=null where list_id = ?").run(next.body.id);
  const legacy = await overview(next.body.id);
  say("O3 a completed shared checkout pins once, legacy imports never invent a baseline", joinedView.body.repositories.every((r: any) =>
    r.freshness === "indexed" && r.saved) && legacy.body.repositories.every((r: any) =>
    r.freshness === "unknown" && r.indexed && r.saved === null && r.startRepo === null), {joinedView:joinedView.body,legacy:legacy.body});
  const path = join(knowledgeDir(), "many", next.body.id + ".json");
  // A process stopped after indexing one row. Resume the rest with the same saved revision.
  const waiting = JSON.parse(readFileSync(path, "utf8"));
  const retryRow = waiting.rows.find((r: any) => r.state === "already");
  retryRow.state = "waiting";
  waiting.done_at = null;
  writeFileSync(path, JSON.stringify(waiting));
  const interrupted = await call(mine, "GET", POST + "/" + next.body.id, O);
  const resumed = await call(mine, "POST", POST, O, { go: true, id: next.body.id, review_token: interrupted.body.review_token });
  let result = await call(mine, "GET", POST + "/" + next.body.id, O);
  for (let i = 0; i < 300 && result.body.running; i++) {
    await Bun.sleep(10);
    result = await call(mine, "GET", POST + "/" + next.body.id, O);
  }
  say("F5b interrupted import credits only completed rows and resumes without changing policy", interrupted.body.factory.state === "held" &&
    interrupted.body.factory.connected.length === 1 && resumed.status === 202 && result.body.factory.state === "done" &&
    result.body.factory.connected.length === 2 && result.body.factory.revision === joined.body.revision, { interrupted, resumed, result });
  const afterRetry = await overview(next.body.id);
  const fromLegacy = await post(accept(result.body.factory, afterRetry.body));
  say("B4 legacy baseline requires deliberate acceptance even after a retry", afterRetry.body.repositories.every((r: any) => !r.saved) &&
    fromLegacy.status === 200 && (await overview(next.body.id)).body.repositories.every((r: any) => r.saved === r.indexed), fromLegacy.body);
  const pendingList = await post({ place });
  const source = joined.body.connected[0].source_id;
  store.noteLook(source, "Read failed.");
  const incomplete = await post(apply(pendingList.body.factory));
  const pending = await overview(pendingList.body.id);
  const pendingValue = () => mine.db.$client.query("select indexed_snapshot as s from knowledge_factories where generation=1 and list_id=?")
    .get(pendingList.body.id)?.s;
  say("B5 a transient note leaves the entire initial comparison pending and no token", incomplete.status === 202 &&
    pendingValue() === "pending" && pending.body.baseline_token === null && pending.body.repositories.every((r: any) => !r.saved),
    { status:incomplete.status, value:pendingValue(), pending:pending.body });
  const staleSource = await call(mine, "GET", POST + "/" + next.body.id, O);
  say("F5c a failed refresh cannot advertise a stale indexed commit", staleSource.body.factory.state === "held" &&
    staleSource.body.factory.connected.length === 1, staleSource);
  const staleView = await overview(id);
  say("O4 failed refresh blocks handoff even when the last commit matches", staleView.body.state === "held" &&
    staleView.body.repositories.some((r: any) => r.freshness === "stale") && staleView.body.repositories.every((r: any) => !r.startRepo), staleView.body);
  store.noteLook(source, null);
  const repaired = await overview(pendingList.body.id);
  const retryBaseline = await post(accept(incomplete.body, repaired.body));
  const afterRepair = await overview(pendingList.body.id);
  say("B6 healthy review appends a complete comparison without inventing history", repaired.body.repositories.every((r: any) =>
    r.freshness === "unknown" && r.saved === null) && retryBaseline.status === 200 && pendingValue() === "pending" &&
    afterRepair.body.repositories.every((r: any) => r.freshness === "indexed" && r.saved === r.indexed && r.saved), afterRepair.body);
  const { mintBrowser } = await import(`${cp}/server/auth.ts`);
  const browser = mintBrowser(mine.db, { label: "fixture", how: "link" }).token;
  const viaBrowser = (data: object) => call(mine, "POST", POST, browser, data);
  const extraPlace = join(scratch, "resumable");
  repo(join(extraPlace, "edited"));
  const extra = await viaBrowser({ place: extraPlace });
  const extraId = extra.body.id;
  const readExtra = async () => {
    let current = await call(mine, "GET", POST + "/" + extraId, browser);
    for (let i = 0; i < 300 && current.body.running; i++) {
      await Bun.sleep(10);
      current = await call(mine, "GET", POST + "/" + extraId, browser);
    }
    return current.body;
  };
  const initial = await viaBrowser({ ...apply(extra.body.factory), factory: "preview" });
  mine.db.$client.exec("create trigger fail_pin before update of indexed_snapshot on knowledge_factories begin select raise(abort,'private fixture detail'); end");
  const bound = await viaBrowser(apply(initial.body));
  const finished = await readExtra();
  mine.db.$client.exec("drop trigger fail_pin");
  const withoutPin = await overview(extraId);
  say("B9 browser preview and apply still complete after an optional pin failure", initial.status === 200 && bound.status === 202 &&
    finished.factory.state === "done" && !finished.error && withoutPin.body.repositories[0].saved === null &&
    mine.db.$client.query("select count(*) as n from local_repos where name='edited'").get()?.n === 1 &&
    !JSON.stringify(finished).includes("private fixture detail"), {status:bound.status, state:finished.factory.state});
  const extraPath = join(knowledgeDir(), "many", extraId + ".json");
  const partial = JSON.parse(readFileSync(extraPath, "utf8"));
  partial.rows[0].state = "waiting";
  partial.done_at = null;
  writeFileSync(extraPath, JSON.stringify(partial));
  const paused = await readExtra();
  const updated = await viaBrowser({ ...apply(paused.factory), factory: "preview", yaml: paused.factory.yaml + "\n# recovery" });
  const resumedEdit = await viaBrowser(apply(updated.body));
  const final = await readExtra();
  const resumedView = await overview(extraId);
  say("B10 first completed import captures the baseline after a reviewed YAML edit and resume", resumedEdit.status === 202 &&
    final.factory.state === "done" && final.factory.revision === updated.body.revision &&
    resumedView.body.repositories[0].freshness === "indexed", { status:resumedEdit.status, state:final.factory.state, view:resumedView.body });
  rememberRepo(mine.db, repo(join(scratch, "collision", "api")));
  const duplicated = await overview(id);
  say("O5 duplicate folder names cannot silently target another checkout", duplicated.body.repositories[0].startRepo === null, duplicated.body);
  const moved = JSON.parse(readFileSync(path, "utf8"));
  moved.rows.find((r: any) => r.state === "already").folder = join(scratch, "replaced");
  writeFileSync(path, JSON.stringify(moved));
  const changed = await call(mine, "GET", POST + "/" + next.body.id, O);
  say("O6 changed selection blocks readout and replays", (await overview(next.body.id)).status === 409 &&
    (await post(accept(result.body.factory, afterRetry.body))).status === 409);
  say("F6 identical label with a replaced checkout is held", changed.body.factory.state === "held" && !changed.body.factory.connected.length, changed);
}
{
  const id = "km-ff77ff77ff77";
  const address = "https://host.example.test/acme/web";
  record(id, "red", { listed: 1, done_at: "2026-12-22T09:30:00.000Z", rows: [
    { name: "acme/web", address, folder: null, archived: false, fork: false, empty: false, size_kb: 100, state: "already", why: null },
  ] });
  people.setProvider(net.db, "blue", { kind: "oidc", issuer: "https://blue.example.test", client_id: "client", default_role: "viewer", base_url: "https://blue.example.test" });
  const red = await call(net, "GET", POST + "/" + id, tok.ann!);
  const grant = apply(red.body.factory);
  const admin = await call(net, "POST", POST, tok.ann!, grant);
  const viewer = await call(net, "POST", POST, tok.vic!, grant);
  const other = await call(net, "POST", POST, tok.bo!, grant);
  const blue = await call(net, "GET", factories, tok.bo!);
  const redList = await call(net, "GET", factories, tok.ann!);
  const missing = await call(net, "GET", POST + "/" + id + "/overview", tok.ann!);
  say("O7 disconnected member is explicitly missing", missing.body.repositories?.[0].freshness === "missing" &&
    missing.body.repositories[0].indexed === null && missing.body.state === "held", missing.body);
  say("F7 only an unscoped organisation admin can bind their own import, a missing source is never credited", admin.status === 202 &&
    admin.body.state === "held" && viewer.status === 403 && other.status === 404 && blue.status === 200 && blue.body.factories.length === 0 &&
    redList.body.factories.length === 1 && redList.body.factories[0].repositories[0] === "acme/web", { admin, viewer, other, blue, redList });
}
{
  // The shared Hub is reached by an authenticated remote peer. Its work controls stay local.
  // Only the provider listing is stubbed. Git is restricted to this test's local transport.
  const remote = async (user: string, path: string, data?: object): Promise<Res> => {
    const response = await net.app.fetch(new Request("https://hub.example.test" + path, {
      method: data ? "POST" : "GET", headers: { host: "hub.example.test", origin: "https://hub.example.test",
        authorization: "Bearer " + tok[user], ...(data ? { "content-type": "application/json" } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    }), { requestIP: () => ({ address: "192.0.2.20" }) });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text), text };
  };
  tn.createUser(net.db, { id: "pat" });
  tn.setMembership(net.db, { orgId: "red", userId: "pat", role: "admin" });
  tn.addProjectRepos(net.db, { orgId: "red", repos: ["atlas/api"] });
  holdTo(net.db, { org: "red", userId: "pat", repos: ["atlas/api"], teams: [], by: "suite" });
  tok.pat = tn.createToken(net.db, { orgId: "red", name: "limited", userId: "pat" }).token;
  const probe = POST + "?pending_only=1";
  const work = await remote("ann", "/v1/work?state=running&limit=1");
  const access = await remote("ann", probe), limited = await remote("pat", probe), viewer = await remote("vic", probe);
  say("F9 signed-in admin can connect while machine controls stay off, restricted admin and viewer cannot",
    work.status === 200 && work.body.caps?.act === false && access.status === 200 &&
    Array.isArray(access.body.open) && access.body.new?.length === 0 && limited.status === 403 && viewer.status === 403,
    { work, access, limited, viewer });
  const bin = join(scratch, "commands"), repos = join(scratch, "atlas");
  mkdirSync(bin, { recursive: true });
  const expected = new Map(["api", "worker"].map(name => {
    const dir = repo(join(repos, name + ".git"));
    return ["atlas/" + name, execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()];
  }));
  const listing = [...expected.keys(), "atlas/retired"].map(nameWithOwner => ({ nameWithOwner, isArchived: nameWithOwner.endsWith("retired"),
    isFork: false, isEmpty: false, diskUsage: 10 }));
  writeFileSync(join(bin, "gh"), `#!/bin/sh
[ "$1 $2 $3" = "repo list atlas" ] || exit 1
printf '%s\n' '${JSON.stringify(listing)}'
`, { mode: 0o700 });
  const env: Record<string, string> = { PATH: bin + ":" + process.env.PATH, GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url." + repos + "/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/atlas/" };
  const saved = Object.keys(env).map(k => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  try {
    const list = await remote("ann", POST, { place: "https://github.com/atlas" });
    say("F10 review includes the two eligible repositories and excludes the archived one",
      list.status === 200 && list.body.factory?.repositories?.join(",") === "atlas/api,atlas/worker" && list.body.rows.length === 3, list);
    if (list.body.factory) {
      const intent = apply(list.body.factory);
      const denied = await remote("pat", POST, intent), other = await remote("bo", POST, intent);
      const preview = await remote("ann", POST + "/" + intent.id);
      say("F11 restricted and other-tenant attempts start nothing", denied.status === 403 && other.status === 404 &&
        preview.body.review_token === intent.review_token && preview.body.factory?.state === "preview", { denied, other, preview });
      const overview = POST + "/" + intent.id + "/overview?changed=atlas%2Fapi";
      say("O8 unsaved preview is not an application", (await remote("ann", overview)).status === 404);
      const ack = await remote("ann", POST, intent);
      let read = await remote("ann", POST + "/" + intent.id);
      for (let i = 0; i < 300 && read.body.running; i++) {
        await Bun.sleep(10);
        read = await remote("ann", POST + "/" + intent.id);
      }
      const registered = read.body.factory, replay = await remote("ann", POST, intent);
      const picker = await remote("ann", factories + "&summary=1");
      say("F12 remote admin connects, indexes and reopens the exact revision once", ack.status === 202 &&
        registered.state === "done" && registered.revision === intent.revision && registered.connected.length === 2 &&
        registered.connected.every((r: any) => expected.get(r.repository) === r.commit_sha) &&
        read.body.counts.added === 2 && read.body.counts.skipped === 1 && replay.body.revision === intent.revision &&
        picker.body.factories.filter((r: any) => r.id === intent.id && r.count === 2).length === 1,
        { ack: ack.status, factory: registered, rows: read.body.rows, picker });
      const empty = await remote("ann", overview);
      say("O11 authorized repositories on a verified Git host distinguish no visible work from unavailable work",
        empty.body.repositories.every((r: any) => r.work?.all === 0 && r.work.unattributed === 0), empty.body.repositories);
      const seed = net.db.$client.query(`insert into runs(source_id, run_id, org_id, origin_repo, origin_host, cost_usd, partial_usd,
        measured_sessions, total_sessions, input_tokens, output_tokens, last_seq, tampered, started_at)
        values ('overview', ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?)`);
      const now = new Date().toISOString();
      seed.run("one", "red", "Atlas/API", "github.com", 0.75, now);
      seed.run("two", "blue", "atlas/api", "github.com", 900, now);
      seed.run("three", "red", "atlas/api", "other.example.test", 42, now);
      seed.run("four", "red", "atlas/worker", "github.com", null, now);
      tok.limitedRead = tn.createToken(net.db, { orgId: "red", userId: "ann", name: "connect-only", scopes: ["org:admin"] }).token;
      const withoutWork = await remote("limitedRead", overview);
      say("O10 connect access alone cannot disclose run counts or spend", withoutWork.status === 200 &&
        withoutWork.body.repositories.every((r: any) => r.work === null), withoutWork.body);
      const [live, restricted, deniedViewer, foreign] = await Promise.all(["ann", "pat", "vic", "bo"].map(user => remote(user, overview)));
      const comparison = accept(registered, live!.body);
      const [held, viewerDenied, otherTenant, admin] = await Promise.all(["pat", "vic", "bo", "ann"].map(user => remote(user, POST, comparison)));
      say("B7 only this signed-in tenant administrator can update a healthy comparison", held!.status === 403 && viewerDenied!.status === 403 &&
        otherTenant!.status === 404 && admin!.status === 200 && admin!.body.previous_revision === registered.revision &&
        net.db.$client.query("select count(*) as n from actions where org_id='red' and kind='knowledge.factory.baseline' and target=?").get(intent.id)?.n === 1,
        {held:held!.status, viewerDenied:viewerDenied!.status, otherTenant:otherTenant!.status, admin:admin!.status});
      const [api, worker] = live!.body.repositories ?? [];
      say("O9 signed-in admin sees only work tied to this tenant and Git host with no guessed costs or local controls",
        live!.status === 200 && api?.work?.all === 1 && api.work.unattributed === 1 && api.work.costUsd === 0.75 && worker?.work?.all === 1 && worker.work.costUsd === null &&
        live!.body.repositories.every((r: any) => r.startRepo === null && r.freshness === "indexed" && expected.get(r.repository) === r.saved) &&
        !live!.text.includes(scratch) && restricted!.status === 403 && deniedViewer!.status === 403 && foreign!.status === 404,
        {api, worker, restricted:restricted!.status, deniedViewer:deniedViewer!.status, foreign:foreign!.status});
    }
  } finally {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
mine.close();
net.close();
const afterRestart = createApp({ dbPath: join(scratch, "mine.db"), token: O, owner: "me", loopbackOnly: true, repoDir: scratch, startBin: "/bin/false" });
const recovered = await call(afterRestart, "GET", factories, O);
say("F8 restart preserves the latest reviewed revision and the exact indexed repositories", !!retainedRevision &&
  recovered.body.factories.some((f: any) => f.revision === retainedRevision && f.state === "done" && f.connected.length === 2), recovered);
afterRestart.close();
process.exit(bad === 0 ? 0 : 1);
