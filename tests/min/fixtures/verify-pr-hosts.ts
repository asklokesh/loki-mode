import "./home-guard.ts";
// Driver for loki verify-pr on Bitbucket Cloud and Azure DevOps (integrations/bitbucket.ts, azure_devops.ts, commands/verify_pr.ts). New file: the other verify-pr
// drivers answer for GitHub only. Every call is answered here by a replaced fetch; nothing leaves the machine, and docker and gh are not used.
// Prints "PASS: <leg>" or "FAIL: <leg>: <why>", then "VPH-DONE". Usage: bun verify-pr-hosts.ts <repo root> <tmp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const src = (p: string) => join(ROOT!, "loki-ts/src", p);
const pr = await import(src("integrations/pull_reader.ts"));
const { bitbucketAdapter } = await import(src("integrations/bitbucket.ts"));
const { azureDevopsAdapter } = await import(src("integrations/azure_devops.ts"));
const vp = await import(src("commands/verify_pr.ts"));

const expect = (leg: string, cond: boolean, why: string) => {
  if (cond) return console.log(`  PASS: ${leg}`);
  process.exitCode = 1;
  console.log(`  FAIL: ${leg}: ${why}`);
};

type Answer = { status?: number; body?: unknown };
let calls: string[] = [];
let answer: (url: URL) => Answer = () => ({ status: 404 });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  calls.push(`${init?.method ?? "GET"} ${url.host}${url.pathname}${url.search}`);
  const a = answer(url);
  return new Response(a.body === undefined ? "" : JSON.stringify(a.body), { status: a.status ?? 200 });
}) as typeof fetch;

const HEAD = "a".repeat(40), TIP = "b".repeat(40), MOVED = "c".repeat(40);
const RECEIPT = "<!-- loki-receipt-run: 20260101-000000-abcd -->";

interface World { state?: string; head?: string; tip?: string; fork?: string; page2?: number; comment?: string; fail?: number }
const bb = (w: World) => (u: URL): Answer => {
  if (w.fail) return { status: w.fail };
  const p = u.pathname.replace("/2.0/repositories/ws/repo", "");
  if (p === "/pullrequests/5") return { body: { state: w.state ?? "OPEN", author: { nickname: "dev" }, source: { commit: { hash: w.head ?? HEAD }, repository: { links: { html: { href: w.fork ?? "https://bitbucket.org/ws/repo" } } } }, destination: { branch: { name: "release/1" } } } };
  if (p === "/refs/branches/release/1") return { body: { target: { hash: w.tip ?? TIP } } };
  if (p === "") return { body: { mainbranch: { name: "main" } } };
  if (p === "/pullrequests/5/comments") {
    if (u.searchParams.get("page") === "2") return w.page2 ? { status: w.page2 } : { body: { values: [{ content: { raw: w.comment ?? "two" } }] } };
    return { body: { values: [{ content: { raw: "one" } }], next: "https://api.bitbucket.org/x?page=2" } };
  }
  return { status: 404 };
};
const az = (w: World) => (u: URL): Answer => {
  if (w.fail) return { status: w.fail };
  const p = u.pathname.replace(/^\/org\/proj\/_apis\/git\/repositories\/repo/, "");
  if (p === "/pullrequests/5") return { body: { status: w.state ?? "active", createdBy: { uniqueName: "dev" }, lastMergeSourceCommit: { commitId: w.head ?? HEAD }, targetRefName: "refs/heads/main", ...(w.fork ? { forkSource: { repository: { remoteUrl: w.fork } } } : {}) } };
  if (p === "/refs") return { body: { value: [{ name: "refs/heads/main-old", objectId: MOVED }, { name: "refs/heads/main", objectId: w.tip ?? TIP }] } };
  if (p === "") return { body: { defaultBranch: "refs/heads/main" } };
  if (p === "/pullRequests/5/threads") return w.page2 ? { status: w.page2 } : { body: { value: [{ comments: [{ content: "one" }] }, { comments: [{ content: w.comment ?? "two" }] }] } };
  return { status: 404 };
};

