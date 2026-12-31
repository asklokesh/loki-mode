import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: GET /v1/verify-pr/checks, /setup and /preview (packages/control-plane/src/server/repos.ts), release 11.250.0.
// Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: control-hub.ts drives the Hub's older read routes and none owns the pull request check routes.
// In-process, gh stubbed (the ghImpl seam), nothing bound, no network, no real gh. Usage: bun control-verify-routes.ts <repo root> <temp dir>
//
// Planted defects (each applied to one file after this driver was written, seen red, then restored with git checkout; run 2026-12-19):
//   P1 repos.ts parseChecks: take runs[runs.length - 1] (the oldest rerun) instead of the newest: V1 "a rerun" red.
//   P2 repos.ts kindOfExternalId: return m[1] without checking the list: V3 red.
//   P3 repos.ts mountVerifyPr: drop the peerIsLoopback guard of /setup: V5 red.
//   P4 repos.ts setup: treat any non-zero gh answer on the file as "not set up": S2 "a gh failure is not a 404" red.
//   P5 repos.ts checks: skip the 60 s cache: V7 red.
//   P6 (review fixes) query back to checkSuites(first:20) with no suite filter: V8 red. P7 -f back to -F for owner and name: V8 red.
//   P8 ghRunner: drop the killed check: V9 red. P9 drop the SAML line of ghTrouble: V10 red. P10 drop the sec-fetch-site check: V11 red.
//   P11 drop the gh limiter: V11 red. P12 checkoutOf compares the folder name, not the origin: S4 red. P13 branch rule back to the old regexp: S5 red.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const ROOT = process.argv[2]!, T = realpathSync(process.argv[3]!);
process.env.LOKI_WORKSPACE_FILE = join(T, "workspace.json");
const CP = join(ROOT, "packages/control-plane/src");
const verFile = join(T, "VERSION"); writeFileSync(verFile, "9.8.7\n"); process.env.LOKI_VERSION_FILE = verFile;
const { createApp } = await import(join(CP, "server/app.ts"));
const { Hono } = await import(join(ROOT, "packages/control-plane/node_modules/hono"));
const schema = await import(join(CP, "db/schema.ts"));
const vp = await import(join(ROOT, "loki-ts/src/commands/verify_pr.ts"));
for (const k of ["log", "warn", "error", "info", "debug"] as const) (console as unknown as Record<string, () => void>)[k] = () => {};
process.stderr.write = (() => true) as typeof process.stderr.write;

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const eq = (a: unknown, b: unknown, w: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
const ok = (c: unknown, w: string) => { if (!c) throw new Error(w); };

type Gh = (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
let n = 0;
const mk = (gh: Gh) => { const dir = join(T, `app-${++n}`); rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, "repo"), { recursive: true }); return createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, ghImpl: gh }); };
const call = async (t: ReturnType<typeof mk>, path: string, peer = "127.0.0.1") => {
  const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1" } }), { requestIP: () => ({ address: peer }) });
  const text = await r.text(); let json: any = {}; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, text, json };
};

const run = (o: { name?: string; ext?: string | null; title?: string; summary?: string; conclusion?: string | null; at?: string | null }) => ({ name: o.name ?? "Loki verify", externalId: o.ext ?? null, title: o.title ?? "", summary: o.summary ?? "", conclusion: o.conclusion ?? null, status: "COMPLETED", completedAt: o.at ?? null, permalink: "https://github.com/acme/api/runs/1" });
const node = (num: number, runs: unknown[][], extra: Record<string, unknown> = {}) => ({ number: num, title: `Change ${num}`, url: `https://github.com/acme/api/pull/${num}`, updatedAt: "2026-12-18T10:00:00Z", author: { login: "dev1" }, headRefOid: "a".repeat(40), commits: { nodes: [{ commit: { checkSuites: { nodes: runs.map((r) => ({ checkRuns: { nodes: r } })) } } }] }, ...extra });
const answer = (nodes: unknown[], total = nodes.length) => JSON.stringify({ data: { repository: { pullRequests: { totalCount: total, nodes } } } });

await leg("V1 the answer's shape: one row per open pull request, the newest Loki verify run of its head commit, the run's own text", async () => {
  const calls: string[][] = [];
  const t = mk(async (argv) => { calls.push(argv); return { code: 0, stdout: answer([
    node(7, [[run({ ext: "loki-verify/1 VERIFIED", title: "Verified: the test went from failing to passing", summary: "S", conclusion: "SUCCESS", at: "2026-12-18T09:00:00Z" })]]),
    node(8, [[run({ ext: "loki-verify/1 FAILED", title: "older", conclusion: "FAILURE", at: "2026-12-18T08:00:00Z" })], [run({ ext: "loki-verify/1 TESTED", title: "a rerun", conclusion: "NEUTRAL", at: "2026-12-18T09:30:00Z" }), run({ name: "Other check", ext: "loki-verify/1 BLOCKED" })]]),
  ], 3), stderr: "" }; });
  const r = await call(t, "/v1/verify-pr/checks?repo=acme/api");
  eq(r.status, 200, r.text.slice(0, 200));
  eq(Object.keys(r.json).sort(), ["prs", "read_at", "repo", "truncated"], "top keys");
  eq([r.json.repo, r.json.truncated, r.json.prs.length], ["acme/api", true, 2], "repo, truncated (3 open, 2 read), rows");
  eq(Object.keys(r.json.prs[0]).sort(), ["author", "check", "draft", "head_sha", "number", "receipt", "title", "updated_at", "url"], "row keys");
  eq(r.json.prs[0].check, { kind: "VERIFIED", conclusion: "success", title: "Verified: the test went from failing to passing", summary: "S", url: "https://github.com/acme/api/runs/1", completed_at: "2026-12-18T09:00:00Z" }, "first check");
  eq([r.json.prs[1].check.kind, r.json.prs[1].check.title], ["TESTED", "a rerun"], "a rerun: the newest run wins, a differently named check is ignored");
  ok(calls.length === 1 && calls[0]![0] === "api" && calls[0]![1] === "graphql", "one gh call for the repository");
  ok(!Number.isNaN(Date.parse(r.json.read_at)), "read_at is a time");
  t.close();
});

