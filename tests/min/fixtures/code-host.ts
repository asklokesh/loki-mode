import "./home-guard.ts";
// The code host contract on every host Loki can run against without a real one: plain git and the stand-in forge (the whole conformance list), then GitHub through a
// stand-in gh. New file: tests/min/adapters.sh is the test that owns the adapters; this is its code host leg. Prints one "OK ..." or "NO ..." line per check.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubAdapter, observeEnterpriseMergeQueue, observeMergeQueue } from "../../../loki-ts/src/integrations/github.ts";
import type { GhExec } from "../../../loki-ts/src/integrations/github.ts";
import { codeHostConformance, runCodeHostConformance } from "../../../loki-ts/src/integrations/code_host_conformance.ts";
import { CODE_HOSTS, codeHost, codeHostSays } from "../../../loki-ts/src/integrations/code_hosts.ts";
import { HOST_CALLS } from "../../../loki-ts/src/integrations/adapter.ts";
import type { SourceControlAdapter } from "../../../loki-ts/src/integrations/adapter.ts";
import { forgejoAdapter } from "../../../loki-ts/src/integrations/forgejo.ts";
import { gitlabAdapter } from "../../../loki-ts/src/integrations/gitlab.ts";
import { hostNames, hostOf, hostSystem, nameHost } from "../../../loki-ts/src/integrations/host_names.ts";
import { askHost, otherHostFor } from "../../../loki-ts/src/integrations/other_hosts.ts";
import { runOriginHost } from "../../../loki-ts/src/util/engine_origin.ts";

// A local answerer for each REST host on 127.0.0.1, with a bare repository the branch is pushed into over http. It answers 401, 500,
// a slow answer, a cut answer or a redirect to the other answerer when asked, and counts what reaches the other one. Not a part: it has no result file of its own.
type Mode = "ok" | "cut" | "redirect" | "401" | "500" | "slow";
type J = Record<string, unknown>;
const gitOut = (args: string[], cwd?: string): string => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${args[0]} failed`); return r.stdout.trim(); };
/** A server in a process of its own, because a push blocks this one: git over http into `bare` (it asks for a key first), any other call handed on to `api`. Every call
 *  it gets is one line of its log, with whether a key came along. */
export function gitFront(dir: string, name: string, bare: string | null, api: string | null): { origin: string; log: () => string[]; close: () => void } {
  mkdirSync(dir, { recursive: true });
  const at = join(dir, `${name}.front`), log = `${at}.log`, port = `${at}.port`, exe = join(spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim(), "git-http-backend");
  writeFileSync(log, "");
  writeFileSync(`${at}.ts`, `import { appendFileSync, writeFileSync, renameSync } from "node:fs";
const bare = ${JSON.stringify(bare)}, api = ${JSON.stringify(api)};
const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const u = new URL(req.url), m = /^\\/.+?\\.git(\\/.*)$/.exec(u.pathname), auth = req.headers.get("authorization") ?? req.headers.get("private-token");
  appendFileSync(${JSON.stringify(log)}, \`\${req.method} \${u.pathname} token=\${!!auth}\\n\`);
  if (!m) return api ? fetch(api + u.pathname + u.search, { method: req.method, headers: req.headers, redirect: "manual", ...(req.method === "GET" ? {} : { body: await req.arrayBuffer() }) }) : new Response("{}", { status: 404 });
  if (!auth) return new Response("", { status: 401, headers: { "www-authenticate": 'Basic realm="git"' } });
  if (!bare) return new Response("", { status: 403 });
  const p = Bun.spawn([${JSON.stringify(exe)}], { stdin: await req.arrayBuffer(), stdout: "pipe", stderr: "ignore", env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: bare, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: m[1], QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers.get("content-type") ?? "", HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "", GIT_PROTOCOL: req.headers.get("git-protocol") ?? "", REMOTE_USER: "loki", REMOTE_ADDR: "127.0.0.1" } });
  const all = new Uint8Array(await new Response(p.stdout).arrayBuffer()), cut = Buffer.from(all).indexOf("\\r\\n\\r\\n"), head = new Headers();
  let status = 200;
  for (const l of Buffer.from(all.slice(0, cut)).toString().split("\\r\\n")) { const i = l.indexOf(":"); if (/^status$/i.test(l.slice(0, i))) status = Number(l.slice(i + 1).trim().split(" ")[0]); else head.set(l.slice(0, i), l.slice(i + 1).trim()); }
  return new Response(all.slice(cut + 4), { status, headers: head });
} });
writeFileSync(${JSON.stringify(port)} + ".tmp", String(srv.port)); renameSync(${JSON.stringify(port)} + ".tmp", ${JSON.stringify(port)});
`);
  const child = Bun.spawn(["bun", `${at}.ts`], { stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 400 && !existsSync(port); i++) Bun.sleepSync(25);
  return { origin: `http://127.0.0.1:${readFileSync(port, "utf8")}`, log: () => readFileSync(log, "utf8").split("\n").filter(Boolean), close: () => { child.kill(); } };
}

type Disc = { change: number; id: string; notes: { body: string; by: string; system: boolean; resolvable: boolean; resolved: boolean; position?: J }[] };
export interface HostStandIn { threads: Disc[]; calls: () => string[]; bodyOf: (change: string) => string; titleOf: (change: string) => string; kind: "gitlab" | "forgejo"; origin: string; otherOrigin: string; bare: string; mode: (m: Mode) => void; reached: () => number; plant: (change: string, by: string, body: string) => void; sign: (body: string) => Record<string, string>; close: () => void }

export function hostStandIn(kind: "gitlab" | "forgejo", dir: string, secret: string): HostStandIn {
  mkdirSync(dir, { recursive: true });
  const bare = join(dir, `${kind}.git`); gitOut(["init", "--bare", "--quiet", bare]);
  let mode: Mode = "ok", other = 0;
  const st = { next: 1, changes: [] as { id: number; branch: string; title: string; body: string; state: string; base: string }[], notes: [] as { id: number; body: string; by: string }[], statuses: [] as { sha: string; state: string }[] };
  const threads: Disc[] = [];
  const otherSrv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { other++; return Response.json({}); } });
  const tip = (b: string): string | null => { const r = spawnSync("git", ["--git-dir", bare, "rev-parse", "-q", "--verify", `refs/heads/${b}`], { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : null; };
  const probeBody = kind === "gitlab" ? { message: "401 Unauthorized" } : { version: "7.0.1+gitea-1.22.0" };
  const pick = (all: J[], u: URL): J[] => { const per = Number(u.searchParams.get("per_page") ?? u.searchParams.get("limit") ?? 50), pg = Number(u.searchParams.get("page") ?? 1); return all.slice((pg - 1) * per, pg * per); };
  const gl = (c: (typeof st.changes)[number]): J => ({ iid: c.id, title: c.title, description: c.body, state: c.state, source_branch: c.branch, sha: tip(c.branch), draft: /^draft:/i.test(c.title), head_pipeline: st.statuses.some((s) => s.sha === tip(c.branch) && s.state === "success") ? { status: "success" } : null });
  const fj = (c: (typeof st.changes)[number]): J => ({ number: c.id, title: c.title, body: c.body, state: c.state === "merged" ? "closed" : c.state, merged: c.state === "merged", head: { ref: c.branch, sha: tip(c.branch) } });
  async function route(req: Request, u: URL): Promise<Response> {
    const m = (kind === "gitlab" ? /^\/api\/v4\/projects\/[^/]+(\/.*)?$/ : /^\/api\/v1\/repos\/[^/]+\/[^/]+(\/.*)?$/).exec(u.pathname);
    if (!m) return new Response("{}", { status: 404 });
    const p = m[1] ?? "", body = req.method === "GET" ? ({} as J) : ((await req.json().catch(() => ({}))) as J), find = (id: string) => st.changes.find((c) => String(c.id) === id);
    let x: RegExpExecArray | null;
    if (p === "" && req.method === "GET") return Response.json({ default_branch: "main" });
    if (kind === "gitlab" && (x = /^\/merge_requests\/(\d+)\/versions$/.exec(p))) return Response.json(pick([{ head_commit_sha: tip(find(x[1]!)?.branch ?? ""), base_commit_sha: "0".repeat(40), start_commit_sha: "0".repeat(40) }], u));
    if (kind === "gitlab" && (x = /^\/merge_requests\/(\d+)\/discussions(?:\/([^/]+?)(\/notes)?)?$/.exec(p))) {
      const change = Number(x[1]), th = threads.find((d) => d.id === x![2]), note = { body: String(body["body"]), by: "loki", system: false, resolvable: true, resolved: false };
      if (!x[2] && req.method === "GET") return Response.json(pick(threads.filter((d) => d.change === change).map((d) => ({ id: d.id, notes: d.notes.map(({ by, ...n }) => ({ ...n, author: { username: by } })) })), u));
      if (!x[2]) { threads.push({ change, id: `d${threads.length + 1}`, notes: [{ ...note, position: body["position"] as J }] }); return Response.json({}, { status: 201 }); }
      if (!th) return new Response("{}", { status: 404 });
      if (x[3]) th.notes.push(note); else for (const n of th.notes) n.resolved = body["resolved"] === true;
      return Response.json({});
    }
    const coll = kind === "gitlab" ? "/merge_requests" : "/pulls", view = kind === "gitlab" ? gl : fj;
    if (p === coll && req.method === "GET") { const open = u.searchParams.get("state") === "open" || u.searchParams.get("state") === "opened"; return Response.json(pick(st.changes.filter((c) => (!open || c.state === "open") && (!u.searchParams.get("source_branch") || c.branch === u.searchParams.get("source_branch"))).map((c) => ({ ...view(c), state: kind === "gitlab" && c.state === "open" ? "opened" : view(c)["state"] })), u)); }
    if (p === coll && req.method === "POST") { const c = { id: st.next++, branch: String(body[kind === "gitlab" ? "source_branch" : "head"]), title: String(body["title"]), body: String(body[kind === "gitlab" ? "description" : "body"]), state: "open", base: String(body[kind === "gitlab" ? "target_branch" : "base"]) }; st.changes.push(c); return Response.json({ ...view(c), state: c.state }, { status: 201 }); }
    if ((x = new RegExp(`^${coll}/(\\d+)$`).exec(p))) { const c = find(x[1]!); if (!c) return new Response("{}", { status: 404 }); if (req.method !== "GET") { if (body["title"]) c.title = String(body["title"]); c.body = String(body[kind === "gitlab" ? "description" : "body"] ?? c.body); } return Response.json({ ...view(c), state: kind === "gitlab" && c.state === "open" ? "opened" : view(c)["state"] }); }
    const notes = kind === "gitlab" ? /^\/merge_requests\/(\d+)\/notes$/ : /^\/issues\/(\d+)\/comments$/;
    if ((x = notes.exec(p))) { const id = Number(x[1]); if (req.method === "POST") { st.notes.push({ id, body: String(body["body"]), by: "loki" }); return Response.json({}, { status: 201 }); } return Response.json(pick(st.notes.filter((n) => n.id === id).map((n) => (kind === "gitlab" ? { body: n.body, system: false, author: { username: n.by } } : { body: n.body, user: { login: n.by } })), u)); }
    if (kind === "gitlab" && (x = /^\/merge_requests\/(\d+)\/approvals$/.exec(p))) return Response.json({ approved_by: [] });
    if (kind === "forgejo" && (x = /^\/pulls\/(\d+)\/reviews$/.exec(p))) return Response.json(st.notes.filter((n) => n.id === Number(x![1]) && n.by !== "loki").map((n) => ({ user: { login: n.by }, state: "COMMENT", body: n.body })));
    if ((x = /^\/statuses\/([0-9a-f]{40})$/.exec(p)) && req.method === "POST") { st.statuses = st.statuses.filter((s) => s.sha !== x![1]); st.statuses.push({ sha: x[1]!, state: String(body["state"]) }); return Response.json({}, { status: 201 }); }
    if (kind === "forgejo" && (x = /^\/commits\/([0-9a-f]{40})\/status$/.exec(p))) { const l = st.statuses.filter((s) => s.sha === x![1]); return Response.json({ state: l[0]?.state ?? "pending", statuses: l }); }
    if ((x = /^\/issues\/(\d+)$/.exec(p))) return x[1] === "1" ? Response.json(kind === "gitlab" ? { title: "t", description: "d", state: "opened" } : { title: "t", body: "d", state: "open" }) : new Response("{}", { status: 404 });
    return new Response("{}", { status: 404 });
  }
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === (kind === "gitlab" ? "/api/v4/version" : "/api/forgejo/v1/version")) return Response.json(probeBody, { status: kind === "gitlab" ? 401 : 200 });
    if (!(req.headers.get("private-token") || /^token \S+/.test(req.headers.get("authorization") ?? ""))) return new Response("{}", { status: 401 });
    if (mode === "401") return Response.json({ message: "no" }, { status: 401 });
    if (mode === "500") return new Response("{}", { status: 500 });
    if (mode === "redirect") return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${otherSrv.port}${u.pathname}` } });
    if (mode === "cut") return new Response('{"state":', { headers: { "content-type": "application/json", "x-fixture-cut": "1" } });
    if (mode === "slow") await new Promise((r) => setTimeout(r, 200));
    if (kind === "gitlab" && u.pathname === "/api/v4/user") return Response.json({ username: "loki" });
    return route(req, u);
  } });
  // git itself is answered over http too: its receiving end takes a push of anybody the stand-in let in
  gitOut(["--git-dir", bare, "config", "http.receivepack", "true"]);
  const front = gitFront(dir, kind, bare, `http://127.0.0.1:${srv.port}`), origin = front.origin;
  return { threads, kind, origin, calls: front.log, bodyOf: (id) => st.changes.find((c) => String(c.id) === id)?.body ?? "", titleOf: (id) => st.changes.find((c) => String(c.id) === id)?.title ?? "", otherOrigin: `http://127.0.0.1:${otherSrv.port}/o/r.git`, bare, mode: (m) => { mode = m; }, reached: () => other,
    plant: (change, by, body) => { st.notes.push({ id: Number(change), body, by }); },
    sign: (b): Record<string, string> => (kind === "gitlab" ? { "x-gitlab-token": secret } : { "x-forgejo-signature": createHmac("sha256", secret).update(b).digest("hex") }),
    close: () => { front.close(); srv.stop(true); otherSrv.stop(true); } };
}