const HOSTS = [
  { name: "bitbucket", key: "LOKI_BITBUCKET_TOKEN", url: "https://bitbucket.org/ws/repo/pull-requests/5", world: bb, adapter: bitbucketAdapter(), closed: "DECLINED", merged: "MERGED", foreign: "https://elsewhere.example/ws/repo", clone: "https://bitbucket.org/ws/repo.git" },
  { name: "azure-devops", key: "LOKI_AZURE_DEVOPS_TOKEN", url: "https://dev.azure.com/org/proj/_git/repo/pullrequest/5", world: az, adapter: azureDevopsAdapter(), closed: "abandoned", merged: "completed", foreign: "https://elsewhere.example/org/proj/_git/repo", clone: "https://dev.azure.com/org/proj/_git/repo" },
];

for (const h of HOSTS) {
  const env: NodeJS.ProcessEnv = { HOME: process.env["HOME"], [h.key]: "key" };
  const ref = pr.parseHostPull(h.url, env);
  expect(`${h.name}: the address is read`, ref?.system === h.name && ref.number === 5, JSON.stringify(ref));
  const read = async (w: World) => { answer = h.world(w); calls = []; return pr.readHostPull(ref, env); };

  const ok = await read({});
  expect(`${h.name}: head, target and clone address`, !("blocked" in ok) && ok.meta.headSha === HEAD && ok.meta.targetSha === TIP && ok.meta.cloneUrl === h.clone && ok.meta.author === "dev", JSON.stringify(ok));
  expect(`${h.name}: the reads only read`, calls.length > 0 && calls.every((c) => c.startsWith("GET ")), calls.join(" | "));
  expect(`${h.name}: the key signs the fetch and no branch ref is claimed`, pr.pullAccess(ref, env).token === "key" && pr.pullAccess(ref, env).headRef === null, JSON.stringify(pr.pullAccess(ref, env)));
  for (const fail of [401, 403, 404]) {
    const r = await read({ fail });
    expect(`${h.name}: ${fail} blocks with a reason`, "blocked" in r && (fail === 404 ? r.blocked.includes("404") : r.blocked.includes(h.key)), JSON.stringify(r));
  }
  const closed = await read({ state: h.closed });
  expect(`${h.name}: a closed pull request is still read`, !("blocked" in closed), JSON.stringify(closed));
  const merged = await read({ state: h.merged });
  expect(`${h.name}: a merged pull request is refused`, "blocked" in merged && merged.blocked.includes("merged"), JSON.stringify(merged));
  const fork = await read({ fork: h.foreign });
  expect(`${h.name}: a fork on another host is refused`, "blocked" in fork && fork.blocked.includes("another host"), JSON.stringify(fork));

  const live = await read({});
  answer = h.world({ head: MOVED, tip: MOVED });
  const now = await live.current();
  expect(`${h.name}: a moved head and target are seen`, now?.head === MOVED && now.target === MOVED, JSON.stringify(now));
  answer = h.world({ fail: 500 });
  expect(`${h.name}: a failed second read is unknown`, (await live.current()) === null, "it gave commits");

  const said = async (w: World) => { const r = await read({}); answer = h.world(w); calls = []; try { await r.findings(); return "none"; } catch (e) { return e instanceof pr.FindingsUnknown ? (e as Error).message : `other: ${e}`; } };
  expect(`${h.name}: comments with no receipt leave nothing open`, (await said({})) === "none", "it refused");
  const onLast = await said({ comment: RECEIPT });
  expect(`${h.name}: a receipt in the last comment cannot be judged`, onLast.includes("Loki receipt"), onLast);
  const lost = await said({ page2: 500 });
  expect(`${h.name}: a failed page makes the comments unknown`, lost.includes("could not be read"), lost);

  calls = [];
  const bare = await h.adapter.readPull({ remote: `https://${ref.host}/${ref.repo}`, change: "5", env: {} });
  expect(`${h.name}: no key names the variable and sends nothing`, !bare.ok && bare.reason.includes(h.key) && calls.length === 0, `${JSON.stringify(bare)} ${calls.join(" | ")}`);
}