await leg("V1b every checks list reads the target tip without enabling proof access or passing through check text", async () => {
  const tip = "b".repeat(40), old = "b".repeat(39) + "a";
  const row = (number: number, base: string, oid: string | null) => node(number, [[{
    ...run({ ext: "loki-verify/1 VERIFIED", title: "Verified", conclusion: "SUCCESS" }),
    text: JSON.stringify({ version: 1, head: "a".repeat(40), base, target: base, private: "local-only detail" }),
  }]], { baseRef: oid ? { target: { oid } } : null, baseRefOid: old });
  const t = mk(async argv => {
    const q = argv.find(v => v.startsWith("query=")) ?? "";
    ok(q.includes("baseRef{target{oid}}") && q.includes("summary text"), "resolve the branch and read the full check revision");
    return { code: 0, stdout: answer([row(1, old, tip), row(2, tip, tip), row(3, old, null)]), stderr: "" };
  });
  const r = await call(t, "/v1/verify-pr/checks?repo=acme/api");
  eq(r.json.prs.map((p: any) => [p.base_sha ?? null, !!p.stale, !!p.proof_source]),
    [[tip, true, false], [tip, false, false], [null, true, false]], "live target and exact decision pins");
  ok(!r.text.includes("local-only detail"), "raw check data stays out of the answer");
  t.close();
});

await leg("V1b a run with our kind wins over a newer run that only has the name", async () => {
  const t = mk(async () => ({ code: 0, stdout: answer([node(9, [[run({ ext: "loki-verify/1 FAILED", title: "ours", conclusion: "FAILURE", at: "2026-12-18T08:00:00Z" })], [run({ title: "a job of the same name", conclusion: "SUCCESS", at: "2026-12-18T09:00:00Z" }), run({ title: "still going", at: null })]])]), stderr: "" }));
  const r = await call(t, "/v1/verify-pr/checks?repo=acme/api");
  eq([r.json.prs[0].check.kind, r.json.prs[0].check.title], ["FAILED", "ours"], "our kind wins");
  t.close();
});

await leg("V2 a pull request with no Loki verify check has check null", async () => {
  const t = mk(async () => ({ code: 0, stdout: answer([node(1, [[]]), node(2, [])]), stderr: "" }));
  const r = await call(t, "/v1/verify-pr/checks?repo=acme/api");
  eq([r.status, r.json.prs.map((p: any) => p.check), r.json.truncated], [200, [null, null], false], "no checks");
  t.close();
});

await leg("V3 kind comes from external_id; null without it, with another form or with an unknown kind", async () => {
  const kinds = ["VERIFIED", "TESTED", "FAILED", "NOT_PROVEN", "NO_PROOF", "BLOCKED", "QUEUE", "OTHER_COMMIT"];
  const nodes = [...kinds.map((k, i) => node(i + 1, [[run({ ext: `loki-verify/1 ${k}`, title: k })]])), node(20, [[run({ title: "old", ext: null })]]), node(21, [[run({ ext: "loki-verify/2 VERIFIED" })]]), node(22, [[run({ ext: "loki-verify/1 SHINY" })]]), node(23, [[run({ ext: "something else" })]])];
  const t = mk(async () => ({ code: 0, stdout: answer(nodes), stderr: "" }));
  const r = await call(t, "/v1/verify-pr/checks?repo=acme/api");
  eq(r.json.prs.map((p: any) => p.check.kind), [...kinds, null, null, null, null], "kinds");
  eq(r.json.prs[8].check.title, "old", "a check from before the external_id keeps its title");
  t.close();
});

await leg("V4 a gh failure is 502 with its plain sentence; unreadable output is 502 too", async () => {
  const t = mk(async () => ({ code: 1, stdout: "", stderr: "gh: HTTP 401: Bad credentials" }));
  const r = await call(t, "/v1/verify-pr/checks?repo=acme/api");
  eq([r.status, r.json.error], [502, "The GitHub CLI (gh) is not signed in, or its sign-in has expired. Run gh auth login, then refresh."], "401");
  const t2 = mk(async () => ({ code: 0, stdout: "not json", stderr: "" }));
  eq((await call(t2, "/v1/verify-pr/checks?repo=acme/api")).status, 502, "unreadable");
  const t3 = mk(async () => ({ code: 1, stdout: "", stderr: "spawn gh ENOENT" }));
  ok((await call(t3, "/v1/verify-pr/checks?repo=acme/api")).json.error.includes("to read the pull requests"), "gh missing names what it was for");
  t.close(); t2.close(); t3.close();
});

const verifyRoutes = ["checks", "setup", "preview"];
await leg("V5 callers on another machine cannot read verification routes or start gh", async () => {
  let ran = 0;
  const t = mk(async () => { ran++; return { code: 0, stdout: answer([]), stderr: "" }; });
  const auth = await import(join(CP, "server/auth.ts"));
  for (const route of verifyRoutes) {
    const path = `/v1/verify-pr/${route}`;
    eq(auth.requiredScope("GET", path), "machine", route);
    eq((await call(t, path + "?repo=acme/api&pr=7", "10.0.0.9")).status, 403, route);
  }
  eq(ran, 0, "gh ran for a remote caller");
  t.close();
});