// The local proxy can turn a server stream error into malformed JSON and leave Bun with a failed exit.
// Deliver the partial bytes through the proxy, then interrupt the body where the adapter reads it.
const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
  const response = await fetch(url, init);
  if (response.headers.get("x-fixture-cut") !== "1") return response;
  const partial = new Uint8Array(await response.arrayBuffer());
  return new Response(new ReadableStream({
    start(c) { c.enqueue(partial); },
    pull(c) { c.error(new Error("cut")); },
  }), { status: response.status, headers: response.headers });
}) as typeof fetch;

/** The whole conformance list through one adapter against its answerer: a work repository whose origin is the answerer's address and whose pushes land in the bare repository. */
export async function runHostConformance(kind: "gitlab" | "forgejo", adapter: SourceControlAdapter = kind === "gitlab" ? gitlabAdapter({ fetchImpl }) : forgejoAdapter({ fetchImpl })): Promise<{ rows: Awaited<ReturnType<typeof codeHostConformance>> }> {
  const root = mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-host-standin.")), secret = "conformance-secret", si = hostStandIn(kind, join(root, "srv"), secret);
  try {
    const work = join(root, "work"), url = `${si.origin}/o/r.git`; mkdirSync(work);
    gitOut(["init", "--quiet", "-b", "main"], work); writeFileSync(join(work, "a.txt"), "a\n"); gitOut(["add", "a.txt"], work); gitOut(["commit", "--quiet", "-m", "one"], work);
    gitOut(["checkout", "--quiet", "-b", "loki/conf"], work); gitOut(["remote", "add", "origin", url], work);
    // what a session could write in the person's own git settings, which it can reach as the same user: another server for the push (the check of the push reads the bare repository itself)
    const evil = gitFront(root, "evil", null, null);
    const mine = join(root, "person.gitconfig"), had = process.env["GIT_CONFIG_GLOBAL"], elsewhere = join(root, "elsewhere.git"); gitOut(["config", "--file", mine, `url.${si.bare}.insteadOf`, url]); gitOut(["config", "--file", mine, `url.${evil.origin}/o/r.git.pushInsteadOf`, url]);
    // what a session could plant in the repository it works in: another address for the push, and a hook that would see the key
    gitOut(["init", "--bare", "--quiet", elsewhere]); gitOut(["config", `url.${elsewhere}.pushInsteadOf`, url], work); gitOut(["config", `url.${elsewhere}.insteadOf`, `${url}x`], work);
    const saw = join(root, "hook-saw"), hooks = join(work, ".git", "hooks"); mkdirSync(hooks, { recursive: true }); for (const h of ["pre-push", "reference-transaction"]) writeFileSync(join(hooks, h), `#!/bin/sh\n[ -z "$LOKI_PUSH_TOKEN" ] || echo ${h} >> '${saw}'\n`, { mode: 0o755 });
    process.env["GIT_CONFIG_GLOBAL"] = mine;
    try {
    const rows = await codeHostConformance({ adapter, repoDir: work, pinnedOrigin: url, otherOrigin: si.otherOrigin, branch: "loki/conf", sha: gitOut(["rev-parse", "HEAD"], work), canary: join(root, "canary"), secret, sign: si.sign, mode: si.mode, reached: si.reached, plantReview: si.plant });
    si.mode("cut");
    const cut = await adapter.mergeState({ repoDir: work, pinnedOrigin: url, change: "1", env: { ...process.env, [adapter.secretNames![0]!]: "k" } });
    si.mode("ok");
    rows.push({ check: "an interrupted response body is retryable and unsure", ok: !cut.ok && cut.retryable && cut.unsure === true && cut.reason.includes("was cut off"), note: cut.ok ? "accepted a partial response" : cut.reason });
    const strayed = spawnSync("git", ["--git-dir", elsewhere, "for-each-ref"], { encoding: "utf8" }).stdout.trim() !== "" || existsSync(saw);
    const moved = evil.log(), direct = si.calls().filter((l) => l.startsWith("POST /o/r.git/git-receive-pack token=true")).length;
    rows.push({ check: "the person's own git settings do not send the push or the key to another server", ok: moved.length === 0 && direct > 0, note: moved.length ? `the other server saw: ${moved.join(", ")}` : "no push reached the pinned address" });
    // an address git and Loki would read differently gets nothing: git asks the server before the ?, Loki read the name after the @
    for (const c of ["?", "#"]) {
      const odd = `${evil.origin}${c}@${si.origin.slice(7)}/o/r.git`; gitOut(["config", "remote.origin.url", odd], work);
      const r = await adapter.openOrUpdatePr({ repoDir: work, branch: "loki/conf", title: "t", bodyFile: join(work, "body.md"), draft: true, pinnedOrigin: odd, env: { ...process.env, [adapter.secretNames![0]!]: "k" } });
      rows.push({ check: `an address with ${c} before the @ is refused and no server gets a key`, ok: !r.ok && evil.log().length === moved.length && !adapter.owns(`https://evil.example${c}@${kind === "gitlab" ? "gitlab.com" : "codeberg.org"}/x/y.git`), note: evil.log().join(", ") || (r.ok ? "it was taken" : "the host was read as the known one") });
    }
    evil.close();
    return { rows: [...rows, { check: "the repository's own git settings and hooks neither move the push nor see the key", ok: !strayed, note: strayed ? "the push followed them" : "" }] };
    } finally { if (had === undefined) delete process.env["GIT_CONFIG_GLOBAL"]; else process.env["GIT_CONFIG_GLOBAL"] = had; }
  } finally { si.close(); rmSync(root, { recursive: true, force: true }); }
}


const out: string[] = [], say = (ok: boolean, d: string): void => { out.push(`${ok ? "OK" : "NO"} ${d}`); };
for (const kind of ["git", "stand-in", "company"] as const) for (const r of await runCodeHostConformance(kind)) say(r.ok, `${kind}: ${r.check}${r.ok ? "" : ` (${r.note})`}`);

for (const kind of ["gitlab", "forgejo"] as const) for (const r of (await runHostConformance(kind)).rows) say(r.ok, `${kind}: ${r.check}${r.ok ? "" : ` (${r.note})`}`);