// Azure DevOps by an ssh remote: the API is asked at dev.azure.com, and git is given an https address there.
answer = az({}); calls = [];
const ssh = await azureDevopsAdapter().readPull!({ remote: "git@ssh.dev.azure.com:v3/org/proj/repo", change: "5", env: { LOKI_AZURE_DEVOPS_TOKEN: "key" } });
expect("azure-devops: an ssh remote is read over https", ssh.ok && ssh.value.cloneUrl === "https://dev.azure.com/org/proj/_git/repo" && calls.every((c) => c.startsWith("GET dev.azure.com/")), `${JSON.stringify(ssh)} ${calls.join(" | ")}`);

// Bitbucket Data Center: refused before any call, for both reads.
calls = [];
const dc = { remote: "https://bitbucket.corp.example/projects/X/repos/y", change: "5", env: { LOKI_BITBUCKET_TOKEN: "key" } };
const dcPull = await bitbucketAdapter().readPull!(dc), dcSaid = await bitbucketAdapter().pullComments!(dc);
expect("bitbucket: Data Center is refused before any call", !dcPull.ok && !dcSaid.ok && calls.length === 0, `${JSON.stringify([dcPull, dcSaid])} ${calls.join(" | ")}`);

// A branch behind its target: what the target changed since is not the pull request's own. git is pointed at a repository here in place of the host's address.
const origin = join(TMP!, "origin");
mkdirSync(origin, { recursive: true });
const git = (...a: string[]) => execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();
const commit = (file: string) => { writeFileSync(join(origin, file), `${file}\n`); git("add", file); git("commit", "-qm", file); return git("rev-parse", "HEAD"); };
git("init", "-q", "-b", "main");
git("config", "uploadpack.allowAnySHA1InWant", "true");
commit("start.txt");
git("checkout", "-qb", "change");
const own = commit("README.md");
git("checkout", "-q", "main");
const moved = commit("later.test.js");
const cloneUrl = "https://bitbucket.org/ws/repo.git";
const behind = { baseSha: moved, targetSha: moved, headSha: own, cloneUrl, issueRefs: [] as string[], files: undefined as string[] | undefined };
vp.defaultCheckout({ repo: "ws/repo", number: 5, host: "bitbucket.org", system: "bitbucket" }, behind, join(TMP!, "behind"), { ...process.env, LOKI_BITBUCKET_TOKEN: "", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: cloneUrl });
expect("a behind branch: only the pull request's own files are its own", JSON.stringify(behind.files) === JSON.stringify(["README.md"]), JSON.stringify(behind.files));

// The command itself.
for (const k of ["LOKI_BITBUCKET_TOKEN", "LOKI_AZURE_DEVOPS_TOKEN", "LOKI_CODE_HOSTS", "GH_HOST"]) delete process.env[k];
process.chdir(TMP!);
let out = "", err = "";
const [w, e] = [process.stdout.write, process.stderr.write];
const run = async (args: string[], inject = {}) => {
  out = ""; err = ""; calls = [];
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => ((err += s), true)) as typeof process.stderr.write;
  try { return await vp.runVerifyPr(args, inject); } finally { process.stdout.write = w; process.stderr.write = e; }
};
for (const h of HOSTS) {
  await run([h.url, "--out", join(TMP!, h.name)]);
  expect(`${h.name}: the command with no key names the variable and sends nothing`, out.includes(h.key) && calls.length === 0, `${out}${err}`);
}
await run(["https://unknown.example/a/b/pull-requests/1", "--out", join(TMP!, "unknown")]);
expect("an unknown address gets the same message as before", err === "loki verify-pr: not a PR url or owner/repo#N: https://unknown.example/a/b/pull-requests/1 (servers accepted: github.com; for a GitHub Enterprise Server set GH_HOST to its host name)\n", err);
await run(["o/r#1", "--out", join(TMP!, "github")], { prMeta: () => { throw new Error("stand-in"); }, current: () => null });
const kept = JSON.parse(readFileSync(join(TMP!, "github", "verify-pr-result.json"), "utf8"));
expect("a GitHub result names no system and prints as before", out.startsWith("pr: o/r#1\nverdict: NOT PROVEN\n") && !("system" in kept.pr) && !("host" in kept.pr) && calls.length === 0, `${out}${JSON.stringify(kept.pr)}`);
console.log("VPH-DONE");