await leg("V5b preview one open PR and recheck both revisions with fresh GETs", async () => {
  const repo = "acme/shop", HEAD = "b".repeat(40), base = "a".repeat(40);
  const pull = { repo, number: 7, state: "open", merged: false, head: HEAD, source: "fix", branch: "main", defaultBranch: "main", files: 2 };
  let denied = false, tip = base;
  const paths: string[] = [];
  const t = mk(async (args) => {
    eq(args.slice(0, 5), ["api", "--hostname", "github.com", "--method", "GET"], "read only");
    paths.push(args[5]!);
    return { code: denied ? 1 : 0, stdout: args[5]!.includes("/pulls/") ? JSON.stringify(pull) : tip, stderr: "" };
  });
  const path = `/v1/verify-pr/preview?repo=${repo}&pr=7`, recheck = `${path}&head=${HEAD}&base=${base}`;
  const { actorStore } = await import(join(CP, "server/actor.ts"));
  const scoped = await actorStore.run({ kind: "user", label: "reader", orgId: "acme", userId: "reader", tokenId: "read",
    role: "member", scopes: ["runs:read"], repos: [repo], company: null }, () => call(t, path));
  eq([scoped.status, scoped.json.code, paths.length], [403, "scope_missing", 0], "a scoped reader cannot use the machine's GitHub login");
  const response = await call(t, path);
  eq(response.status, 200, "reader");
  eq(response.json, { repo, number: 7, head: HEAD, base, branch: "main", files: 2 }, "scope and pins");
  eq((await call(t, recheck)).status, 200, "unchanged");
  const reads = [`repos/${repo}/pulls/7`, `repos/${repo}/git/ref/heads/main`];
  eq(paths, [...reads, ...reads], "fresh reads");
  denied = true;
  eq((await call(t, recheck)).status, 502, "access lost");
  denied = false;
  pull.head = "c".repeat(40);
  eq((await call(t, recheck)).status, 409, "changed head");
  pull.head = HEAD;
  tip = "d".repeat(40);
  eq((await call(t, recheck)).status, 409, "changed base");
  pull.state = "closed";
  eq((await call(t, path)).status, 502, "closed");
  eq((await call(t, path + "&head=" + HEAD)).status, 400, "partial pins");
  t.close();
});

await leg("V5c a stopped Docker keeps the selection and one explicit recheck recovers it", async () => {
  const head = "a".repeat(40), base = "b".repeat(40), repo = "acme/api";
  const pull = { repo, number: 7, state: "open", merged: false, head, source: "fix", branch: "main", defaultBranch: "main", files: 1 };
  let tip = base;
  const t = mk(async args => ({ code: 0, stdout: args[5]!.includes("/pulls/") ? JSON.stringify(pull) : tip, stderr: "" }));
  const path = `/v1/verify-pr/preview?repo=${repo}&pr=7`, pinned = `${path}&head=${head}&base=${base}&preflight=1`;
  const scratch = mkdtempSync(join(T, "preflight-"));
  const docker = join(scratch, "docker"), calls = join(scratch, "docker.calls"), ready = join(scratch, "docker.ready");
  writeFileSync(docker, `#!/bin/sh
printf '%s\n' "$*" >> "${calls}"
[ "$*" = 'info --format {{.ServerVersion}}' ] && [ -f "${ready}" ] || exit 1
echo 27.1.0
`, { mode: 0o700 });
  const saved = { ...process.env };
  process.env.LOKI_VPR_DOCKER = docker;
  delete process.env.DOCKER_HOST;
  delete process.env.DOCKER_CONTEXT;
  try {
    eq((await call(t, path + "&preflight=1")).status, 400, "both pins are required");
    eq((await call(t, pinned, "10.0.0.9")).status, 403, "remote machine cannot probe");
    const first = await call(t, pinned);
    eq([first.status, first.json.head, first.json.base, first.json.preflight?.ready, first.json.preflight?.docker_daemon],
      [200, head, base, false, "unreachable"], "keep pins during setup");
    writeFileSync(ready, "");
    const retry = await call(t, pinned);
    eq([retry.json.head, retry.json.base, retry.json.preflight?.ready], [head, base, true], "manual retry");
    const id = retry.json.handoff;
    ok(/^[a-f0-9]{32}$/.test(id), "selection offered after recovery");
    const oldFetch = globalThis.fetch;
    const env = { LOKI_CONTROL_HUB_URL: "http://127.0.0.1:12345", LOKI_CONTROL_TOKEN: "owner" };
    const args = [repo + "#7", "--json", "--expect-head", head, "--expect-base", base, "--from-hub=" + id];
    let reads = 0, checks = 0, stdout = "";
    globalThis.fetch = (async (u: string, init: RequestInit) => {
      reads++;
      eq(init.redirect, "error", "never follow redirects");
      const headers = new Headers(init.headers);
      eq(headers.get("authorization"), "Bearer owner", "local token");
      headers.set("host", "127.0.0.1");
      return t.app.fetch(new Request(u, { headers }), { requestIP: () => ({ address: "127.0.0.1" }) });
    }) as typeof fetch;
    const invoke = (e: typeof env & Record<string, string>, argv = args) => vp.runVerifyPr(argv, { env: e,
      out: (text: string) => { stdout += text; }, err: () => {}, pinnedCurrent: () => { checks++; return { ...pull, target: "c".repeat(40) }; },
      prMeta: () => { throw new Error("stale selection reached checkout metadata"); } });
    try {
      eq(await invoke({ ...env, LOKI_CONTROL_URL: "https://remote.invalid" }), 2, "remote URL refused");
      eq(await invoke({ ...env, LOKI_E10_STAGE: "implement" }), 2, "agent refused");
      eq([reads, checks], [0, 0], "no remote calls or work");
      rmSync(ready);
      eq(await invoke(env), 2, "stopped Docker after handoff");
      eq([reads, checks], [1, 0], "no work during setup");
      writeFileSync(ready, "");
      eq(await invoke(env), 2, "verifier refuses moved target after claim");
      eq([reads, checks, JSON.parse(stdout).decision.outcome], [2, 1, "stale"], "fresh pinned verifier");
      eq(await invoke(env), 2, "one-use reference refused on replay");
      eq([reads, checks], [3, 1], "no second check");
      stdout = "";
      eq(await invoke(env, args.slice(0, -1)), 2, "manual fallback keeps the same pins");
      eq([reads, checks], [3, 2], "manual fallback skips only the Hub");
      const again = (await call(t, pinned)).json.handoff;
      const fresh = [...args.slice(0, -1), "--from-hub=" + again];
      let fetched = false;
      const code = await vp.runVerifyPr(fresh, { env, out: () => {}, err: () => {},
        pinnedCurrent: () => ({ ...pull, target: base }),
        prMeta: () => ({ headSha: head, baseSha: base, targetSha: base, cloneUrl: "fixture", issueRefs: [] }),
        checkout: () => { fetched = true; throw new Error("fixture checkout stopped"); } });
      eq([code, fetched], [2, true], "matching pins reach the existing verifier's checkout seam");
    } finally { globalThis.fetch = oldFetch; }
    tip = "c".repeat(40);
    eq((await call(t, pinned)).status, 409, "changed target requires a fresh preview");
    tip = base;
    pull.head = "d".repeat(40);
    eq((await call(t, pinned)).status, 409, "changed head requires a fresh preview");
    pull.head = head;
    process.env.DOCKER_HOST = "tcp://example.invalid:2375";
    eq((await call(t, pinned)).json.preflight?.docker_daemon, "unsupported_context", "no remote probe");
    eq(readFileSync(calls, "utf8").trim().split("\n"), Array(6).fill("info --format {{.ServerVersion}}"), "setup, recheck and successful claims only");
  } finally {
    for (const name of ["LOKI_VPR_DOCKER", "DOCKER_HOST", "DOCKER_CONTEXT"]) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    t.close();
  }
});

