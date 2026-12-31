import "./home-guard.ts";
// A fake GitHub API for tests/min/github-app.sh (new file: no fixture serves the GitHub REST API). Serves only what packages/github-app calls, under
// /api/v3 (a GitHub Enterprise Server layout), keeps repository state in memory and logs every request as one JSON line, so the test can prove what the
// service wrote and what it never touched. It checks the App's JWT on /app routes and an installation token on the rest. A page holds 2 items so every
// list paginates through a Link header.
// Usage: bun github-app-fake.ts <port file> <request log file>      GET /__state returns every repository as the service left it.
import { appendFileSync, writeFileSync } from "node:fs";
import { randomInt } from "node:crypto";

const [portFile, logFile] = [process.argv[2]!, process.argv[3]!];
const PAGE = 2, BRANCH = "loki/add-verify", FILE = ".github/workflows/loki-verify.yml";
interface Repo { id: number; owner: string; ownerId: number; name: string; installation: number; default_branch: string; archived?: boolean; disabled?: boolean; fork?: boolean; empty?: boolean; hasFile?: boolean; deny?: "contents" | "workflows" | "pull_requests"; branch: boolean; prs: Array<{ number: number; state: string; merged?: boolean; title?: string; body?: string }>; raceBranch?: boolean; raceSeen?: boolean; boomPr?: boolean; ambigPr?: boolean; ambigRef?: boolean; written: Array<{ branch: string; content: string }>; deleted: number; created: number }
const repos = new Map<string, Repo>();
const ownerIds = new Map<string, number>();
let repoId = randomInt(10_000_000, 50_000_000);
let ownerId = randomInt(60_000_000, 100_000_000);
const ownerNumber = (owner: string): number => {
  if (!ownerIds.has(owner)) ownerIds.set(owner, ++ownerId);
  return ownerIds.get(owner)!;
};
const add = (installation: number, owner: string, name: string, f: Partial<Repo> = {}): void => {
  repos.set(`${owner}/${name}`, { id: ++repoId, owner, ownerId: ownerNumber(owner), name, installation, default_branch: "main", branch: false, prs: [], written: [], deleted: 0, created: 0, ...f });
};
// installation 11: every skip rule once, two fresh repositories, the two failure paths, five more so "all" paginates
add(11, "acme", "fresh"); add(11, "acme", "fresh2");
add(11, "acme", "hasfile", { hasFile: true }); add(11, "acme", "hasbranch", { branch: true });
add(11, "acme", "closedpr", { prs: [{ number: 7, state: "closed" }] }); add(11, "acme", "openpr", { prs: [{ number: 8, state: "open" }] });
add(11, "acme", "archived", { archived: true }); add(11, "acme", "disabled", { disabled: true }); add(11, "acme", "fork", { fork: true }); add(11, "acme", "empty", { empty: true });
add(11, "acme", "race", { raceBranch: true }); add(11, "acme", "boom", { boomPr: true });
for (const n of ["p1", "p2", "p3", "p4", "p5"]) add(11, "acme", n);
// installation 44 (not in the startup list): the two "created, but the answer was a 502" cases
add(44, "ambig", "ambigpr", { ambigPr: true }); add(44, "ambig", "ambigref", { ambigRef: true });
add(22, "other", "late"); add(33, "frozen", "never");
let listed: number[] = []; // GET /__list?ids=11,22 sets which installations GET /app/installations returns (none at first, so the first service start has no startup pass work)
const installations: { id: number; suspended_at: string | null; generation?: number; revoked?: boolean; account?: { login: string; id: number } }[] = [{ id: 11, suspended_at: null }, { id: 22, suspended_at: null }, { id: 33, suspended_at: "2026-01-01T00:00:00Z" }, { id: 44, suspended_at: null }];
const enterprise = process.env.LOKI_ENTERPRISE_SIMULATION === "1";
const enterpriseOrigin = "https://github.enterprise.test";
if (enterprise) {
  const cases: Partial<Repo>[] = [{}, { deny: "contents" }, { deny: "workflows" }, { deny: "pull_requests" },
    { archived: true }, { disabled: true }, { fork: true }, { hasFile: true }];
  for (let i = 1; i <= 24; i++) {
    const owner = `enterprise-${String(i).padStart(2, "0")}`;
    installations.push({ id: 1000 + i, generation: 1, suspended_at: null, account: { login: owner, id: ownerNumber(owner) } });
    for (let n = 1; n <= (i <= 12 ? 13 : 12); n++) {
      add(1000 + i, owner, `repo-${String(n).padStart(3, "0")}`, {
        default_branch: i % 4 === 0 ? "trunk" : "main", ...cases[n - 1],
      });
    }
  }
}
const tokenFor = (id: number, generation?: number): string => `ghs_fake${String(id).padStart(24, "0")}${String(generation ?? 0).padStart(6, "0")}`;
const sha = (r: Repo): string => `sha-${r.name}-main`;
const repoJson = (r: Repo) => ({ id: r.id, owner: { login: r.owner, id: r.ownerId }, full_name: `${r.owner}/${r.name}`, default_branch: r.default_branch, archived: !!r.archived, disabled: !!r.disabled, fork: !!r.fork });

