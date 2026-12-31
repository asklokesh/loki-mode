import "./home-guard.ts";
// Connect many (F1) on stand-ins only: a company of 40 repositories as bare repositories and one JSON file (git_plain.ts standInCompany), a folder of checkouts, a
// file of addresses, a stub git on PATH for the sign-in and no-space cases, and a throwaway HOME for every store. No network, no account, no real code host.
// New file: no existing test owns the connect-many cases. Prints one "OK ..." or "NO ..." line per check. Run: HOME=<throwaway> bun connect-many.ts <work dir> [scenario]
// A second mode, "kill", is this script run as a child that kills itself after a row (a real SIGKILL), so the parent can run the same act again.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { standInCompany } from "../../../loki-ts/src/integrations/git_plain.ts";
import { codeHostSays } from "../../../loki-ts/src/integrations/code_hosts.ts";
import { githubAdapter } from "../../../loki-ts/src/integrations/github.ts";
import { addListed, diskSentence, headline, listPlace, ManyRefusal, placeKind, records, relist, unfinished, type ManyDeps } from "../../../loki-ts/src/knowledge/connect_many.ts";
import { Knowledge, openLayer } from "../../../loki-ts/src/knowledge/knowledge.ts";

const line = (ok: boolean, d: string): string => `${ok ? "OK" : "NO"} ${d}`;
const argv = process.argv.slice(2);
const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

/** 40 repositories: the first 12 are plain, then 3 archived (13, 19, 27), 2 forks (22, 34) and 1 empty (38). */
const SKIPPED: Record<number, "archived" | "fork" | "empty"> = { 13: "archived", 19: "archived", 27: "archived", 22: "fork", 34: "fork", 38: "empty" };
const company = (dir: string) => standInCompany(dir, Array.from({ length: 40 }, (_, i) => ({ name: `repo-${String(i + 1).padStart(2, "0")}`, archived: SKIPPED[i + 1] === "archived", fork: SKIPPED[i + 1] === "fork", empty: SKIPPED[i + 1] === "empty", size_kb: 100 })));

/** A git that fails a clone of one named repository the way a host does, by a word in a case file, and is the real git for everything else. */
function shim(dir: string, cases: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "git");
  writeFileSync(file, `#!/bin/sh
case " $* " in
  *" clone "*)
    for last; do :; done
    case "$*" in
      *repo-05.git*) if [ -e "${cases}/signin" ]; then echo "fatal: could not read Username for 'https://standin.test': terminal prompts disabled" >&2; exit 128; fi ;;
      *repo-08.git*) if [ -e "${cases}/nospace" ]; then mkdir -p "$last/.git"; echo half > "$last/.git/half"; echo "fatal: write error: No space left on device" >&2; exit 128; fi ;;
    esac ;;
esac
exec "${real}" "$@"
`);
  chmodSync(file, 0o755);
  return dir;
}

async function layer(home: string, bin: string): Promise<{ k: Knowledge; close: () => void; env: NodeJS.ProcessEnv }> {
  const env = { ...process.env, HOME: home, LOKI_CONTROL: "0", PATH: `${bin}:${process.env["PATH"] ?? ""}` };
  const l = await openLayer(env, { create: true });
  if (!l) throw new Error("no layer");
  return { ...l, env };
}
const names = (k: Knowledge): string[] => k.store.sources().filter((s) => s.kind === "code").map((s) => s.name).sort();
const free = (n: number): ManyDeps["freeKb"] => () => n;

if (argv[0] === "kill") {
  // the child: add a company and kill this process after row N, with the record written
  const [, home, work, after, bin] = argv as [string, string, string, string, string];
  const c = company(join(work, "company")), { k, env } = await layer(home, bin);
  const rec = await listPlace(k, c.address, { deps: { env, hosts: [c.adapter], freeKb: free(1e12) } });
  let n = 0;
  await addListed(k, rec.id, () => { if (++n === Number(after)) process.kill(process.pid, "SIGKILL"); }, { env, hosts: [c.adapter] });
  process.exit(0);
}