await leg("V6 a repository name that is not owner/name is 400 and gh is never run", async () => {
  let ran = 0;
  const t = mk(async () => { ran++; return { code: 0, stdout: answer([]), stderr: "" }; });
  for (const bad of ["", "acme", "acme/api/extra", "a b/c", "../x/y", "acme/api;rm", "-x/y"]) {
    for (const route of verifyRoutes) eq((await call(t, `/v1/verify-pr/${route}?repo=${encodeURIComponent(bad)}`)).status, 400, `${route} ${JSON.stringify(bad)}`);
  }
  eq((await call(t, "/v1/verify-pr/checks")).status, 400, "no repo");
  eq(ran, 0, "gh ran for a bad name");
  t.close();
});

await leg("V7 the answer is kept 60 seconds per repository, refresh=1 asks again, one repository failing does not spoil another", async () => {
  let ran = 0, fail = false;
  const t = mk(async (argv) => { ran++; return fail && argv.some((a) => a === "name=bad") ? { code: 1, stdout: "", stderr: "HTTP 404" } : { code: 0, stdout: answer([node(1, [[]])]), stderr: "" }; });
  await call(t, "/v1/verify-pr/checks?repo=acme/api"); await call(t, "/v1/verify-pr/checks?repo=acme/api");
  eq(ran, 1, "second read from memory");
  await call(t, "/v1/verify-pr/checks?repo=acme/api&refresh=1");
  eq(ran, 1, "refresh within 2 seconds of the last read is ignored");
  await new Promise((r) => setTimeout(r, 2100));
  await call(t, "/v1/verify-pr/checks?repo=acme/api&refresh=1");
  eq(ran, 2, "refresh asks gh");
  fail = true;
  eq((await call(t, "/v1/verify-pr/checks?repo=acme/bad")).status, 502, "bad repo");
  const ranBad = ran; await call(t, "/v1/verify-pr/checks?repo=acme/bad");
  eq(ran, ranBad, "a failure is remembered for a few seconds");
  eq((await call(t, "/v1/verify-pr/checks?repo=acme/api")).status, 200, "other repo still answers");
  t.close();
});

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/(.{60})/g, "$1\n");
const setupGh = (file: string | null, o: { branchFail?: boolean; fileErr?: string } = {}): Gh => async (argv) => {
  if (argv[3] === "repos/acme/api") return o.branchFail ? { code: 1, stdout: "", stderr: "HTTP 401" } : { code: 0, stdout: "trunk\n", stderr: "" };
  if (argv[3]?.startsWith("repos/acme/api/contents/.github/workflows/loki-verify.yml?ref=trunk")) return file === null ? { code: 1, stdout: "", stderr: o.fileErr ?? "gh: Not Found (HTTP 404)" } : { code: 0, stdout: b64(file) + "\n", stderr: "" };
  return { code: 1, stdout: "", stderr: `unexpected ${argv.join(" ")}` };
};

const repos = await import(join(CP, "server/repos.ts"));

await leg("V8 the query filters check suites by name at the suite level, and owner and name are sent as strings", async () => {
  const calls: string[][] = [];
  const t = mk(async (argv) => { calls.push(argv); return { code: 0, stdout: answer([]), stderr: "" }; });
  eq((await call(t, "/v1/verify-pr/checks?repo=gabrielecirulli/2048")).status, 200, "numeric name");
  const q = calls[0]!.find((a) => a.startsWith("query="))!;
  ok(q.includes('checkSuites(first:5,filterBy:{checkName:"Loki verify"})'), `suite filter missing: ${q.slice(0, 200)}`);
  ok(calls[0]!.includes("name=2048") && calls[0]![calls[0]!.indexOf("name=2048") - 1] === "-f", "name goes with -f");
  ok(calls[0]![calls[0]!.indexOf("owner=gabrielecirulli") - 1] === "-f", "owner goes with -f");
  ok(calls[0]!.includes("--hostname") && calls[0]![calls[0]!.indexOf("--hostname") + 1] === "github.com", "pinned to github.com");
  t.close();
});