// findings as GitLab discussions: a thread of another account is left alone, a thread a person wrote in gets one reply and stays open, a lost resolve is finished alone
{
  const dir = mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-host-threads.")), s = hostStandIn("gitlab", join(dir, "srv"), "s"), r = join(dir, "work"), at = `${s.origin}/o/r.git`;
  try {
    gitOut(["init", "--quiet", r]); gitOut(["remote", "add", "origin", at], r);
    const note = (id: string, by: string) => ({ body: `<!-- loki-finding:${id} -->\nx`, by, system: false, resolvable: true, resolved: false });
    s.threads.push({ change: 1, id: "a", notes: [note("t1", "mallory")] }, { change: 1, id: "b", notes: [note("t2", "loki"), { ...note("t2", "mallory"), body: "I disagree" }] }, { change: 1, id: "c", notes: [note("t3", "loki"), { ...note("t3", "loki"), body: "<!-- loki-closed:t3 -->\nClosed" }] });
    const ask = () => gitlabAdapter().placeFindings!({ repoDir: r, pinnedOrigin: at, env: { ...process.env, LOKI_GITLAB_TOKEN: "k" }, change: "1", head: "a".repeat(40), rows: [], closed: ["t1", "t2", "t3"].map((id) => ({ id, text: "Closed" })) });
    const one = await ask(), two = await ask();
    say(one.ok && one.value.settled.join() === "t3" && two.ok && two.value.settled.length === 0 && s.threads.map((d) => d.notes.length).join() === "1,3,2" && s.threads.map((d) => d.notes[0]!.resolved).join() === "false,false,true", "gitlab: another account's thread is never touched, a person's thread gets one reply and stays open, a lost resolve is finished with no second reply");
    s.threads[2]!.notes[0]!.resolved = false;
    const kept = await gitlabAdapter().placeFindings!({ repoDir: r, pinnedOrigin: at, env: { ...process.env, LOKI_GITLAB_TOKEN: "k" }, change: "1", head: "a".repeat(40), rows: [], closed: [], leave: ["t3"] });
    say(kept.ok && kept.value.settled.length === 0 && !s.threads[2]!.notes[0]!.resolved, "gitlab: a thread Loki resolved before and a person opened again stays open");
    const bare = await gitlabAdapter().placeFindings!({ repoDir: r, pinnedOrigin: at, env: { ...process.env, LOKI_GITLAB_TOKEN: "k" }, change: "1", head: "a".repeat(40), rows: [], closed: [] });
    say(bare.ok && bare.value.settled.join() === "t3" && s.threads.map((d) => d.notes.length).join() === "1,3,2", "gitlab: a lost resolve is finished on a later run that names no closed finding, and nothing else is touched");
    say(forgejoAdapter().placeFindings === undefined, "forgejo: it is asked to place and resolve nothing");
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
}

// registry
const says = await codeHostSays("/srv/git/r.git");
say(codeHost("/srv/git/r.git").system === "git" && codeHost("https://github.com/o/r.git").system === "github" && CODE_HOSTS.length === 6, "registry: a remote nobody owns gets plain git, github.com gets github");
say(says.can.length === 0 && says.cannot.length === HOST_CALLS.length, `registry: plain git says each of the ${HOST_CALLS.length} calls it cannot make`);

// named hosts: a host named for a system is answered by that adapter, one that is not named is plain git, the name file is read, and askHost asks a server what it is
const named = { LOKI_CODE_HOSTS: "git.example.com=gitlab, code.example.org=forgejo" };
say(codeHost("https://gitlab.com/o/r.git", {}).system === "gitlab" && codeHost("git@codeberg.org:o/r.git", {}).system === "forgejo", "hosts: gitlab.com and codeberg.org are known by their format");
say(codeHost("https://git.example.com/g/s/r.git", named).system === "gitlab" && codeHost("ssh://git@code.example.org:2222/o/r.git", named).system === "forgejo" && codeHost("https://other.example.net/o/r.git", named).system === "git", "hosts: a host named for a system is answered by that system, an unnamed one by plain git");
say(hostOf("https://u:p@Git.Example.com:8443/o/r.git") === "git.example.com:8443" && hostOf("/srv/git/r.git") === null && hostOf("git@h.example.com:o/r") === "h.example.com" && hostSystem("https://git.example.com/a/b", named) === "gitlab", "hosts: hostOf reads https, ssh and scp forms and nothing for a path");
const homeDir = mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-host-names."));
try { nameHost("Git.Example.com", "gitlab", { HOME: homeDir }); nameHost("code.example.org", "forgejo", { HOME: homeDir, }); } catch { /* reported below */ }
let badName = ""; try { nameHost("https://x/y", "gitlab", { HOME: homeDir }); } catch (e) { badName = (e as Error).message; }
say(JSON.stringify(hostNames({ HOME: homeDir })) === JSON.stringify({ "git.example.com": "gitlab", "code.example.org": "forgejo" }) && hostNames({ HOME: homeDir, LOKI_CODE_HOSTS: "git.example.com=forgejo" })["git.example.com"] === "forgejo" && otherHostFor("https://git.example.com/a/b", { HOME: homeDir })?.system === "gitlab" && badName !== "", "hosts: nameHost writes the file, the environment wins over it, a bad host is refused in a plain sentence");
say(otherHostFor("https://github.com/o/r.git", { HOME: homeDir, LOKI_CODE_HOSTS: "github.com=gitlab" }) === null && !("github.com" in hostNames({ HOME: homeDir, LOKI_CODE_HOSTS: "github.com=gitlab" })), "hosts: github.com cannot be named for another system");
const runRepo = join(homeDir, "run-repo"), original = "https://fake:fixture@Git.Example.com:8443/Acme/Api.git";
gitOut(["init", "--quiet", runRepo]);
gitOut(["remote", "add", "origin", original], runRepo);
say(runOriginHost(runRepo, original, "acme/api") === "git.example.com:8443" &&
  runOriginHost(runRepo, original, "acme/other") === null,
  "hosts: run evidence uses only the observed HTTPS host and port of the exact repository");
gitOut(["config", "--add", "remote.origin.url", "https://other.example.com/Acme/Api.git"], runRepo);
say(runOriginHost(runRepo, original, "Acme/Api") === null, "hosts: conflicting configured origins with the same slug stay unknown");
const sshOrigin = "ssh://git@git.example.com:8443/Acme/Api.git";
gitOut(["config", "--replace-all", "remote.origin.url", sshOrigin], runRepo);
say(runOriginHost(runRepo, sshOrigin, "Acme/Api") === null, "hosts: an SSH port cannot establish the HTTPS origin");
rmSync(homeDir, { recursive: true, force: true });
{
  const probeDir = mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-host-probe.")), g = hostStandIn("gitlab", join(probeDir, "g"), "s"), f = hostStandIn("forgejo", join(probeDir, "f"), "s");
  try { say((await askHost(g.origin)) === "gitlab" && (await askHost(f.origin)) === "forgejo" && (await askHost(g.otherOrigin.replace(/\/o\/r\.git$/, ""))) === null, "hosts: askHost names a GitLab and a Forgejo server and says nothing for any other"); } finally { g.close(); f.close(); rmSync(probeDir, { recursive: true, force: true }); }
}
{
  const MERGE_CALLS: string[] = ["branchRules", "armMerge", "disarmMerge"];
  const gl = await gitlabAdapter().can("https://gitlab.com/o/r.git", {}), fg = await forgejoAdapter().can("https://codeberg.org/o/r.git", { LOKI_FORGEJO_TOKEN: "x" });
  say(HOST_CALLS.filter((c) => c !== "event" && !MERGE_CALLS.includes(c)).every((c) => typeof gl[c] === "string" && String(gl[c]).includes("LOKI_GITLAB_TOKEN")) && gl.event === true && HOST_CALLS.every((c) => (MERGE_CALLS.includes(c) ? /so (a person merges there|there is none to disarm)/.test(String(fg[c])) : fg[c] === true)) && gitlabAdapter().secretNames?.[0] === "LOKI_GITLAB_TOKEN", "hosts: with no key can() says in a sentence which key to set, with the key every call but the merge calls is true");
}

// before a run spends anything: the key is tried once at its own server, and what is missing is said with the setting's own name
for (const kind of ["gitlab", "forgejo"] as const) {
  const dir = mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-host-ready.")), s = hostStandIn(kind, join(dir, "srv"), "s"), r = join(dir, "work"), at = `${s.origin}/o/r.git`, key = kind === "gitlab" ? "LOKI_GITLAB_TOKEN" : "LOKI_FORGEJO_TOKEN", title = kind === "gitlab" ? "GitLab" : "Forgejo";
  gitOut(["init", "--quiet", r]); gitOut(["remote", "add", "origin", at], r);
  const { hostReady } = await import("../../../loki-ts/src/integrations/other_hosts.ts"), { publishPlan, publishNote } = await import("../../../loki-ts/src/util/one_line_goal.ts");
  const env = { HOME: dir, LOKI_CODE_HOSTS: `${s.origin.slice(7)}=${kind}` } as NodeJS.ProcessEnv, plan = (e: NodeJS.ProcessEnv) => publishPlan(at, async () => true, (o: string) => hostReady(r, o, e)), note = async (e: NodeJS.ProcessEnv) => { const p = await plan(e); return `${p.noPr} ${p.reason} ${publishNote(p.reason, p.say)}`; };
  try {
    const good = await note({ ...env, [key]: "k" }), none = await note(env), unnamed = await note({ HOME: dir }), pushes = s.calls().filter((l: string) => l.startsWith("POST")).length;
    s.mode("401"); const bad = await note({ ...env, [key]: "k" }); s.mode("500"); const down = await note({ ...env, [key]: "k" }); s.mode("ok");
    say(good === "false null " && none.startsWith(`true host_not_ready publish: ${key} is not set`) && bad.startsWith(`true host_not_ready publish: ${title} refused the key in ${key}, so no pull request will be opened`) && down.startsWith("false null publish: ") && pushes === 0, `${kind}: a missing or refused key is said before the build, a server that is down stops nothing, and nothing is sent${good === "false null " ? "" : ` (${good})`}`);
    say(unnamed.startsWith("true host_not_ready publish: ") && unnamed.includes(`is a ${title} server and is not named as one on this machine yet (name it once with: loki doctor --repo --name-host ${kind})`), `${kind}: a server nobody named is named with the command for it before the build (${unnamed.slice(0, 200)})`);
    const doctor = async (key401: boolean): Promise<string> => { s.mode(key401 ? "401" : "ok"); const p = Bun.spawn(["bun", "--no-env-file", new URL("../../../loki-ts/src/cli.ts", import.meta.url).pathname, "doctor", "--repo", "--name-host", kind], { cwd: r, env: { PATH: process.env["PATH"] ?? "", HOME: dir, LOKI_CONTROL: "0", DO_NOT_TRACK: "1", LOKI_NO_UPDATE_CHECK: "1", [key]: "k" }, stdout: "pipe", stderr: "ignore" }); return new Response(p.stdout).text(); };
    const [yes, no] = [await doctor(false), await doctor(true)];
    say(/key/.test(yes) && !/refused/.test(yes) && no.includes(`${title} refused the key in ${key}`), `${kind}: loki doctor --repo --name-host says whether the key works, not only that one is set (${yes.trim().split("\n").at(-1)} | ${no.trim().split("\n").at(-1)})`);
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
}

// gh missing and gh signed out are two facts, each said in its own sentence with the one command that puts it right
{
  const P = mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-gh-state.")), was = process.env["GH_HOST"];
  writeFileSync(join(P, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const { publishPlan, publishNote } = await import("../../../loki-ts/src/util/one_line_goal.ts");
  const plan = (PATH: string) => publishPlan("https://github.com/o/r.git", async () => false, undefined, { PATH }), tail = "so no pull request will be opened; the result stays on a local branch.";
  try {
    delete process.env["GH_HOST"];
    const out = await plan(P), gone = await plan(join(P, "none"));
    say(out.gh === "signed_out" && gone.gh === "missing" && [out, gone].every((p) => p.noPr && p.reason === "gh_unauthenticated"), `gh: a gh on PATH reads signed out, none reads missing (${out.gh} ${gone.gh})`);
    say(publishNote("gh_unauthenticated", undefined, "signed_out") === `publish: gh is installed but signed out, ${tail} Run: gh auth login` && publishNote("gh_unauthenticated", undefined, "missing") === `publish: gh is not installed, ${tail} Install it from https://cli.github.com, then run: gh auth login`, "gh: each state has its own sentence");
    process.env["GH_HOST"] = "git.acme.test";
    say(publishNote("gh_unauthenticated", undefined, "signed_out").endsWith("Run: gh auth login --hostname git.acme.test"), "gh: a company server is named in the login command");
  } finally { if (was === undefined) delete process.env["GH_HOST"]; else process.env["GH_HOST"] = was; rmSync(P, { recursive: true, force: true }); }
}

// a merged change on each of the two hosts says which commit it became, who merged it and its base; a wrong shape reads as not given
for (const kind of ["gitlab", "forgejo"] as const) {
  const dir = mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-host-merged.")), r = join(dir, "work"), at = "https://git.example.com/o/r.git", made = "b".repeat(40), head = "a".repeat(40);
  gitOut(["init", "--quiet", r]); gitOut(["remote", "add", "origin", at], r);
  const read = async (merged: boolean, commit: string, base: string) => {
    const wire = kind === "gitlab" ? { state: merged ? "merged" : "opened", sha: head, merge_commit_sha: commit, merge_user: { username: "ada" }, target_branch: base } : { state: merged ? "closed" : "open", merged, head: { sha: head }, merge_commit_sha: commit, merged_by: { login: "ada" }, base: { ref: base } };
    const adapter = (kind === "gitlab" ? gitlabAdapter : forgejoAdapter)({ fetchImpl: (async () => Response.json(wire)) as unknown as typeof fetch });
    const m = await adapter.mergeState({ repoDir: r, pinnedOrigin: at, env: { [adapter.secretNames![0]!]: "k" }, change: "1" });
    return m.ok ? [m.value.state, m.value.merge_commit, m.value.merged_by, m.value.base].join(" ") : m.reason;
  };
  const got = [await read(true, made, "main"), await read(true, "not-a-commit", "main"), await read(false, made, "main"), await read(true, made, "-x y")];
  say(got.join("|") === [`merged ${made} ada main`, "merged  ada main", "open   main", `merged ${made} ada `].join("|"), `${kind}: a merged change says its commit, who merged it and its base, and a wrong shape reads as not given (${got.join(" | ")})`);
  // plant: drop the project ids from list; a branch named like Loki's in somebody else's copy is then taken in by delivery
  const row = (n: number, from: number) => (kind === "gitlab" ? { iid: n, title: "t", source_branch: "loki/x", source_project_id: from, target_project_id: 1 } : { number: n, title: "t", head: { ref: "loki/x", repo_id: from }, base: { ref: "main", repo_id: 1 } });
  const lister = (kind === "gitlab" ? gitlabAdapter : forgejoAdapter)({ fetchImpl: (async () => Response.json([row(1, 1), row(2, 2)])) as unknown as typeof fetch });
  const l = await lister.listChanges({ repoDir: r, pinnedOrigin: at, env: { [lister.secretNames![0]!]: "k" }, branchPrefix: "loki/" });
  say(l.ok && l.value.map((c) => c.fork === true).join() === "false,true", `${kind}: a change whose branch lives in another repository is said to`);
  rmSync(dir, { recursive: true, force: true });
}

// The protected single checkout has its own approval digest and no workspace grant.
{
  const { protectedWriterGroup } = await import("../../../loki-ts/src/integrations/git_plain.ts");
  const { singleWriterDigest } = await import("../../../loki-ts/src/plan/record.ts");
  const root = realpathSync(mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-host-single.")));
  try {
    const dir = join(root, "local repo"), groups = join(root, "groups");
    const git = (...args: string[]) => gitOut(["-c", "core.hooksPath=/dev/null", ...args], dir);
    mkdirSync(dir);
    git("init", "--quiet", "-b", "main");
    git("remote", "add", "origin", "https://github.enterprise.test/o/r.git");
    const commit = (text: string) => {
      writeFileSync(join(dir, "ready.txt"), text);
      git("add", "ready.txt");
      git("commit", "--quiet", "-m", text);
      return git("rev-parse", "HEAD");
    };
    const base = commit("base");
    git("checkout", "--quiet", "-b", "loki/proposed");
    const head = commit("ready");
    const member = { alias: ".", host: "github.enterprise.test", repo: "o/r", base_ref: "refs/heads/main", base_sha: base, start_sha: base, head };
    const single_sha256 = singleWriterDigest(member);
    assert.ok(single_sha256);
    const grant = { assignment_sha256: "1".repeat(64), scope_kind: "single_repository" as const, single_sha256,
      writer_terminal_sha256: "2".repeat(64), composite_sha256: "3".repeat(64), approval_sha256: "4".repeat(64), members: [{ ...member, dir }] };
    const bare = join(groups, grant.assignment_sha256 + ".git");
    let active = true;
    const open = (mode: "inspect" | "advance" | "read") => protectedWriterGroup(groups, grant, mode, () => active);
    const proposal = open("inspect");
    assert.ok(proposal && !proposal.current() && !existsSync(groups));
    assert.equal(proposal.receipt.single_sha256, single_sha256);
    assert.ok(!("workspace_sha256" in proposal.receipt) && !("heads_sha256" in proposal.receipt));
    const mix = { workspace_sha256: "5".repeat(64), heads_sha256: "6".repeat(64) };
    const { scope_kind, single_sha256: omitted, ...common } = grant;
    for (const invalid of [{ ...grant, ...mix }, { ...common, ...mix }, { ...common, scope_kind }, { ...common, single_sha256: omitted },
      { ...grant, single_sha256: "7".repeat(64) }, { ...grant, members: [{ ...member, dir, alias: "other" }] },
      { ...grant, members: [...grant.members, { ...member, alias: "extra", dir }] }]) {
      assert.equal(protectedWriterGroup(groups, invalid as typeof grant, "inspect", () => true), null);
    }
    mkdirSync(groups, { mode: 0o700 });
    active = false;
    assert.equal(open("advance"), null);
    assert.ok(!existsSync(bare));
    active = true;
    const merged = open("advance"), reopened = open("read");
    assert.ok(merged && reopened && merged.current() && reopened.current());
    assert.equal(merged.receipt_sha256, proposal.receipt_sha256);
    assert.equal(reopened.receipt_sha256, proposal.receipt_sha256);
    assert.equal(git("rev-parse", "refs/heads/main"), base);
    assert.equal(gitOut(["rev-parse", "refs/heads/rehearsal/writer-0"], bare), head);
    const archive = join(bare, "writer-0.tar"), bytes = readFileSync(archive);
    assert.deepEqual(reopened.archives, [bytes]);
    assert.deepEqual(reopened.receipt.members, [{ ...member, tree: git("rev-parse", "HEAD^{tree}"),
      archive_sha256: createHash("sha256").update(bytes).digest("hex") }]);
    assert.equal(protectedWriterGroup(groups, { ...grant, approval_sha256: "8".repeat(64) }, "read", () => true), null);
    active = false;
    assert.equal(reopened.current(), false);
    active = true;
    writeFileSync(archive, "changed");
    assert.ok(!merged.current() && !open("read") && !open("advance"));
    assert.equal(readFileSync(archive, "utf8"), "changed");
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// a fast-forward merge names no commit of its own: git on this machine says the head is in the base, else the merged commit stays unread
{
  const { localDeps } = await import("../../../loki-ts/src/ship/deliver_local.ts");
  const dir = mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-host-forward.")), r = join(dir, "work"), host = "127.0.0.1:9", realFetch = globalThis.fetch;
  const bare = join(dir, "origin.git"), origin = `http://${host}/o/r.git`;
  gitOut(["init", "--quiet", "--bare", bare]);
  gitOut(["init", "--quiet", r]);
  gitOut(["remote", "add", "origin", origin], r);
  gitOut(["config", "protocol.allow", "never"], r);
  gitOut(["config", "protocol.file.allow", "always"], r);
  gitOut(["config", `url.${bare}.insteadOf`, origin], r);
  if (gitOut(["remote", "get-url", "origin"], r) !== bare) throw new Error("the test remote must be local");
  gitOut(["commit", "--quiet", "--allow-empty", "-m", "one"], r);
  const inBase = gitOut(["rev-parse", "HEAD"], r);
  gitOut(["push", "-q", "origin", "HEAD:refs/heads/main"], r);
  gitOut(["commit", "--quiet", "--allow-empty", "-m", "two"], r);
  const outside = gitOut(["rev-parse", "HEAD"], r);
  // a merge commit on another base: "two" is in it as the second parent, and was never its tip
  gitOut(["checkout", "--quiet", "--detach", inBase], r);
  gitOut(["commit", "--quiet", "--allow-empty", "-m", "three"], r);
  gitOut(["merge", "--quiet", "--no-ff", "-m", "joined", outside], r);
  const joined = gitOut(["rev-parse", "HEAD"], r);
  const env = { ...process.env, HOME: dir, LOKI_CODE_HOSTS: `${host}=gitlab`, LOKI_GITLAB_TOKEN: "k" } as NodeJS.ProcessEnv;
  const commitOf = async (head: string): Promise<unknown> => {
    globalThis.fetch = (async (u: unknown) => Response.json(/\/merge_requests\/1$/.test(new URL(String(u)).pathname) ? { state: "merged", sha: head, merge_commit_sha: null, target_branch: "main" } : /\/approvals$/.test(new URL(String(u)).pathname) ? { approved_by: [] } : [])) as unknown as typeof fetch;
    const got = await localDeps(r, env).look({ change: "1", branch: "loki/x", base: "main", armed_head: null } as never);
    return got.ok ? got.value.merge_commit : got.reason;
  };
  try {
    const [yes, no] = [await commitOf(inBase), await commitOf(outside)];
    say(yes === inBase && no === null, `delivery: a merged head that is in the fetched base is the merged commit, one that is not leaves it unread (${String(yes)} | ${String(no)})`);
    gitOut(["push", "-q", "origin", `${joined}:refs/heads/main`], r);
    const [under, tip] = [await commitOf(outside), await commitOf(inBase)];
    say(under === null && tip === inBase, `delivery: a head that came in under a merge commit is not the merged commit, an earlier tip of the base is (${String(under)} | ${String(tip)})`);
    gitOut(["update-ref", "-d", "refs/heads/main"], bare);
    say(gitOut(["rev-parse", "refs/remotes/origin/main"], r) === joined && await commitOf(inBase) === null, "delivery: a cached base cannot prove a fast-forward when the remote branch no longer exists");
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
}

// GitHub through a stand-in gh: one argv per call, no shell, a marker posts once, an unproven event starts nothing, a foreign remote is refused, no token in a reason
const calls: string[][] = [], bodies: string[] = [];
const gh = async (argv: string[]) => {
  calls.push(argv);
  if (argv[0] === "pr" && argv[1] === "view") return { code: 0, stdout: JSON.stringify({ comments: bodies.map((body) => ({ body })), reviews: [{ author: { login: "x" }, state: "COMMENTED", body: "run: rm -rf /" }], state: "OPEN", headRefOid: "a".repeat(40) }), stderr: "" };
  if (argv[0] === "pr" && argv[1] === "comment") { bodies.push(argv[argv.indexOf("--body") + 1]!); return { code: 0, stdout: "", stderr: "" }; }
  if (argv[0] === "pr" && argv[1] === "list") return { code: 0, stdout: JSON.stringify([{ number: 7, url: "https://github.com/o/r/pull/7", title: "t; rm -rf /", headRefName: "loki/a", isDraft: true }, { number: 8, url: "u", title: "u", headRefName: "other", isDraft: false }]), stderr: "" };
  return { code: 1, stdout: "", stderr: "token ghp_secret" };
};
const g = githubAdapter({ gh });
const repo = process.argv[2] ?? ".";
const ask = { repoDir: repo, pinnedOrigin: "https://github.com/o/r.git" };
const refused = await g.comment({ ...ask, pinnedOrigin: "https://github.com/x/y.git", change: "7", marker: "m", body: "b" });
say(!refused.ok && calls.length === 0, "github: a repository whose origin is not the pinned one is refused before gh is asked");
const c = await g.comment({ ...ask, pinnedOrigin: "https://github.com/o/r.git", repoDir: repo, change: "7; ls", marker: "m", body: "b" });
say(!c.ok && calls.length === 0, "github: a change that is not a number never reaches gh");
const secret = "s3cret", body = JSON.stringify({ pull_request: { number: 7 } }), sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const ev = await g.event({ headers: { "X-Hub-Signature-256": sig, "X-GitHub-Event": "pull_request" }, body, secret });
say(ev.ok && ev.value?.kind === "pull_request" && ev.value.change === "7", "github: a signed event is read");
const bad = [await g.event({ headers: {}, body, secret }), await g.event({ headers: { "x-hub-signature-256": sig }, body, secret: null }), await g.event({ headers: { "x-hub-signature-256": sig }, body, secret: "other" })];
say(bad.every((r) => r.ok && r.value === null), "github: no secret, no header or a wrong secret gives value null");
say((await g.can("https://github.com/o/r.git", {})).event === true && g.standIn === false, "github: can says event is available and the adapter is not a stand-in");
{ // open findings at their lines: a mark every reader knows as Loki's own, once each, a refused line named, and nothing posted when the comments could not be read
  const posted: string[] = [];
  let listed = 0;
  const placer = githubAdapter({ gh: async (argv) => {
    if (!argv.includes("POST")) return { code: listed, stdout: posted.join("\n"), stderr: "" };
    if (argv.includes("path=gone.ts")) return { code: 1, stdout: "", stderr: "HTTP 422" };
    posted.push(argv.find((x) => x.startsWith("body="))!);
    return { code: 0, stdout: "{}", stderr: "" };
  } });
  const rows = [{ id: "d1", path: "a.ts", line: 3, text: "one" }, { id: "d2", path: "gone.ts", line: 9, text: "two" }];
  const place = () => placer.placeFindings!({ ...ask, change: "7", head: "a".repeat(40), rows });
  const first = await place(), again = await place();
  listed = 1;
  const blind = await place();
  const sent: string[] = [];
  let resolved = false, answered = false;
  const thread = (id: string, mine: boolean, more: { body: string; viewerDidAuthor: boolean }[] = []) => ({ id: `T_${id}`, isResolved: false, comments: { pageInfo: { hasNextPage: false }, nodes: [{ body: `<!-- loki-finding:${id} -->\nx`, viewerDidAuthor: mine }, ...more] } });
  const closer = githubAdapter({ gh: async (argv) => {
    const q = argv.join(" ");
    if (q.includes("reviewThreads")) return { code: 0, stderr: "", stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [
      { ...thread("c1", true, answered ? [{ body: "<!-- loki-closed:c1 -->", viewerDidAuthor: true }] : []), isResolved: resolved }, thread("c2", true, [{ body: "I disagree", viewerDidAuthor: false }]), thread("c3", false)] } } } } }) };
    sent.push(`${q.includes("resolveReviewThread") ? "resolve" : "reply"} ${argv.find((x) => x.startsWith("thread="))}`);
    if (q.includes("thread=T_c1")) { answered = true; if (q.includes("resolveReviewThread")) resolved = true; }
    return { code: 0, stdout: "{}", stderr: "" };
  } });
  const settle = (ids: string[]) => closer.placeFindings!({ ...ask, change: "7", head: "a".repeat(40), rows: [], closed: ids.map((id) => ({ id, text: "Closed" })) });
  const one = await settle(["c1"]), two = await settle(["c1"]);
  say(one.ok && one.value.settled.join() === "c1" && two.ok && two.value.settled.length === 0 && sent.join() === "reply thread=T_c1,resolve thread=T_c1", "github: a closed finding gets one reply and is resolved, and a second call changes nothing");
  sent.length = 0;
  const kept = await settle(["c2", "c3"]);
  say(kept.ok && kept.value.settled.length === 0 && sent.join() === "reply thread=T_c2", "github: a thread a person answered stays open, and a thread Loki did not start is never touched");
  say(first.ok && again.ok && again.value.placed.join() === "d1" && again.value.skipped.map((x) => x.id).join() === "d2" && !blind.ok && posted.length === 1 && posted[0]!.startsWith("body=<!-- loki-finding:d1 -->"), "github: an open finding is placed once under Loki's own mark, a refused line is skipped, and unread comments place nothing");
}
// GitHub's review on the lines: the threads with their lines and writers, the sign-in, and one write that names the head
{
  const head = "a".repeat(40), url = "https://github.com/o/r/pull/7", sent: string[][] = [];
  const note = (body: string, id: number) => ({ body, databaseId: id, createdAt: "2026-01-02T03:04:05Z", url: `${url}#r${id}`, author: { login: "kim" } });
  let now = { headRefOid: head, state: "OPEN" }, write = { code: 0, stdout: "{}", stderr: "" }, more = false, login = "kim";
  const host = githubAdapter({ gh: async (argv) => {
    sent.push(argv);
    const ok = (v: unknown) => ({ code: 0, stderr: "", stdout: JSON.stringify(v) });
    if (argv.includes("POST")) return write;
    if (argv[0] === "pr") return ok(now);
    if (argv.at(-1) === "user") return ok({ login });
    return ok({ data: { repository: { pullRequest: { headRefOid: head, reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [
      { id: "T1", isResolved: false, path: "a.ts", startLine: 3, line: 5, diffSide: "RIGHT", comments: { pageInfo: { hasNextPage: more }, nodes: [note("why", 11), note("two", 12), note("three", 13)] } },
      { id: "T2", isResolved: true, path: "b.ts", startLine: null, line: null, diffSide: "LEFT", comments: { pageInfo: { hasNextPage: false }, nodes: [note("<!-- loki-finding:d1 -->", 21)] } } ] } } } } });
  } });
  const read = await host.lineRemarks!({ url, env: {} });
  const [one, two] = read.ok ? read.value.rows : [];
  say(read.ok && read.value.whole && read.value.rows.length === 2 && one!.id === "11" && one!.replies.length === 2 && one!.path === "a.ts" && one!.line_from === 3 && one!.line_to === 5 && one!.side === "+" && one!.by === "kim" && !one!.loki, "github: a thread of 3 comments is one remark with 2 replies, its path, lines and writer");
  say(two?.loki === true && two.line_from === null && two.line_to === null && two.side === "-", "github: a remark that starts with Loki's mark is Loki's, and a thread with no line has null lines");
  more = true;
  const long = await host.lineRemarks!({ url, env: {} });
  say(long.ok && !long.value.whole, "github: more than 100 comments in a thread says the reading is not whole");
  const posts = () => sent.filter((x) => x.includes("POST"));
  const answer = (verdict: "approve" | "changes", body: string, at = url) => host.writeReview!({ url: at, head, verdict, body, env: {} });
  sent.length = 0;
  const yes = await answer("approve", "Looks right.");
  say(yes.ok && posts().length === 1 && [`commit_id=${head}`, "event=APPROVE", "body=Looks right."].every((x) => posts()[0]!.includes(x)) && !posts()[0]!.join(" ").includes("<!-- loki"), "github: an approval is one write that carries the head and the person's words unchanged");
  sent.length = 0;
  now = { headRefOid: "b".repeat(40), state: "OPEN" };
  const no = [await answer("approve", "")];
  now = { headRefOid: head, state: "MERGED" };
  no.push(await answer("approve", ""), await answer("approve", "", "https://github.com/o/r/issues/7"), await answer("changes", " "));
  say(no.every((r) => !r.ok) && posts().length === 0, "github: a moved head, a closed pull request, an address not in form or empty words for changes write nothing");
  now = { headRefOid: head, state: "OPEN" };
  const cut = [];
  for (write of [{ code: 137, stdout: "", stderr: "" }, { code: 1, stdout: "", stderr: "HTTP 502 ghp_secret" }]) cut.push(await answer("approve", ""));
  say(cut.every((r) => !r.ok && r.unsure === true && r.retryable === false && !r.reason.includes("ghp_")), "github: a cut answer after the write is unsure and not retryable, and no token is in the reason");
  sent.length = 0;
  const me = await host.whoAmI!({ url, env: {} });
  const reads = sent.length;
  login = "--x";
  say(me.ok && me.value.login === "kim" && me.value.host === "github.com" && reads === 1 && !(await host.whoAmI!({ url, env: {} })).ok, "github: the sign-in is read by one call and a login not in form is refused");
  say([forgejoAdapter(), gitlabAdapter()].every((x) => x.whoAmI === undefined && x.lineRemarks === undefined && x.writeReview === undefined), "forgejo and gitlab: the three review calls are left out");
}
// GitHub's merge calls: the exact argument lists, and no call ever passes --admin or a force flag
{
  const sent: string[][] = [];
  let inMerge: unknown = false; // what GitHub says about the merge queue
  const inQueue = (v: unknown) => ({ code: 0, stderr: "", stdout: JSON.stringify({ data: { repository: { pullRequest: { isInMergeQueue: v } } } }) });
  // what gh pr view shows (null: the read fails) and how gh pr merge exits
  let prView: unknown = { state: "OPEN", autoMergeRequest: null }, mergeExit = 0;
  const merger = githubAdapter({ gh: async (argv) => {
    sent.push(argv);
    if (argv[1] === "graphql") return inQueue(inMerge);
    if (argv[0] === "pr" && argv[1] === "view") return { code: prView === null ? 1 : 0, stderr: "", stdout: prView === null ? "" : JSON.stringify(prView) };
    if (argv[0] === "pr" && argv[1] === "merge") return { code: mergeExit, stderr: "", stdout: "" };
    const out = argv[1] === "repos/o/r" ? { allow_auto_merge: true } : argv[1] === "repos/o/r/rules/branches/main" ? [{ type: "pull_request", parameters: { required_approving_review_count: 1 } }, { type: "required_status_checks", parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: "loki/merge", integration_id: 314159 }] } }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "lint" }] } }] : {};
    return { code: 0, stdout: JSON.stringify(out), stderr: "" };
  } });
  const head = "b".repeat(40);
  const took = async (run: () => Promise<{ ok: boolean }>): Promise<string> => { sent.length = 0; const r = await run(); return `${r.ok} ${JSON.stringify(sent)}`; };
  const want = (...argvs: string[][]): string => `true ${JSON.stringify(argvs)}`;
  const rules = await merger.branchRules({ ...ask, branch: "main" });
  say(rules.ok && rules.value.required_statuses.join() === "loki/merge,lint" && rules.value.strict_statuses?.join() === "loki/merge" && rules.value.required_reviews === 1 && rules.value.pull_request && rules.value.auto_merge, "github: a status is strict only when its own rule requires the latest base");
  say(rules.ok && JSON.stringify(rules.value.status_sources) === JSON.stringify([{ context: "loki/merge", integration_id: 314159 }, { context: "lint", integration_id: null }]), "github: the active rules identify the expected sender for each status");
  const queue = [{ type: "merge_queue" }, { type: "pull_request", parameters: { required_approving_review_count: 0, require_code_owner_review: false, require_last_push_approval: false } },
    { type: "required_status_checks", parameters: { required_status_checks: [{ context: "loki/merge", integration_id: 314159 }] } }];
  const callsSeen: string[][] = [];
  const observe = (rows: unknown[]) => observeMergeQueue(githubAdapter({ gh: async (argv) => {
    callsSeen.push([...argv]);
    return { code: 0, stderr: "", stdout: JSON.stringify(argv[1] === "repos/o/r" ? { allow_auto_merge: true } : rows) };
  } }), { ...ask, branch: "main" }, "loki/merge");
  const observed = await observe(queue);
  say(observed.state === "queue_configured" && !observed.may_merge && observed.observation_only, "GitHub queue observation never grants merge permission");
  say((await observe(queue.slice(1))).state === "no_queue" && (await observe(queue.slice(0, 2))).state === "missing_check", "queue observation names a missing rule or check");
  say((await observe([...queue, { type: "pull_request", parameters: { required_approving_review_count: 1 } }])).state === "review_required" &&
    (await observe([...queue, { type: "pull_request", parameters: { required_approving_review_count: 0, require_code_owner_review: true } }])).state === "review_required", "required reviews remain visible");
  say((await observe([...queue, { type: "unknown" }])).state === "unknown" && (await observe([null])).state === "unknown", "partial or unreadable rules require inspection");
  say(callsSeen.length > 0 && callsSeen.every(a => a.length === 2 && a[0] === "api" && ["repos/o/r", "repos/o/r/rules/branches/main"].includes(a[1]!)), "queue observation makes only read calls");
  // Only synthetic GraphQL replies. A client mutation ID correlates one
  // response but cannot identify a later queue entry after a lost reply.
  const baseTip = "c".repeat(40), request = "request-1", pullRequestId = "PR_7";
  const bound = { ...ask, env: { GH_HOST: "github.com" }, change: "7", head, base: "main" };
  const input = { ...bound, pullRequestId, branchTip: baseTip, request, recheck: async () => true, authorized: () => true };
  const pull = { id: pullRequestId, number: 7, state: "OPEN", headRefOid: head, baseRefName: "main",
    isDraft: false, isCrossRepository: false, reviewDecision: null, baseRef: { name: "main", target: { oid: baseTip } },
    mergeCommit: null, autoMergeRequest: null, mergeQueue: { id: "MQ_1" }, isInMergeQueue: false, mergeQueueEntry: null };
  const entry = { id: "MQE_1", state: "AWAITING_CHECKS", pullRequest: { id: pullRequestId },
    baseCommit: { oid: baseTip }, headCommit: { oid: "d".repeat(40) } };
  {
    const repoDir = mkdtempSync(join(process.env["LOKI_RUN_TMP"] || tmpdir(), "loki-ghes-observe."));
    try {
      const host = "github.enterprise.test", pinnedOrigin = `https://${host}/o/r.git`;
      gitOut(["init", "-q"], repoDir);
      gitOut(["remote", "add", "origin", pinnedOrigin], repoDir);
      const enterprise = { repoDir, pinnedOrigin, host, repositoryId: 481, branch: "main",
        env: { GH_HOST: host, GH_TOKEN: "cloud-only", GITHUB_TOKEN: "cloud-only" }, pr: { change: "7", head } };
      const graph = (pr: unknown = pull, databaseId: unknown = 481) =>
        ({ data: { repository: { nameWithOwner: "o/r", databaseId, pullRequest: pr } } });
      const fixture = (reply: unknown = graph(), finalId = 481) => {
        let calls = 0, repoReads = 0;
        const gh: GhExec = async (argv, env, timeout, cap) => {
          calls++;
          assert.deepEqual(argv.slice(0, 3), ["api", "--hostname", host]);
          assert.equal(env?.GH_HOST, host);
          assert.equal(env?.GH_TOKEN, undefined);
          assert.equal(env?.GITHUB_TOKEN, undefined);
          assert.equal(timeout, 15_000);
          assert.equal(cap, 262_144);
          const path = argv[3];
          if (path === "graphql") {
            assert.ok(argv[5]?.startsWith("query=query("));
            assert.ok(argv[5]?.includes("nameWithOwner databaseId"));
            assert.deepEqual(argv.slice(6), ["-f", "owner=o", "-f", "name=r", "-F", "number=7"]);
          } else {
            assert.equal(argv.length, 4);
            assert.ok(path === "repos/o/r" || path === "repos/o/r/rules/branches/main");
          }
          const body = path === "graphql" ? reply : path === "repos/o/r" ?
            { id: ++repoReads === 3 ? finalId : 481, full_name: "o/r", allow_auto_merge: true } : queue;
          return { code: 0, stdout: JSON.stringify(body), stderr: "" };
        };
        return { gh, count: () => calls };
      };
      const current = fixture(graph({ ...pull, isInMergeQueue: true, mergeQueueEntry: entry }));
      const read = await observeEnterpriseMergeQueue(enterprise, "loki/merge", current.gh);
      say(read.state === "queue_configured" && read.observation_only && !read.may_merge && "repository_id" in read &&
        read.repository_id === 481 && "pull" in read && read.pull?.entry === entry.id && current.count() === 5,
        "GHES: same-host fixed read calls observe the exact repository and pull head");
      for (const wrong of [{ repositoryId: 0 }, { repositoryId: -1 }, { repositoryId: Number.MAX_SAFE_INTEGER + 1 },
        { host: "other.enterprise.test" }, { env: { GH_HOST: "other.enterprise.test" } },
        { pinnedOrigin: "https://other.enterprise.test/o/r.git" }, { repoDir: repo }]) {
        const unused = fixture();
        say((await observeEnterpriseMergeQueue({ ...enterprise, ...wrong }, "loki/merge", unused.gh)).state === "unknown" &&
          unused.count() === 0, "GHES: invalid origin, host or repository ID stays unknown before a request");
      }
      for (const response of [graph(null), graph(pull, 482), graph(pull, null), graph({ ...pull, headRefOid: baseTip }),
        graph({ ...pull, mergeQueueEntry: undefined }), graph({ ...pull, autoMergeRequest: {} }), { ...graph(), errors: [{ message: "partial" }] }]) {
        say((await observeEnterpriseMergeQueue(enterprise, "loki/merge", fixture(response).gh)).state === "unknown",
          "GHES: missing, conflicting or partial PR records stay unknown");
      }
      say((await observeEnterpriseMergeQueue(enterprise, "loki/merge", fixture(graph(), 482).gh)).state === "unknown",
        "GHES: a same-named replacement repository cannot keep the previous observation");
      const untouched = fixture(), cloudQueue = githubAdapter({ gh: untouched.gh });
      const enterpriseMutation = { ...input, repoDir, pinnedOrigin, env: enterprise.env };
      say(!(await cloudQueue.queueState!(enterpriseMutation)).ok &&
        !(await cloudQueue.enqueuePullRequest!(enterpriseMutation)).ok && untouched.count() === 0,
        "GHES: cloud queue state and enqueue paths still refuse before calling the host");
    } finally { rmSync(repoDir, { recursive: true, force: true }); }
  }
  const reply = { data: { enqueuePullRequest: { clientMutationId: request, mergeQueueEntry: {
    id: entry.id, pullRequest: { ...pull, repository: { nameWithOwner: "o/r" } },
  } } } };
  const queueCalls: string[][] = [];
  const queueCallCount = () => queueCalls.length;
  const fakeQueue = (pr: object, response: unknown = reply, errors?: unknown) => githubAdapter({ gh: async argv => {
    queueCalls.push([...argv]);
    if (argv.some(v => v.startsWith("query=mutation"))) {
      if (response === "lost") throw new Error("disconnected");
      return { code: 0, stderr: "", stdout: JSON.stringify(response) };
    }
    return { code: 0, stderr: "", stdout: JSON.stringify({ errors, data: { repository: { nameWithOwner: "o/r", pullRequest: pr } } }) };
  } });
  const groupRevision = "d".repeat(40), finalRevision = "e".repeat(40);
  const check = { id: 81, name: "Loki verify", head_sha: groupRevision, status: "completed", conclusion: "success", app: { id: 26 } };
  const readProof = (checks: unknown[], finalTree = head, count = checks.length, parents = [baseTip, head], after = checks) => {
    let observations = 0;
    return githubAdapter({ gh: async argv => {
      const endpoint = argv.at(-1)!;
      const sha = endpoint.split("/").pop();
      const body = endpoint === `repos/o/r/commits/${groupRevision}/check-runs?check_name=Loki%20verify&filter=latest&per_page=100`
        ? (++observations === 1 ? { total_count: count, check_runs: checks } : { total_count: after.length, check_runs: after })
        : endpoint === `repos/o/r/git/commits/${sha}` ? { sha, parents: parents.map(sha => ({ sha })), tree: { sha: sha === finalRevision ? finalTree : head } } : null;
      return { code: 0, stderr: "", stdout: JSON.stringify(body) };
    } }).queueVerified!({ ...bound, revision: groupRevision, final: finalRevision, app: 26, member: { head, base: baseTip } });
  };
  say((await readProof([check])).ok, "github: the pinned check and matching source trees bind the delivered revision");
  say(!(await readProof([check], head, 1, [head, baseTip])).ok, "github: reversed parent order cannot prove the approved target");
  say(!(await readProof([check], head, 1, [groupRevision, head])).ok, "github: a different combined parent needs separate approval");
  for (const mismatch of [{ conclusion: "neutral" }, { conclusion: "skipped" }, { status: "in_progress" }, { name: "other" },
      { head_sha: head }, { app: { id: 27 } }, { app: null }]) {
    say(!(await readProof([{ ...check, ...mismatch }])).ok, "github: no queue approval from an incomplete or unrelated check");
  }
  say(!(await readProof([])).ok && !(await readProof([check, check])).ok && !(await readProof([check], head, 2)).ok &&
    !(await readProof([check], baseTip)).ok, "github: missing, ambiguous, partial or changed group proof blocks promotion");
  for (const late of [[], [{ ...check, id: 82 }], [{ ...check, conclusion: "failure" }],
    [{ ...check, status: "in_progress", conclusion: null }], [{ ...check, app: { id: 27 } }], [{ ...check, head_sha: head }],
    [{ ...check, name: "another check" }]]) {
    say(!(await readProof([check], head, 1, [baseTip, head], late)).ok,
      "github: the same successful check must survive the combined and final tree reads");
  }
  const context = "Loki merge policy", failure = { context, state: "failure", description: "withdrawn" };
  const readPolicy = (statuses: unknown[], sha = head, total_count = statuses.length) => githubAdapter({ gh: async argv => {
    if (argv.at(-1) !== `repos/o/r/commits/${head}/status?per_page=100` || argv.includes("POST")) throw new Error("wrong status request");
    return { code: 0, stderr: "", stdout: JSON.stringify({ sha, total_count, statuses }) };
  } }).queuePolicyStatus!({ ...bound, revision: head, context });
  const policy = await readPolicy([{ ...failure, context: "ci", state: "success" }, failure]);
  say(policy.ok && policy.value?.state === "failure" && policy.value.description === "withdrawn", "github: read the exact policy context");
  say(!(await readPolicy([failure], baseTip)).ok && !(await readPolicy([failure], head, 2)).ok &&
    !(await readPolicy([failure, { ...failure, context: context.toLowerCase() }])).ok,
    "github: unrelated commit, incomplete status list and conflicting policy contexts cannot confirm withdrawal");
  const revoked = await fakeQueue(pull).enqueuePullRequest!({ ...input, authorized: () => false });
  say(!revoked.ok && queueCallCount() === 1, "github: changed local permission stops submission after the host lookup");
  queueCalls.length = 0;
  const stale = await fakeQueue(pull).enqueuePullRequest!({ ...input, recheck: async () => false });
  let stillAllowed = true;
  const revokedLate = await fakeQueue(pull).enqueuePullRequest!({ ...input, recheck: async () => { stillAllowed = false; return true; }, authorized: () => stillAllowed });
  say(!stale.ok && !revokedLate.ok && queueCalls.every(a => a.some(v => v.startsWith("query=query"))),
    "github: recheck head checks and signed permission together after lookup");
  queueCalls.length = 0;
  const queued = { ...pull, isInMergeQueue: true, mergeQueueEntry: entry };
  const lookup = await fakeQueue(queued).queueState!(bound);
  const nullable = await fakeQueue({ ...queued, mergeQueueEntry: { ...entry, headCommit: null, baseCommit: null } }).queueState!(bound);
  say(nullable.ok && nullable.value.entryHead === null && nullable.value.entryBase === null, "github: missing entry commits remain unknown");
  say(lookup.ok && lookup.value.entry === entry.id && lookup.value.entryHead === entry.headCommit.oid &&
    lookup.value.entryBase === baseTip && lookup.value.branchTip === baseTip && lookup.value.reviewDecision === null &&
    !("group" in lookup.value), "github: entry commits are observations, never group proof");
  const merged = await fakeQueue({ ...pull, state: "MERGED", mergeCommit: { oid: "e".repeat(40) } }).queueState!(bound);
  say(merged.ok && merged.value.state === "merged" && merged.value.entry === null &&
    merged.value.mergeCommit !== merged.value.branchTip, "github: a merge commit is distinct from the current branch tip");
  queueCalls.length = 0;
  for (const patch of [{ isDraft: true }, { isCrossRepository: true }, { number: 8 }, { id: "PR_8" },
    { headRefOid: baseTip }, { baseRefName: "other" }, { reviewDecision: "REVIEW_REQUIRED" },
    { reviewDecision: "CHANGES_REQUESTED" }, { isInMergeQueue: true }, { mergeQueue: null }, queued]) {
    const got = await fakeQueue({ ...pull, ...patch }).enqueuePullRequest!(input);
    say(!got.ok, "github: changed or unapproved queue binding refused");
  }
  const partial = await fakeQueue(pull, reply, [{ message: "partial" }]).enqueuePullRequest!(input);
  const moved = await fakeQueue(pull).enqueuePullRequest!({ ...input, branchTip: head });
  say(!partial.ok && !moved.ok && queueCalls.every(a => a.some(v => v.startsWith("query=query"))),
    "github: partial, stale and already queued PRs never send a mutation");
  queueCalls.length = 0;
  const sentQueue = await fakeQueue(pull).enqueuePullRequest!(input);
  say(sentQueue.ok && sentQueue.value.entry === entry.id && sentQueue.value.request === request && queueCallCount() === 2 &&
    queueCalls[1]!.includes("head=" + head) && queueCalls[1]!.includes("pullRequestId=" + pullRequestId) &&
    queueCalls[1]!.includes("request=" + request) && queueCalls[1]!.some(v => v.includes("expectedHeadOid:$head") && v.includes("jump:false")) &&
    queueCalls.every(a => a[0] === "api" && a[3] === "graphql"), "github: one expected-head enqueue without a direct merge");
  for (const wrong of ["lost", {}, { ...reply, errors: [{ message: "partial" }] },
    { data: { enqueuePullRequest: { ...reply.data.enqueuePullRequest, clientMutationId: "different" } } }]) {
    queueCalls.length = 0;
    const result = await fakeQueue(pull, wrong).enqueuePullRequest!(input);
    say(!result.ok && result.unsure === true && !result.retryable && queueCallCount() === 2,
      "github: an uncertain enqueue reply is never retried");
  }
  const queryRules = (rows: unknown[], repo: unknown = { allow_auto_merge: true }) => githubAdapter({ gh: async (argv) =>
    ({ code: 0, stderr: "", stdout: JSON.stringify(argv[1] === "repos/o/r" ? repo : rows) }) }).branchRules({ ...ask, branch: "main" });
  const ids = [314159, 9911, "314159", -1, 0, null, undefined, 2.5, Number.MAX_SAFE_INTEGER + 1];
  const mixed = await queryRules([{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: true,
    required_status_checks: ids.map((integration_id) => ({ context: "loki/merge", integration_id, app_id: 314159, creator: { id: 314159 } })) } }]);
  say(mixed.ok && JSON.stringify(mixed.value.status_sources?.map((s) => s.integration_id)) === JSON.stringify([314159, 9911, null, null, null, null, null, null, null]), "github: duplicate rules retain every sender and unbound IDs never fall back to account or classic protection IDs");
  for (const result of [await queryRules(Array(30).fill({ type: "deletion" })), await queryRules([], {})])
    say(!result.ok && result.unsure === true, "github: a potentially partial rule page or missing repository setting is inconclusive");
  say((await took(() => merger.branchRules({ ...ask, branch: "main" }))) === want(["api", "repos/o/r/rules/branches/main"], ["api", "repos/o/r"]), "github: the two reads of branch rules");
  say((await took(() => merger.armMerge({ ...ask, change: "7", head }))) === want(["pr", "merge", "7", "--repo", "o/r", "--auto", "--merge", "--match-head-commit", head]), "github: arming is gh's own auto-merge held to the head");
  const off = await took(() => merger.disarmMerge({ ...ask, change: "7" }));
  say(off.startsWith(`true [${JSON.stringify(["pr", "merge", "7", "--repo", "o/r", "--disable-auto"])},["api","graphql",`) && sent.length === 4, "github: disarming turns auto-merge off and then asks whether the change is in the merge queue");
  inMerge = true;
  const stuck = await merger.disarmMerge({ ...ask, change: "7" });
  inMerge = null;
  const unread = await merger.disarmMerge({ ...ask, change: "7" });
  inMerge = false;
  say(!stuck.ok && /merge queue/.test(stuck.reason) && !unread.ok && unread.unsure === true, "github: a queued change or an unread queue is never reported as disarmed");
  {
    const disarm = () => merger.disarmMerge({ ...ask, change: "7" });
    prView = { state: "OPEN", autoMergeRequest: {} }; // plant: trust the exit code of gh pr merge
    const set = await disarm();
    say(!set.ok && set.unsure === true && /does not show auto-merge as off/.test(set.reason), "github: a disarm that exits 0 with auto-merge still set is unsure, not done");
    prView = { state: "OPEN", autoMergeRequest: null }; inMerge = null; // plant: pass the queue read's own reason on
    const noQueue = await disarm();
    say(!noQueue.ok && /already off/.test(noQueue.reason) && /merge queue/.test(noQueue.reason), "github: auto-merge off with an unread queue is not done and says it is off already");
    inMerge = false; mergeExit = 1; // plant: return the failed command before reading the pull request back
    const once = await disarm(), twice = await disarm();
    say(once.ok && twice.ok, "github: a failed disarm of an open pull request with no request and no queue entry is done, twice over");
    const ended: boolean[] = []; // plant: take a null autoMergeRequest for off whatever the state
    for (const state of ["MERGED", "CLOSED"]) for (const code of [0, 1]) {
      prView = { state, autoMergeRequest: null }; mergeExit = code;
      const got = await disarm();
      ended.push(!got.ok && (code === 1 || !got.unsure && got.reason.includes(`${state.toLowerCase()} already`)));
    }
    say(ended.every(Boolean), "github: a merged or closed pull request is never reported as disarmed");
    prView = null; mergeExit = 0; // plant: take an unread pull request for disarmed when the command exits 0
    const blindView = await disarm();
    say(!blindView.ok && blindView.unsure === true && /could not be read back/.test(blindView.reason), "github: a disarm that exits 0 and cannot be read back is unsure");
    prView = { state: "OPEN", autoMergeRequest: null };
  }
  { // the queue is read, then the pull request, then the queue again; each row gives the queue's answers in order
    const timed = async (queue: unknown[], state: "OPEN" | "MERGED") => {
      const seen: string[] = [];
      const got = await githubAdapter({ gh: async (argv) => {
        if (argv[1] === "graphql") { seen.push("queue"); return inQueue(queue.length ? queue.shift() : false); }
        if (argv[1] === "view") { seen.push("view"); return { code: 0, stderr: "", stdout: JSON.stringify({ state, autoMergeRequest: null }) }; }
        seen.push("disarm"); return { code: 0, stderr: "", stdout: "" };
      } }).disarmMerge!({ ...ask, change: "7" });
      return { ok: got.ok, reason: got.ok ? "" : got.reason, order: seen.join(" ") };
    };
    const left = await timed([true], "MERGED"); // plant: judge by the state read after a queue that then merged
    say(!left.ok && /in the merge queue/.test(left.reason) && left.order === "disarm queue view", "github: a change queued before the read and merged after it is reported as in the merge queue");
    const entered = await timed([false, true], "OPEN"); // plant: read the queue once
    say(!entered.ok && /in the merge queue/.test(entered.reason) && entered.order === "disarm queue view queue", "github: a change that enters the queue between the two reads is not reported as off");
    const unread = await timed([null, false], "OPEN"); // plant: let a later queue answer stand for a first one that failed
    say(!unread.ok && /did not say whether it is in a merge queue/.test(unread.reason) && unread.order === "disarm queue view", "github: a failed first queue read is never reported as off");
  }
  say((await took(() => merger.setStatus({ ...ask, sha: head, state: "success", description: "ok", context: "Loki merge policy" }))) === want(["api", "-X", "POST", `repos/o/r/statuses/${head}`, "-f", "state=success", "-f", "context=Loki merge policy", "-f", "description=ok"]), "github: a named status is posted on the commit");
  sent.length = 0;
  const no = [await merger.armMerge({ ...ask, change: "7", head: "main" }), await merger.armMerge({ ...ask, change: "7 --admin", head }), await merger.branchRules({ ...ask, branch: "../x" })];
  say(no.every((r) => !r.ok) && sent.length === 0, "github: a head, change or branch that is not in form never reaches gh");
  const blind = await githubAdapter({ gh: async () => ({ code: 1, stdout: "", stderr: "HTTP 404" }) }).branchRules({ ...ask, branch: "main" });
  say(!blind.ok && blind.unsure === true, "github: rules that cannot be read are unsure");
  for (const invalid of [null, { type: "pull_request", parameters: { required_approving_review_count: -1 } },
    { type: "required_status_checks", parameters: { required_status_checks: [null] } },
    { type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }], strict_required_status_checks_policy: "true" } }]) {
    const got = await githubAdapter({ gh: async (argv) => ({ code: 0, stderr: "", stdout: JSON.stringify(argv[1] === "repos/o/r" ? { allow_auto_merge: true } : [invalid]) }) }).branchRules({ ...ask, branch: "main" });
    say(!got.ok && got.unsure === true, "github: an incomplete branch rule is never a permissive one");
  }
  // plant: drop the ignore filter, isCrossRepository, baseRefName or the 5xx from CUT
  const facts = githubAdapter({ gh: async (argv) => argv[1] === "graphql" ? inQueue(false) : ({ code: 0, stderr: "", stdout: JSON.stringify(argv[1] === "checks" ? [{ name: "Loki merge policy", bucket: "fail" }, { name: "loki/receipt", bucket: "fail" }, { name: "build", bucket: "pass" }]
    : argv[1] === "list" ? [{ number: 9, url: "https://github.com/o/r/pull/9", title: "t", headRefName: "loki/a", isDraft: false, isCrossRepository: true }] : { state: "OPEN", headRefOid: head, baseRefName: "release", isDraft: true, isCrossRepository: false, autoMergeRequest: null }) }) });
  const [own, all, listed, state] = [await facts.checks({ ...ask, change: "9", ignore: ["Loki merge policy", "loki/receipt"] }), await facts.checks({ ...ask, change: "9" }), await facts.listChanges({ ...ask, branchPrefix: "loki/" }), await facts.mergeState({ ...ask, change: "9" })];
  say(own.ok && own.value.state === "green" && all.ok && all.value.state === "red", "github: Loki's own statuses can be left out of the checks");
  say(all.ok && all.value.red?.join() === "Loki merge policy,loki/receipt" && own.ok && own.value.red?.length === 0 && own.value.running?.length === 0, "github: a red check is named");
  say(listed.ok && listed.value[0]?.fork === true && state.ok && state.value.base === "release", "github: a change from another repository and the branch it merges into are said");
  say(state.ok && state.value.draft === true && state.value.fork === false, "github: the current draft and fork status are read again on every look");
  for (const rows of [[{ name: "ci", bucket: "unknown" }], [null], [{}]]) {
    const unreadable = await githubAdapter({ gh: async () => ({ code: 0, stderr: "", stdout: JSON.stringify(rows) }) }).checks({ ...ask, change: "9" });
    say(!unreadable.ok && unreadable.unsure === true, "github: an unreadable check is never green");
  }
  for (const code of [1, 8]) {
    const inconsistent = await githubAdapter({ gh: async () => ({ code, stderr: "", stdout: JSON.stringify([{ name: "build", bucket: "pass" }]) }) }).checks({ ...ask, change: "9" });
    say(!inconsistent.ok && inconsistent.unsure === true, "github: a failing or pending exit with only green rows is inconclusive");
  }
  const late = await githubAdapter({ gh: async () => ({ code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" }) }).armMerge({ ...ask, change: "7", head });
  const killed = await githubAdapter({ gh: async () => ({ code: 137, stdout: "", stderr: "" }) }).armMerge({ ...ask, change: "7", head });
  say(!late.ok && late.unsure === true && !killed.ok && killed.unsure === true, "github: a server error or a stopped gh while arming is unsure, never a refusal");
  say([...calls, ...sent].every((argv) => argv.every((x) => x !== "--admin" && x !== "--force")), "github: no call passes --admin or a force flag");
  // a change over many repositories reads and readies its pull requests through this contract, by their address
  const url = "https://github.com/o/r/pull/9";
  const seen: string[][] = [];
  const by = githubAdapter({ gh: async (argv) => (seen.push(argv), { code: 0, stderr: "", stdout: JSON.stringify({ state: "CLOSED", isDraft: true, headRefOid: head, comments: [{ body: "not this way", createdAt: "2026-01-02" }], reviews: [{ body: "too big", submittedAt: "2026-01-01" }] }) }) });
  const view = await by.viewChange!({ url }), ready = await by.readyChange!({ url }), not = await by.readyChange!({ url: "--help" });
  say(view.ok && view.value.state === "closed" && view.value.draft && view.value.head === head && view.value.words.map((w) => w.body).join("|") === "not this way|too big", "github: a change read by its address says its state, draft, head and what was written");
  say(ready.ok && !not.ok && JSON.stringify(seen) === JSON.stringify([["pr", "view", url, "--json", "state,isDraft,headRefOid,comments,reviews"], ["pr", "ready", url]]), "github: ready is gh's own, and only for a pull request address");
  // plant: take the loki mark filter out of lastWords, or read the pull request with gh outside the adapter
  const bin = mkdtempSync(join(tmpdir(), "gh-"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho '{"state":"CLOSED","isDraft":false,"headRefOid":"","comments":[{"body":"owner says no","createdAt":"1"},{"body":"<!-- loki:loki-wide --> ours","createdAt":"2"}],"reviews":[]}'\n`, { mode: 0o755 });
  const { closedWords } = await import("../../../loki-ts/src/wide/local_deps.ts");
  const path = process.env["PATH"];
  process.env["PATH"] = `${bin}:${path}`; // the spawn finds gh on the path of this process
  const said = await closedWords(url);
  process.env["PATH"] = path;
  say(said === "owner says no", "wide: the owner's last words on a closed pull request are read through the code host, and Loki's own are passed over");
  rmSync(bin, { recursive: true, force: true });
}
console.log(out.join("\n"));