const work = argv[0]!;
mkdirSync(work, { recursive: true });
/** One scenario: its own home, its own stub git and its own case files, so scenarios can run side by side. */
async function scenario(name: string, body: (o: { k: Knowledge; env: NodeJS.ProcessEnv; home: string; w: string; cases: string; bin: string; say: (ok: boolean, d: string) => void }) => Promise<void>): Promise<string[]> {
  if (argv[1] !== undefined && argv[1] !== name) return []; // a second argument names the one scenario to run
  const w = join(work, name), home = join(w, "home"), cases = join(w, "cases");
  mkdirSync(home, { recursive: true }); mkdirSync(cases, { recursive: true });
  const bin = shim(join(w, "bin"), cases);
  const out: string[] = [], l = await layer(home, bin);
  try { await body({ k: l.k, env: l.env, home, w, cases, bin, say: (ok, d) => out.push(line(ok, d)) }); } catch (e) { out.push(line(false, `${name}: threw ${(e as Error).message}`)); } finally { l.close(); }
  return out;
}

const SIGNIN = 5, SPACE = 8;
const all = await Promise.all([
  // ---- a company of 40: listed, then added, with each why ----
  scenario("company", async ({ k, env, w, say }) => {
    const c = company(join(w, "company"));
    const deps: ManyDeps = { env, hosts: [c.adapter], freeKb: free(1e12) };
    const rec = await listPlace(k, c.address, { deps });
    const skipped = rec.rows.filter((r) => r.state === "skipped");
    say(rec.listed === 40 && rec.rows.length === 40 && rec.kind === "owner", "company: 40 listed, nothing dropped");
    say(skipped.length === 6 && skipped.filter((r) => r.why === "archived").length === 3 && skipped.filter((r) => r.why === "a fork").length === 2 && skipped.filter((r) => r.why === "empty").length === 1, "company: 6 skipped with each why (3 archived, 2 forks, 1 empty)");
    say(names(k).length === 0, "company: listing adds nothing");
    say(rec.said !== null && /may read/.test(rec.said), "company: the host's sentence about what it lists is on the record");
    say(rec.need_kb === 3400, `company: the need is the sum of the sizes to clone (${rec.need_kb} KB, 34 rows of 100)`);
    let seen = 0;
    const done = await addListed(k, rec.id, () => { seen++; }, deps);
    say(headline(done) === `40 listed at ${c.address}: 34 added, 6 skipped (3 archived, 2 forks, 1 empty), 0 already here, 0 failed.`, `company: headline reads ${headline(done)}`);
    say(names(k).length === 34 && seen === 34 && done.done_at !== null, "company: 34 added and connected, each reported once, the record is finished");
    const again = await addListed(k, rec.id, () => { seen++; }, deps);
    say(seen === 34 && names(k).length === 34 && again.done_at === done.done_at, "company: a second call on the finished record adds nothing");
    say(k.find("text", "stand-in", undefined, { limit: 5 }).code.length > 0, "company: what was added can be searched");
    const again2 = await listPlace(k, c.address, { addAnyway: ["repo-22"], deps });
    const r22 = again2.rows.find((r) => r.name.endsWith("repo-22"));
    say(r22?.state === "to_add" && again2.rows.filter((r) => r.state === "to_add").length === 1 && again2.rows.filter((r) => r.state === "already").length === 34, "company: --add-anyway puts the named fork back to add, and the 34 are already here");
    const d2 = await addListed(k, again2.id, () => {}, deps);
    say(names(k).length === 35 && d2.rows.find((r) => r.name.endsWith("repo-22"))?.state === "added", "company: the fork named with --add-anyway is added");
    c.add("repo-41");
    const fresh1 = await relist(k, deps);
    say(fresh1.length === 1 && fresh1[0]!.new_rows.length === 1 && fresh1[0]!.new_rows[0]!.name.endsWith("repo-41") && fresh1[0]!.new_rows[0]!.state === "to_add", "company: a new repository shows as new on the next look");
    say((await relist(k, deps)).length === 0, "company: it is shown once, not on every look");
    const unf = unfinished(k, c.address);
    say(unf !== null && unf.rows.length === 1, "company: the same place has one unfinished list holding only the new name");
    await addListed(k, unf!.id, () => {}, deps);
    say(names(k).length === 36, "company: the new repository is added by the same act");
  }),

  // ---- killed in the middle and finished ----
  scenario("kill", async ({ k, env, home, w, bin, say }) => {
    const r = spawnSync(process.execPath, [import.meta.path, "kill", home, w, "10", bin], { encoding: "utf8", env: { ...process.env, HOME: home, LOKI_CONTROL: "0" } });
    say(r.signal === "SIGKILL", `kill: the adding process was killed after row 10 (signal ${r.signal})`);
    const c = company(join(w, "company")), deps: ManyDeps = { env, hosts: [c.adapter], freeKb: free(1e12) };
    const before = records(k);
    say(before.length === 1 && before[0]!.rows.filter((x) => x.state === "added").length === 10 && before[0]!.done_at === null, "kill: the record holds 10 added rows and is not finished");
    const nBefore = names(k).length;
    say(nBefore === 10 || nBefore === 11, `kill: ${nBefore} sources are connected (a kill can land after the eleventh is connected and before it is on record)`);
    const seen: string[] = [];
    const done = await addListed(k, before[0]!.id, (row) => seen.push(row.name), deps);
    say(seen.length === 24 && done.rows.filter((x) => x.state === "added").length === 34 && done.done_at !== null, `kill: the same act added the other ${seen.length} (24 expected), 34 in all`);
    const list = names(k);
    say(list.length === 34 && new Set(list).size === 34, "kill: none of them twice");
    say(readdirSync(join(home, ".loki", "knowledge", "many")).filter((f) => f.endsWith(".lock")).length === 0, "kill: the lock was taken over and removed");
  }),

  // ---- a lost sign-in at row 5 ----
  scenario("signin", async ({ k, env, w, cases, say }) => {
    const c = company(join(w, "company")), deps: ManyDeps = { env, hosts: [c.adapter], freeKb: free(1e12) };
    writeFileSync(join(cases, "signin"), "");
    const rec = await listPlace(k, c.address, { deps });
    const done = await addListed(k, rec.id, () => {}, deps);
    const waiting = done.rows.filter((r) => r.state === "waiting");
    say(done.rows.filter((r) => r.state === "added").length === SIGNIN - 1 && waiting.length === 34 - (SIGNIN - 1) && waiting.every((r) => /^Sign in again, then run the same command: /.test(r.why ?? "")), "sign-in: rows 1 to 4 added, rows 5 to 34 wait with the sign-in sentence");
    say(done.done_at === null && /30 waiting/.test(headline(done)), `sign-in: not finished; ${headline(done)}`);
    say(done.rows.every((r) => r.state !== "failed"), "sign-in: no row failed, so no failure per repository");
    rmSync(join(cases, "signin"));
    const seen: string[] = [];
    const fin = await addListed(k, rec.id, (r) => seen.push(r.name), deps);
    say(names(k).length === 34 && fin.done_at !== null && seen.length === 30, "sign-in: after sign-in the same act finishes the other 30");
  }),

  // ---- connected, but not read: the same act tries it again. Plant: placed() calling every connected row "already" ----
  scenario("unread", async ({ k, env, w, say }) => {
    const root = join(w, "root"), one = join(root, "one");
    mkdirSync(one, { recursive: true }); writeFileSync(join(one, "a.ts"), "export const a = 1;\n");
    for (const a of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "c"]]) spawnSync(real, ["-C", one, ...a]);
    const read = k.sync.bind(k);
    k.sync = (async (source: Parameters<typeof read>[0]) => ({ source, ok: false, note: "planted", items: 0, differences: null })) as unknown as typeof k.sync;
    const first = await addListed(k, (await listPlace(k, root, { deps: { env } })).id, () => {}, { env });
    k.sync = read;
    const again = await listPlace(k, root, { deps: { env } });
    const states = again.rows.map((r) => r.state).join();
    const done = await addListed(k, again.id, () => {}, { env });
    say(first.rows[0]?.state === "failed" && states === "to_add" && done.rows[0]?.state === "added" && k.store.sources()[0]?.commit_sha !== null, `unread: a row that was not read is tried again (${first.rows[0]?.state}, ${states}, ${done.rows[0]?.state})`);
  }),

  // ---- what is served about a connected repository, its documents and its tickets ----
  // Plants: code_index.ts keeping the rows of a changed file whose indexer failed; drift.ts without hadFunction; connect_tracker.ts with note null whatever was cut.
  scenario("served", async ({ k, w, bin, cases, say }) => {
    const repo = join(w, "orders"), flag = join(cases, "indexer-fails");
    const g = (...a: string[]) => spawnSync(real, ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a]);
    const put = (path: string, text: string) => { mkdirSync(join(repo, "src"), { recursive: true }); writeFileSync(join(repo, path), text); g("add", "-A"); g("commit", "-q", "-m", "c"); };
    mkdirSync(repo, { recursive: true }); g("init", "-q");
    writeFileSync(join(repo, "package.json"), '{ "name": "@acme/api", "version": "1.0.0" }\n');
    put("src/customer.ts", 'export interface Customer {\n  id: string;\n  name: string;\n}\nexport function findCustomer(id: string): Customer {\n  return { id, name: "a" };\n}\n');
    writeFileSync(join(bin, "scip-typescript"), `#!/bin/sh\n[ -e "${flag}" ] && exit 1\nwhile [ $# -gt 0 ]; do [ "$1" = --output ] && out="$2"; shift; done\ncp "${join(import.meta.dir, "knowledge", "api.scip")}" "$out"\n`, { mode: 0o755 });
    const s = k.connect(repo);
    await k.sync(s);
    const defined = (): number => k.find("symbol", "findCustomer").code.filter((c) => c.match === "symbol").length;
    const before = defined();
    put("src/customer.ts", "export const gone = 1;\n");
    writeFileSync(flag, "");
    await k.sync(k.store.source(s.id)!);
    say(before === 1 && defined() === 0, `served: a failed indexer leaves no line that is gone (${before}, ${defined()})`);

    put("src/remove.ts", "export function removeOrder(): void {}\n");
    put("src/remove.ts", "export const kept = 1;\n");
    await k.sync(k.store.source(s.id)!);
    const answer = (body: unknown): Response => new Response(JSON.stringify(body));
    const env = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_EMAIL: "a@example.invalid", JIRA_API_TOKEN: "not-a-real-token", LINEAR_API_KEY: "not-a-real-key" };
    const adf = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] };
    const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const u = new URL(url);
      if (u.hostname === "api.linear.app") {
        return answer({ data: String(init?.body).includes("viewer") ? { viewer: { id: "ann" }, organization: { users: { nodes: [] } }, teams: { nodes: [{ id: "t", private: true, members: { nodes: [{ id: "ann" }] } }] } }
          : { issues: { nodes: [{ identifier: "ENG-1", title: "Queue", description: "queue", url: "https://linear.app/a/issue/ENG-1", updatedAt: "2026-03-01T00:00:00Z", state: { name: "Todo" }, comments: { nodes: [], pageInfo: { hasNextPage: true } } }], pageInfo: { hasNextPage: false } } } });
      }
      if (u.pathname.endsWith("/myself") || u.pathname.endsWith("/user/current")) return answer({ accountId: "ann" });
      if (u.pathname.endsWith("/permission/search")) return answer([{ accountId: "ann" }]);
      if (u.pathname.endsWith("/memberof")) return answer({ results: [] });
      if (u.pathname.includes("/space/")) return answer({ permissions: [] });
      if (u.pathname.endsWith("/content/search")) return answer({ results: [{ id: "8", title: "Order removal", body: { storage: { value: "<p>Orders are removed by <code>removeOrder()</code></p>" } }, version: { when: "2030-01-05T00:00:00Z" }, _links: { webui: "/pages/8" }, ancestors: [], restrictions: { read: { restrictions: { user: { results: [] }, group: { results: [] } } } } }] });
      return answer({ isLast: true, issues: [{ key: "SHOP-1", fields: { summary: "Currency", description: adf, updated: "2026-03-01T10:00:00.000+0000", status: { name: "Done" }, comment: { total: 40, comments: [] } } }] });
    };
    const far = new Knowledge(k.store, k.index, { env, fetch });
    await far.sync(far.connect("confluence:ENG"));
    const lost = far.drift();
    say(lost.length === 1 && lost[0]!.reasons[0]!.includes("removeOrder()"), `served: a document naming only a removed function is reported (${lost.length})`);
    const linear = await far.sync(far.connect("linear:ENG")), jira = await far.sync(far.connect("jira:SHOP"));
    say(String(linear.note).includes("not every comment was read on ENG-1") && String(jira.note).includes("not every comment was read on SHOP-1"), `served: comments that were not read are named (${linear.note}; ${jira.note})`);
  }),

  // ---- no space at row 8 ----
  scenario("space", async ({ k, env, w, cases, say }) => {
    const c = company(join(w, "company")), deps: ManyDeps = { env, hosts: [c.adapter], freeKb: free(1e12) };
    writeFileSync(join(cases, "nospace"), "");
    const rec = await listPlace(k, c.address, { deps });
    const done = await addListed(k, rec.id, () => {}, deps);
    const r8 = done.rows.find((r) => r.name.endsWith("repo-08"))!;
    say(r8.state === "failed" && /no space left/i.test(r8.why ?? ""), "space: row 8 failed with the sentence");
    say(done.rows.filter((r) => r.state === "added").length === SPACE - 1 && done.rows.filter((r) => r.state === "waiting").length === 34 - SPACE, "space: rows 1 to 7 added, the 26 after row 8 wait");
    say(!existsSync(join(k.store.dir, "checkouts", "local", "local", "acme", "repo-08")), "space: no half folder is left");
    rmSync(join(cases, "nospace"));
    const fin = await addListed(k, rec.id, () => {}, deps);
    say(fin.done_at !== null && names(k).length === 34 && fin.rows.every((r) => r.state !== "failed" && r.state !== "waiting"), "space: with space again the same act adds row 8 and the rest");
  }),

  // ---- need above free: the sentence, and nothing cloned ----
  scenario("disk", async ({ k, env, w, say }) => {
    const c = company(join(w, "company"));
    const rec = await listPlace(k, c.address, { deps: { env, hosts: [c.adapter], freeKb: free(1000) } });
    say(rec.need_kb === 3400 && rec.free_kb === 1000 && diskSentence(rec) === "This needs about 3 MB and 1000 KB is free.", `disk: ${diskSentence(rec)}`);
    say(names(k).length === 0, "disk: nothing is cloned by listing");
  }),

  // ---- a folder of 12 checkouts at depth 1 and 2, then a file of addresses ----
  scenario("folder", async ({ k, env, w, say }) => {
    const root = join(w, "checkouts");
    const git = (cwd: string, ...a: string[]): void => { spawnSync(real, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd }); };
    const make = (p: string): void => { mkdirSync(p, { recursive: true }); git(p, "init", "-q", "-b", "main"); writeFileSync(join(p, "a.txt"), "hello folder\n"); git(p, "add", "a.txt"); git(p, "commit", "-q", "-m", "one"); };
    for (let i = 1; i <= 6; i++) make(join(root, `top-${i}`));
    for (let i = 1; i <= 6; i++) make(join(root, "team", `deep-${i}`));
    mkdirSync(join(root, "not-a-repo"), { recursive: true });
    say(placeKind(root) === "folder" && placeKind(join(root, "top-1")) === "one", "folder: a folder of checkouts is a folder, a checkout is one");
    const rec = await listPlace(k, root, { deps: { env } });
    say(rec.kind === "folder" && rec.rows.length === 12 && rec.need_kb === 0, "folder: 12 listed, nothing to clone");
    const done = await addListed(k, rec.id, () => {}, { env });
    say(names(k).length === 12 && done.rows.every((r) => r.state === "added"), "folder: 12 added");
    const second = await listPlace(k, root, { deps: { env } });
    say(second.rows.every((r) => r.state === "already") && second.done_at !== null, "folder: listed again, every row is already here and there is nothing to add");
    const company2 = standInCompany(join(w, "company"), ["one", "two"]);
    writeFileSync(join(w, "places.txt"), `${["# a file of addresses", `file://${company2.dir}/acme/one.git`, `file://${company2.dir}/acme/two.git`, "", join(root, "top-1"), "github:acme/web", "not a place at all"].join("\n")}\n`);
    say(placeKind(join(w, "places.txt")) === "file", "file: a text file is a file");
    const fr = await listPlace(k, join(w, "places.txt"), { deps: { env } });
    const states = fr.rows.map((r) => `${r.name}:${r.state}`).join(" ");
    say(fr.kind === "file" && fr.rows.filter((r) => r.state === "to_add").length === 2 && fr.rows.filter((r) => r.state === "already").length === 1 && fr.rows.filter((r) => r.state === "skipped").length === 2, `file: 2 addresses to add, 1 folder already here, 2 lines said no (${states})`);
    const fd = await addListed(k, fr.id, () => {}, { env });
    say(fd.rows.filter((r) => r.state === "added").length === 2 && names(k).length === 14, "file: the 2 addresses are cloned and added");
  }),

  // ---- GitHub's list through a stand-in gh: one argv, no shell, an unreadable name dropped, a lost sign-in a sentence ----
  scenario("github", async ({ say }) => {
    const calls: string[][] = [];
    const rows = [{ nameWithOwner: "acme/web", isArchived: false, isFork: false, isEmpty: false, diskUsage: 120 }, { nameWithOwner: "acme/old", isArchived: true, isFork: false, isEmpty: false, diskUsage: 5 },
      { nameWithOwner: "acme/fk", isArchived: false, isFork: true, isEmpty: false, diskUsage: null }, { nameWithOwner: "acme/web", isArchived: false, isFork: false, isEmpty: false, diskUsage: 1 }, { nameWithOwner: "acme/x; rm -rf /", isArchived: false, isFork: false, isEmpty: true, diskUsage: 0 }];
    let mode: "ok" | "out" | "none" = "ok";
    const gh = async (argv: string[]) => {
      calls.push(argv);
      if (mode === "out") return { code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login ghp_secret" };
      if (mode === "none") return { code: 1, stdout: "", stderr: "GraphQL: Could not resolve to an Organization or User with the login of 'nobody'." };
      return { code: 0, stdout: JSON.stringify(rows), stderr: "" };
    };
    const g = githubAdapter({ gh });
    const ok = await g.listRepositories!({ host: "github.com", owner: "acme", env: {} });
    say(ok.ok && ok.value.length === 3 && ok.value[0]!.address === "https://github.com/acme/web.git" && ok.value[1]!.archived && ok.value[2]!.fork && ok.value[2]!.size_kb === null, "github: the list is read once per name, with archived, fork and size, and an unplain name is dropped");
    say(calls.length === 1 && calls[0]![0] === "repo" && calls[0]![1] === "list" && calls[0]!.includes("acme") && !calls[0]!.some((a) => /[;&|]/.test(a)), "github: one gh call with a fixed argv");
    const bad = await g.listRepositories!({ host: "github.com", owner: "acme; rm -rf /", env: {} });
    say(!bad.ok && calls.length === 1, "github: an owner that is not a plain name never reaches gh");
    const other = await g.listRepositories!({ host: "ghe.example.com", owner: "acme", env: {} });
    say(!other.ok && calls.length === 1, "github: a host that is not the one gh is set to is not asked");
    mode = "out";
    const out = await g.listRepositories!({ host: "github.com", owner: "acme", env: {} });
    say(!out.ok && /gh auth login/.test(out.reason) && !out.reason.includes("ghp_secret") && out.retryable === false, "github: a lost sign-in is one sentence with the sign-in command, and no token in it");
    mode = "none";
    const none = await g.listRepositories!({ host: "github.com", owner: "nobody", env: {} });
    say(!none.ok && /no owner named nobody/.test(none.reason), "github: an owner it cannot see is one sentence");
  }),

  // ---- refusals ----
  scenario("refuse", async ({ k, env, w, say }) => {
    const refused = async (place: string): Promise<string> => { try { await listPlace(k, place, { deps: { env } }); return ""; } catch (e) { return e instanceof ManyRefusal ? e.message : `threw ${(e as Error).message}`; } };
    const unknown = await refused(join(w, "nothing-here"));
    say(unknown === "I cannot tell what this is. Give a folder, an address of one repository, an address of an owner, or a file of addresses.", `refuse: a place that is nothing known gets the sentence (${unknown.slice(0, 40)})`);
    const emptyDir = join(w, "empty-dir"); mkdirSync(emptyDir, { recursive: true });
    say((await refused(emptyDir)).startsWith("No git checkout was found in that folder"), "refuse: a folder with no checkout says so");
    const plain = await refused("https://git.example.test/acme");
    say(plain === "This host gives no list of repositories. Give a folder that holds the checkouts, or a file with one address per line.", "refuse: a plain git host asked for an owner gets the sentence naming folder and file");
    say(/user name or a token/.test(await refused("https://bob:secret@git.example.test/acme")), "refuse: an address with a user name or token");
    const garbage = join(w, "garbage.txt"); writeFileSync(garbage, "just some words\nand more words\n");
    say((await refused(garbage)).startsWith("I cannot tell what this is"), "refuse: a file with no folder or address in it");
    say(!JSON.stringify(records(k)).includes("secret"), "refuse: no secret reached a record");
    say((await codeHostSays("https://git.example.test/acme")).lists === plain, "refuse: the registry says plain git cannot list");
    say((await codeHostSays("https://github.com/acme/web.git")).lists === true, "refuse: the registry says GitHub can list");
  }),
]);
console.log(all.flat().join("\n"));