await leg("V9 a gh that is killed at its timeout gives the took-too-long sentence, never Node's command line", async () => {
  const bin = join(T, "slow-gh"); writeFileSync(bin, "#!/bin/sh\nsleep 5\n", { mode: 0o755 });
  const r = await repos.ghRunner(bin, 300)(["api", "graphql", "-f", "query=query{secret}"]);
  eq([r.code, r.stderr], [124, "timed out"], "killed gh");
  ok(/took too long/.test(repos.ghTrouble(r.stderr, r.code, "the pull requests")), "sentence");
  const fail = join(T, "failing-gh"); writeFileSync(fail, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const f = await repos.ghRunner(fail, 2000)(["api", "graphql", "-f", "query=query{secret}"]);
  ok(!f.stderr.includes("query{secret}") && f.code === 3, `a failing gh leaks no argv: ${JSON.stringify(f)}`);
});

await leg("V10 gh's own words: SAML, no permission, resource limits and a rate limit each get their own plain sentence", async () => {
  const say = (e: string) => repos.ghTrouble(e, 1, "the pull requests");
  ok(/single sign-on/.test(say("Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization. (HTTP 403)")), "saml");
  ok(/may not read this/.test(say("Resource not accessible by personal access token (HTTP 403)")), "not accessible");
  ok(/too much to read/.test(say("gh: Resource limits for this query exceeded.")), "limits");
  ok(/too much to read/.test(say("stdout maxBuffer length exceeded")), "buffer");
  ok(/rate limit/.test(say("API rate limit exceeded (HTTP 403)")), "rate limit kept");
});

await leg("V11 a request from another site is refused and runs no gh; ten reads at once share one; gh runs at most four at a time", async () => {
  let ran = 0, now = 0, peak = 0;
  const t = mk(async (argv) => { ran++; now++; peak = Math.max(peak, now); await new Promise((r) => setTimeout(r, 40)); now--; return argv[1] === "graphql" ? { code: 0, stdout: answer([]), stderr: "" } : setupGh(null)(argv); });
  const hit = (path: string, h: Record<string, string>) => t.app.fetch(new Request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1", ...h } }), { requestIP: () => ({ address: "127.0.0.1" }) });
  for (const route of verifyRoutes) {
    eq((await hit(`/v1/verify-pr/${route}?repo=acme/api`, { "sec-fetch-site": "cross-site" })).status, 403, `${route} cross-site`);
    eq((await hit(`/v1/verify-pr/${route}?repo=acme/api`, { origin: "https://evil.example" })).status, 403, `${route} foreign origin`);
  }
  eq(ran, 0, "gh ran for another site");
  await Promise.all(Array.from({ length: 10 }, () => hit("/v1/verify-pr/setup?repo=acme/api", { "sec-fetch-site": "same-origin" })));
  eq(ran, 2, "ten simultaneous setup reads: one branch read and one file read");
  ran = 0; peak = 0;
  await Promise.all(Array.from({ length: 12 }, (_, i) => hit(`/v1/verify-pr/checks?repo=acme/r${i}`, {})));
  eq(ran, 12, "twelve repositories");
  ok(peak <= 4, `peak ${peak} gh at once`);
  t.close();
});

await leg("V12 a Hub that listens beyond this machine does not mount the routes: 404, not 403", async () => {
  const dir = join(T, "app-open"); rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, "repo"), { recursive: true });
  const t = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: false, ghImpl: async () => ({ code: 0, stdout: answer([]), stderr: "" }) });
  for (const route of verifyRoutes) eq((await call(t, `/v1/verify-pr/${route}?repo=acme/api`)).status, 404, route);
  t.close();
});

await leg("S1 file and file_no_action equal what loki verify-pr init writes for this version, byte for byte; the link fills the file in", async () => {
  const t = mk(setupGh(null));
  const r = await call(t, "/v1/verify-pr/setup?repo=acme/api");
  eq(r.status, 200, r.text.slice(0, 200));
  eq(Object.keys(r.json).sort(), ["default_branch", "file", "file_no_action", "fit", "installed", "link", "repo", "version"], "keys");
  eq(r.json.file, vp.initWorkflow("9.8.7"), "file");
  eq(r.json.file_no_action, vp.initWorkflow("9.8.7", { runsOn: "ubuntu-latest" }), "file without an action");
  ok(r.json.file.includes("loki-verify-pr.yml@v9.8.7") && !r.json.file_no_action.includes("uses: asklokesh/loki-mode"), "the two files differ the way the plan says");
  eq([r.json.repo, r.json.default_branch, r.json.version], ["acme/api", "trunk", "9.8.7"], "names");
  eq(r.json.link, vp.newFileLink("github.com", "acme/api", "trunk", vp.initWorkflow("9.8.7")), "link");
  t.close();
});

await leg("S2 installed: the pinned version of the file on the default branch; null on a 404; a gh failure is an error, never 'not set up'", async () => {
  const caller = vp.initWorkflow("11.249.0"), server = vp.initWorkflow("11.249.0", { runsOn: "self-hosted", requireVerified: true });
  const t1 = mk(setupGh(caller)), t2 = mk(setupGh(server)), t3 = mk(setupGh(null)), t4 = mk(setupGh("name: other\n")), t5 = mk(setupGh(null, { fileErr: "HTTP 401: Bad credentials" })), t6 = mk(setupGh(null, { branchFail: true }));
  eq((await call(t1, "/v1/verify-pr/setup?repo=acme/api")).json.installed, { version: "11.249.0", no_action: false, runs_on: null, require_verified: false, attest: false }, "caller file");
  const own = (await call(t2, "/v1/verify-pr/setup?repo=acme/api")).json;
  eq(own.installed, { version: "11.249.0", no_action: true, runs_on: "self-hosted", require_verified: true, attest: false }, "file with no action");
  eq([own.file, own.file_no_action], [vp.initWorkflow("9.8.7", { requireVerified: true }), vp.initWorkflow("9.8.7", { runsOn: "self-hosted", requireVerified: true })], "a newer file keeps the settings of the one there");
  const preview = mk(setupGh(vp.initWorkflow("11.249.0", { previewPolicy: true })));
  const updated = (await call(preview, "/v1/verify-pr/setup?repo=acme/api")).json.file;
  preview.close();
  eq(updated.includes("with: { preview-policy: true }"), true, "updated file keeps preview without enforcement");
  eq(vp.keptSettings("# preview-policy: true").previewPolicy, undefined, "comment cannot enable preview");
  const t7 = mk(setupGh(vp.initWorkflow("11.249.0", { attest: true }))), signed = (await call(t7, "/v1/verify-pr/setup?repo=acme/api")).json;
  t7.close();
  eq([signed.installed.attest, signed.file], [true, vp.initWorkflow("9.8.7", { attest: true })], "a newer file keeps the signed statement of the one there");
  eq((await call(t3, "/v1/verify-pr/setup?repo=acme/api")).json.installed, null, "404");
  eq((await call(t4, "/v1/verify-pr/setup?repo=acme/api")).json.installed, { version: null, no_action: true, runs_on: null, require_verified: false, attest: false }, "a file that pins nothing");
  const e = await call(t5, "/v1/verify-pr/setup?repo=acme/api");
  eq([e.status, typeof e.json.error], [502, "string"], "a failed read of the file is 502, not null");
  eq((await call(t6, "/v1/verify-pr/setup?repo=acme/api")).status, 502, "no default branch");
  for (const t of [t1, t2, t3, t4, t5, t6]) t.close();
});