const log = (o: Record<string, unknown>): void => appendFileSync(logFile, `${JSON.stringify(o)}\n`);
const json = (data: unknown, status = 200, headers: Record<string, string> = {}): Response => Response.json(data, { status, headers: { "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600), ...headers } });
const notFound = (): Response => json({ message: "Not Found" }, 404);

function paged(req: URL, all: unknown[], wrap: (items: unknown[]) => unknown, origin: string): Response {
  const page = Math.max(1, Number(req.searchParams.get("page") ?? 1)), start = (page - 1) * PAGE, items = all.slice(start, start + PAGE);
  const headers: Record<string, string> = {};
  if (start + PAGE < all.length) { const next = new URL(req.pathname + req.search, origin); next.searchParams.set("page", String(page + 1)); next.searchParams.set("per_page", String(PAGE)); headers["link"] = `<${next.href}>; rel="next"`; }
  return json(wrap(items), 200, headers);
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url), path = decodeURIComponent(url.pathname), m = request.method;
    const auth = request.headers.get("authorization") ?? "", cred = auth.split(/\s+/).pop() ?? "";
    let body: Record<string, unknown> = {};
    if (m === "POST" || m === "PUT") { try { body = (await request.json()) as Record<string, unknown>; } catch { body = {}; } }
    const origin = enterprise && request.headers.get("x-fixture-origin") === enterpriseOrigin ? enterpriseOrigin : url.origin;
    log({ m, p: path, q: url.search.replace(/^\?/, ""), ...(origin === enterpriseOrigin ? { origin } : {}), ...(m === "PUT" || m === "POST" ? { branch: body["branch"] ?? body["ref"], head: body["head"], base: body["base"] } : {}) });
    if (path === "/__state") return json([...repos.values()].map((r) => ({ ...r, written: r.written })));
    if (path === "/__list") { listed = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean).map(Number); return json({ listed }); }
    if (enterprise && m === "POST" && path === "/__enterprise") {
      const action = body.action;
      const repo = typeof body.repo === "string" && body.repo.startsWith("enterprise-") ? repos.get(body.repo) : undefined;
      if (action === "grant_workflow_write") {
        if (repo?.deny !== "workflows") return notFound();
        delete repo.deny;
        return json({ updated: true });
      }
      if (action === "close" || action === "merge") {
        const pr = repo?.prs.find(x => x.state === "open");
        if (!repo || !pr) return notFound();
        pr.state = "closed";
        pr.merged = action === "merge";
        repo.hasFile = pr.merged;
        repo.branch = false;
        return json({ transitioned: true });
      }
      const item = installations.find(i => i.id === body.installation && i.generation !== undefined);
      if (!item) return notFound();
      if (action === "revoke") item.revoked = true;
      else if (action === "refresh") { item.revoked = false; item.generation = (item.generation ?? 0) + 1; }
      else return notFound();
      return json({ updated: true });
    }
    if (!path.startsWith("/api/v3/")) return notFound();
    const p = path.slice("/api/v3".length);
    if (p.startsWith("/app-manifests/") && m === "POST") return json({ id: 4242, slug: "loki-verify-test", pem: "-----BEGIN RSA PRIVATE KEY-----\nFAKEKEYBODYFAKEKEYBODY\n-----END RSA PRIVATE KEY-----\n", webhook_secret: "whsec-fake-0123456789", html_url: `${url.origin}/github-apps/loki-verify-test`, client_secret: "cs-fake-should-never-be-stored" }, 201);
    const isJwt = cred.startsWith("eyJ");
    if (p === "/app" && m === "GET") return isJwt ? json({ slug: "loki-verify-test", html_url: `${url.origin}/github-apps/loki-verify-test` }) : json({ message: "Bad credentials" }, 401);
    if (p === "/app/installations" && m === "GET") return isJwt ? paged(url, installations.filter((i) => listed.includes(i.id) && !i.revoked), (items) => {
      if (origin === enterpriseOrigin) log({ m: "EVIDENCE", p: path, origin, installations: items });
      return items;
    }, origin) : json({ message: "Bad credentials" }, 401);
    const tok = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p);
    if (tok && m === "POST") {
      const owner = installations.find(i => i.id === Number(tok[1]));
      if (!isJwt) return json({ message: "Bad credentials" }, 401);
      if (!owner || owner.revoked) return notFound();
      return json({ token: tokenFor(owner.id, owner.generation), expires_at: new Date(Date.now() + 3_000_000).toISOString() }, 201);
    }
    const inst = installations.find(i => !i.revoked && tokenFor(i.id, i.generation) === cred)?.id;
    if (inst === undefined) return json({ message: "Bad credentials" }, 401);
    if (p === "/installation/repositories" && m === "GET") {
      const mine = [...repos.values()].filter((r) => r.installation === inst);
      return paged(url, mine.map(repoJson), (items) => {
        if (origin === enterpriseOrigin) log({ m: "EVIDENCE", p: path, origin, installation: inst, repositories: items });
        return { total_count: mine.length, repositories: items };
      }, origin);
    }
    const rm = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p);
    if (!rm) return notFound();
    const r = repos.get(`${rm[1]}/${rm[2]}`), rest = rm[3] ?? "";
    if (!r || r.installation !== inst) return notFound();
    if ((r.deny === "contents" && m === "POST" && rest === "/git/refs") ||
        (r.deny === "workflows" && m === "PUT" && rest === `/contents/${FILE}`) ||
        (r.deny === "pull_requests" && m === "POST" && rest === "/pulls")) {
      return json({ message: "Resource not accessible by integration" }, 403);
    }
    if (rest === "" && m === "GET") {
      const info = repoJson(r);
      if (origin === enterpriseOrigin) log({ m: "EVIDENCE", p: path, origin, installation: inst, repository: info });
      return json(info);
    }
    if (rest === "/pulls" && m === "GET") return url.searchParams.get("head") === `${r.owner}:${BRANCH}` ? json(r.prs.filter((x) => { const st = url.searchParams.get("state") ?? "open"; return st === "all" || st === x.state; })) : json([]);
    if (rest === "/pulls" && m === "POST") {
      if (r.boomPr) return json({ message: "Validation Failed" }, 422);
      if (body["head"] !== BRANCH || body["base"] !== r.default_branch) return json({ message: "bad head or base" }, 422);
      const n = 100 + r.prs.length + 1; r.prs.push({ number: n, state: "open", title: String(body["title"]), body: String(body["body"]) }); if (r.ambigPr) return json({ message: "Bad Gateway" }, 502); // created, answer lost
      return json({ number: n }, 201);
    }
    const br = /^\/branches\/(.+)$/.exec(rest);
    if (br && m === "GET") return r.empty || br[1] !== r.default_branch ? json({ message: "Branch not found" }, 404) : json({ commit: { sha: sha(r) } });
    if (rest === `/contents/${FILE}` && m === "GET") return r.hasFile && url.searchParams.get("ref") === r.default_branch ? json({ type: "file", path: FILE }) : notFound();
    if (rest === `/contents/${FILE}` && m === "PUT") {
      if (body["branch"] !== BRANCH || !r.branch) return json({ message: "branch must be the Loki branch" }, 422);
      r.written.push({ branch: String(body["branch"]), content: Buffer.from(String(body["content"]), "base64").toString("utf8") }); return json({ content: { path: FILE } }, 201);
    }
    if (rest === `/git/ref/heads/${BRANCH}` && m === "GET") return r.raceBranch && r.raceSeen ? json({ ref: `refs/heads/${BRANCH}`, object: { sha: "someone-elses-sha" } }) : r.branch && !r.raceBranch ? json({ ref: `refs/heads/${BRANCH}`, object: { sha: sha(r) } }) : notFound();
    if (rest === "/git/refs" && m === "POST") {
      if (body["ref"] !== `refs/heads/${BRANCH}`) return json({ message: "only the Loki branch may be created" }, 422);
      if (r.raceBranch) r.raceSeen = true;
      if (r.branch || r.raceBranch) return json({ message: "Reference already exists" }, 422);
      if (body["sha"] !== sha(r)) return json({ message: "Object does not exist" }, 422);
      r.branch = true; r.created++;
      if (r.ambigRef) return json({ message: "Bad Gateway" }, 502); // created, answer lost
      return json({ ref: body["ref"] }, 201);
    }
    if (rest === `/git/refs/heads/${BRANCH}` && m === "DELETE") { r.branch = false; r.deleted++; for (const x of r.prs) if (x.state === "open" && x.number >= 100) x.state = "closed"; /* GitHub closes a pull request whose head branch is deleted */ return new Response(null, { status: 204 }); }
    return json({ message: `fake: no route for ${m} ${rest}` }, 404);
  },
});
writeFileSync(portFile, String(server.port));