await leg("S3 fit is null without a checkout and is fitLines of the checkout this machine has for the repository", async () => {
  const t = mk(setupGh(null));
  eq((await call(t, "/v1/verify-pr/setup?repo=acme/api")).json.fit, null, "no checkout");
  const dir = join(T, "co-api"); rmSync(dir, { recursive: true, force: true }); mkdirSync(join(dir, "tests"), { recursive: true });
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: T } });
  git("init", "-q"); git("remote", "add", "origin", "https://github.com/acme/api.git");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { vitest: "1" } })); writeFileSync(join(dir, "tests/a.test.ts"), "import {test} from 'vitest'; test('a', () => {});\n");
  git("add", "."); 
  t.close();
  const t2 = mk(setupGh(null)); // a fresh app: the first read above is kept for a minute
  t2.db.insert(schema.localRepos).values({ sourceId: "src-api", realpath: dir, name: "api", discoveredAt: "2026-12-18T00:00:00Z" }).run();
  const r = await call(t2, "/v1/verify-pr/setup?repo=acme/api");
  ok(Array.isArray(r.json.fit) && r.json.fit[0].includes("Runner execution and base dependencies are unchecked"), `fit ${JSON.stringify(r.json.fit)}`);
  eq(r.json.fit, vp.fitLines(dir, ["package.json", "tests/a.test.ts"]), "the same lines the command prints");
  ok(r.json.fit.some((l: string) => l.includes("1 file")), "the one test file is counted");
  ok(!JSON.stringify(r.json).includes(T), "no folder path leaves the server");
  t2.close();
});

await leg("S4 the checkout is found by its origin: any folder name, any letter case, github.com only", async () => {
  const mkco = (folder: string, url: string) => {
    const dir = join(T, folder); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: T } });
    git("init", "-q"); git("remote", "add", "origin", url); writeFileSync(join(dir, "package.json"), "{}"); git("add", ".");
    return dir;
  };
  const add = (t: ReturnType<typeof mk>, id: string, dir: string, name: string) => t.db.insert(schema.localRepos).values({ sourceId: id, realpath: dir, name, discoveredAt: "2026-12-18T00:00:00Z" }).run();
  const t = mk((argv) => setupGh(null)(argv.map((a) => a.toLowerCase()))); // GitHub names are not case sensitive
  add(t, "s1", mkco("lokimode-x", "git@github.com:acme/api.git"), "lokimode-x");
  ok(Array.isArray((await call(t, "/v1/verify-pr/setup?repo=Acme/API")).json.fit), "renamed folder, other letter case");
  const t2 = mk(setupGh(null));
  add(t2, "s2", mkco("tool-gl", "https://gitlab.example.com/acme/api.git"), "tool-gl");
  eq((await call(t2, "/v1/verify-pr/setup?repo=acme/api")).json.fit, null, "another host is not this repository");
  t.close(); t2.close();
});

await leg("S5 a default branch with a plus sign works; an empty answer has its own sentence", async () => {
  const plus: Gh = async (argv) => argv[3] === "repos/acme/api" ? { code: 0, stdout: "release+next\n", stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 404" };
  const r = await call(mk(plus), "/v1/verify-pr/setup?repo=acme/api");
  eq([r.status, r.json.default_branch], [200, "release+next"], r.text.slice(0, 200));
  ok(r.json.link.includes("release%2Bnext"), "the branch is encoded in the link");
  const none: Gh = async () => ({ code: 0, stdout: "\n", stderr: "" });
  const e = await call(mk(none), "/v1/verify-pr/setup?repo=acme/api");
  ok(e.status === 502 && /no default branch/.test(e.json.error) && !/gh printed/.test(e.json.error), e.text);
});

// ---- One word for a run (integrity.ts readResult, work_index.ts lowerNow) ----
const { readResult } = await import(join(CP, "server/integrity.ts"));
const wi = await import(join(CP, "server/work_index.ts"));
const HASH = "a".repeat(64);
/** A receipt sealed VERIFIED that reads lower today: a reviewer finding is still open. */
/** The record a VERIFIED receipt carries (loki-ts/src/util/label_gate.ts): without one it reads lower, whatever else it says. */
const proof = { candidates: [{ id: "tests/old.test.ts", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: null }] };
const openFinding = { proof, verdict: "VERIFIED", receipt_sha256: HASH, review: { provider: "claude", findings: ["DEFECT src/a.ts:1 the total is wrong."] } };
const addRun = (t: ReturnType<typeof mk>, id: string, over: Record<string, unknown> = {}) => {
  t.db.insert(schema.runs).values({ sourceId: "s", runId: id, verdict: "VERIFIED", endedAt: "2026-12-22T10:00:00Z", partialUsd: 0, measuredSessions: 0, totalSessions: 0, inputTokens: 0, outputTokens: 0, lastSeq: 1, tampered: 0, attested: 1, ...over }).run();
  t.db.insert(schema.events).values({ sourceId: "s", runId: id, seq: 1, ts: "2026-12-22T10:00:00Z", type: "receipt.sealed", stage: "seal", data: { verdict: "VERIFIED", receipt_sha256: HASH }, lineSha256: "x", receivedAt: "2026-12-22T10:00:00Z" }).run();
};
const rowOf = (t: ReturnType<typeof mk>, id: string) => t.db.$client.query("select * from runs where run_id = ?").get(id) as Record<string, unknown>;
const since = (t: ReturnType<typeof mk>) => (t.db.$client.query("select v from work_meta where k = ?").get(wi.LOWERED_SINCE) as { v: string } | null)?.v ?? null;

// Planted defect: drop the `r.attested === 0` half of the unattested test in readResult.
await leg("W1 the word is the one the old table gave", () => {
  const word = (r: Record<string, unknown>) => readResult({ verdict: "VERIFIED", tampered: 0, attested: 1, sig_checked: 1, ...r }).word;
  eq([word({ tampered: 1 }), word({ attested: 0 }), word({ verdict: "FAILED", attested: 0 }), word({ sig_checked: 0 }), word({}), word({ verdict: null }), word({ verdict: "NOT_PROVEN", reread: "x" })],
    ["TAMPERED", "UNVERIFIED", "FAILED (unattested)", "VERIFIED (signature not checked)", "VERIFIED", null, "NOT_PROVEN"], "words");
  eq(word({ verdict: "ALREADY_SATISFIED", sig_checked: undefined }), "ALREADY_SATISFIED", "sig_checked not given reads as checked");
  // Planted defect: drop the two null tests in readResult; a stored row nobody evaluated then reads VERIFIED.
  eq([word({ attested: null }), word({ sig_checked: null })], ["UNVERIFIED", "VERIFIED (signature not checked)"], "a row nobody evaluated");
});
// Planted defect: give DEFECT_TODO to every match in loweredOf.
await leg("W2 lowered gives its three texts for each stored shape", () => {
  const of = (reread: string | null, tampered = 0) => readResult({ verdict: "NOT_PROVEN", tampered, reread }).lowered;
  const again = "Run loki start on this task again", head = "This run was sealed VERIFIED", tail = " and reads NOT PROVEN under today's rule.";
  eq(of("sealed VERIFIED by Loki 13.1.0; reads NOT PROVEN under today's rule"), { sentence: `${head} by Loki 13.1.0${tail}`, why: "a reviewer finding is still open", todo: "Fix it in the pull request before you merge, or run loki start on this task again" }, "open finding");
  eq(of("sealed VERIFIED; reads NOT PROVEN under today's rule: no check failed before"), { sentence: head + tail, why: "no check failed before", todo: again }, "with a reason");
  eq(of("sealed VERIFIED; its receipt is there and could not be read"), { sentence: head + tail, why: "its receipt is there and could not be read", todo: again }, "unreadable");
  eq([of(""), of(null), of("sealed VERIFIED; its receipt says FAILED", 1)], [null, null, null], "nothing to say");
});
// Planted defect: drop the underReceipt write in lowerNow.
await leg("W3 lowerNow lowers once, and W5 the day is written once", () => {
  const t = mk(setupGh(null));
  addRun(t, "r1"); addRun(t, "r2");
  eq([wi.lowerNow(t.db, "s", "r1", openFinding), rowOf(t, "r1").verdict, wi.lowerNow(t.db, "s", "r1", openFinding)], [true, "NOT_PROVEN", false], "lowered once");
  t.db.$client.query("update work_meta set v = 'before 2000-01-01' where k = ?").run(wi.LOWERED_SINCE);
  ok(wi.lowerNow(t.db, "s", "r2", openFinding), "second run lowered");
  eq(since(t), "before 2000-01-01", "not overwritten");
  t.close();
});
// Planted defect: drop the sealed-hash test in lowerNow.
await leg("W4 a wrong hash, an unattested row and a receipt that stands change nothing", () => {
  const t = mk(setupGh(null));
  addRun(t, "r1"); addRun(t, "r2", { attested: 0 });
  const before = JSON.stringify([rowOf(t, "r1"), rowOf(t, "r2")]);
  eq([wi.lowerNow(t.db, "s", "r1", { ...openFinding, receipt_sha256: "b".repeat(64) }), wi.lowerNow(t.db, "s", "r2", openFinding), wi.lowerNow(t.db, "s", "r1", { proof, verdict: "VERIFIED", receipt_sha256: HASH })], [false, false, false], "refused");
  eq([JSON.stringify([rowOf(t, "r1"), rowOf(t, "r2")]), since(t)], [before, null], "untouched");
  eq(wi.lowerNow(t.db, "s", "r1", { verdict: "VERIFIED", receipt_sha256: HASH }), true, "a receipt with no record of a shown check reads lower");
  t.close();
});
// Planted defect: accept the hash of any receipt.sealed event in lowerNow.
await leg("W4b the receipt of an earlier attempt does not lower a run that was sealed again", () => {
  const t = mk(setupGh(null)), last = "c".repeat(64);
  addRun(t, "r1");
  t.db.insert(schema.events).values({ sourceId: "s", runId: "r1", seq: 5, ts: "2026-12-22T11:00:00Z", type: "receipt.sealed", stage: "seal", data: { verdict: "VERIFIED", receipt_sha256: last }, lineSha256: "y", receivedAt: "2026-12-22T11:00:00Z" }).run();
  eq([wi.lowerNow(t.db, "s", "r1", openFinding), rowOf(t, "r1").verdict], [false, "VERIFIED"], "the earlier receipt");
  eq([wi.lowerNow(t.db, "s", "r1", { ...openFinding, receipt_sha256: last }), rowOf(t, "r1").verdict], [true, "NOT_PROVEN"], "the last receipt");
  t.close();
});
// Planted defect: leave lowerNow out of settle in routes/verify.ts.
await leg("W6 the first check lowers and says so, the second gives the same words", async () => {
  const t = mk(setupGh(null));
  const repo = join(T, "co-word"), dir = join(repo, ".loki/runs/r1"); mkdirSync(dir, { recursive: true });
  // unsigned and hashed as seal hashes it, so the check reads it as whole (UNSIGNED)
  const { computeReceiptHash } = await import(join(ROOT, "loki-ts/src/engine10/verify_cmd.ts"));
  const log = `${JSON.stringify({ v: 1, seq: 0, run: "r1", ts: "2026-12-22T10:00:00Z", type: "run.started", stage: "intake", data: {} })}\n`;
  writeFileSync(join(dir, "events.jsonl"), log); // a receipt without its log's hash reads as edited
  const body: Record<string, unknown> = { ...openFinding, schema: "loki.v10.receipt/1", run_id: "r1", verification: { jwt: null }, time: { stages: { seal: 1 } }, events_sha256: createHash("sha256").update(log).digest("hex") };
  delete body.receipt_sha256;
  const sha = computeReceiptHash(body);
  writeFileSync(join(dir, "receipt.json"), JSON.stringify({ ...body, receipt_sha256: sha }));
  t.db.insert(schema.localRepos).values({ sourceId: "s", realpath: repo, name: "word", discoveredAt: "2026-12-22T00:00:00Z" }).run();
  addRun(t, "r1");
  t.db.$client.query("update events set data = json_set(data, '$.receipt_sha256', ?) where run_id = 'r1'").run(sha);
  const post = async () => (await (await t.app.fetch(new Request("http://127.0.0.1/v1/runs/s/r1/verify", { method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: "{}" }), { requestIP: () => ({ address: "127.0.0.1" }) })).json()) as any;
  const a = await post(), b = await post();
  eq([a.lowered_now, a.effective_verdict, b.lowered_now, b.lowered], [true, "NOT_PROVEN", undefined, a.lowered], JSON.stringify(a).slice(0, 300));
  t.close();
});

// GET and POST /v1/verify-pr/planted: plantedCli.run is replaced, so no loki runs; the clone is a bare git init with a github.com origin.
await leg("Q1 planted routes: guard, clone, argv, pass-through of the status JSON, 502 on anything else", async () => {
  const co = join(T, "co-planted"); mkdirSync(co, { recursive: true });
  execFileSync("git", ["init", "-q", co]);
  execFileSync("git", ["-C", co, "remote", "add", "origin", "https://github.com/acme/planted.git"]);
  const real = repos.plantedCli.run;
  const calls: [string[], string][] = [];
  let next: { exit: number | null; out: string } = { exit: 0, out: "" };
  repos.plantedCli.run = async (argv: string[], cwd: string) => { calls.push([argv, cwd]); return next; };
  try {
    const dir = join(T, "app-planted"); mkdirSync(join(dir, "repo"), { recursive: true });
    const t = createApp({ dbPath: join(dir, "control.db"), repoDir: join(dir, "repo"), answerDir: join(dir, "answers"), loopbackOnly: true, ghImpl: setupGh(null), token: "owner" });
    t.db.insert(schema.localRepos).values({ sourceId: "s", realpath: co, name: "planted", discoveredAt: "2026-12-22T00:00:00Z" }).run();
    const send = async (path: string, body?: unknown, h: Record<string, string> = {}) => {
      const r = await t.app.fetch(new Request(`http://127.0.0.1/v1/verify-pr/planted${path}`, { method: body === undefined ? "GET" : "POST", headers: { host: "127.0.0.1", "content-type": "application/json", authorization: "Bearer owner", ...h }, body: body === undefined ? undefined : JSON.stringify(body) }), { requestIP: () => ({ address: "127.0.0.1" }) });
      const text = await r.text(); let json: any = {}; try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: r.status, text, json };
    };
    const rows = () => (t.db.$client.query("select count(*) n from actions where kind = 'verify.planted'").get() as { n: number }).n;

    eq((await send("?repo=acme/none")).json.state, "no_checkout", "GET without a clone");
    eq((await send("", { repo: "acme/none" })).json.state, "no_checkout", "POST without a clone");
    eq((await send("?repo=acme/planted", undefined, { "sec-fetch-site": "cross-site" })).status, 403, "cross-site GET");
    eq((await send("", { repo: "acme/planted" }, { "sec-fetch-site": "cross-site" })).status, 403, "cross-site POST");
    eq((await send("/stop", { repo: "acme/planted" }, { "sec-fetch-site": "cross-site" })).status, 403, "cross-site stop");
    for (const bad of [0, 201, 1.5, "5", null]) eq((await send("", { repo: "acme/planted", n: bad })).status, 400, `n=${JSON.stringify(bad)}`);
    eq((await send("", { repo: "--json" })).status, 400, "a repo that is no owner/name");
    // the routes alone, with no sign-in in front of them: no actor, so the handler's own owner check is what answers
    const bare = new Hono();
    repos.mountVerifyPr(bare, t.db, () => true);
    for (const path of ["", "/stop"]) eq((await bare.request(`http://127.0.0.1/v1/verify-pr/planted${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: "acme/planted" }) })).status, 403, `a non-owner POST${path}`);
    eq(calls.length, 0, "a refused request ran loki");

    const status = { repo: "acme/planted", state: "running", sentence: "S", prs: null, prs_done: 0, not_made: null, rows: [], per_version_s: null };
    next = { exit: 0, out: `${JSON.stringify(status)}\n` };
    eq((await send("?repo=acme/planted")).json, status, "status passes through with its nulls");
    eq(calls.at(-1), [["verify-pr", "--history", "planted", "status", "acme/planted", "--json"], co], "status argv");
    for (const [why, answer] of [["garbage", { exit: 0, out: "not json" }], ["cut", { exit: 0, out: '{"repo":"acme/planted"' }], ["other JSON", { exit: 0, out: "{}" }], ["failed", { exit: 1, out: JSON.stringify(status) }], ["no status", { exit: null, out: "gone" }]] as const) {
      next = answer; eq((await send("?repo=acme/planted")).status, 502, why);
    }
    next = { exit: 2, out: "Usage: loki verify-pr --history [N] [owner/repo]\n" };
    for (const r of [await send("?repo=acme/planted"), await send("", { repo: "acme/planted" })]) { eq(r.status, 502, "an old loki"); ok(/Update Loki/.test(r.json.error), r.text); }

    const before = rows();
    next = { exit: 0, out: "started\n" };
    eq((await send("", { repo: "acme/planted", n: 200 })).json, { ok: true, said: "started\n" }, "start");
    eq(calls.at(-1)![0], ["verify-pr", "--history", "planted", "200", "acme/planted"], "start argv");
    next = { exit: 1, out: "already running\n" };
    eq((await send("", { repo: "acme/planted" })).json, { ok: false, said: "already running\n" }, "a second job: the command's words");
    eq(calls.at(-1)![0], ["verify-pr", "--history", "planted", "acme/planted"], "start argv without n");
    next = { exit: 0, out: "stopping\n" };
    eq((await send("/stop", { repo: "acme/planted", n: 9 })).json, { ok: true, said: "stopping\n" }, "stop");
    eq(calls.at(-1)![0], ["verify-pr", "--history", "planted", "stop", "acme/planted"], "stop argv");
    eq(rows() - before, 3, "one audit row per POST");
    t.close();
  } finally { repos.plantedCli.run = real; }
});

for (const l of out) process.stdout.write(`${l}\n`);
