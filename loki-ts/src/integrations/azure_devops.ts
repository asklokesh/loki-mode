// The Azure DevOps code host (adapter.ts SourceControlAdapter): Azure Repos at dev.azure.com or <organisation>.visualstudio.com, or a company's own Azure DevOps
// Server once its host is named for the system (host_names.ts). New file: it is the one place that knows Azure DevOps' own answers; what every REST host shares
// is restHost in git_plain.ts. The key (a personal access token) is read from LOKI_AZURE_DEVOPS_TOKEN only and goes to the host of the remote; for Microsoft's
// two ssh hosts, which serve no API, it goes to dev.azure.com. A pull request is a "change"; a draft is Azure DevOps' own isDraft field.
import type { AdapterResult, SourceControlAdapter } from "./adapter.ts";
import { hostText, restHost, sameSecret } from "./git_plain.ts";
import type { RestChange, RestDialect, RestThreads, Wire } from "./git_plain.ts";
import { remoteAddress } from "./host_names.ts";
import type { PullFacts, PullReads } from "./pull_reader.ts";

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): J[] => (Array.isArray(v) ? v.map(obj) : []);
const unreadable = (): { ok: false; reason: string; retryable: true; unsure: true } => ({ ok: false, reason: "Azure DevOps returned an answer Loki could not read", retryable: true, unsure: true });

const API = "7.1";
/** The title mark that carries "draft" from restHost to create and refresh, which turn it into isDraft. It never reaches Azure DevOps. */
const DRAFT_MARK = "[draft] ";
/** Azure DevOps holds no longer a description or title than these. */
const BODY_MAX = 4000, TITLE_MAX = 400;
const CUT = "\n\n(Cut here: Azure DevOps holds at most 4000 characters in a description.)";
const description = (s: string): string => (s.length <= BODY_MAX ? s : s.slice(0, BODY_MAX - CUT.length) + CUT);

// One path segment as a remote writes it. A segment that reads as "." or "..", plain or percent-written, is refused: it would move the API path.
const SEG = "(?!(?:\\.|%2[Ee]){1,2}(?:/|$))(?:[A-Za-z0-9_.()~!'-]|%[0-9A-Fa-f]{2})+";
/** v3/org/project/repo (ssh), or [collection segments/]project/_git/repo (https and Azure DevOps Server). */
const SLUG = new RegExp(`^(?:v3/${SEG}/${SEG}/${SEG}|(?:${SEG}/){0,3}_git/${SEG})$`);
const SSH_HOSTS = new Set(["ssh.dev.azure.com", "vs-ssh.visualstudio.com"]);
const CLOUD = /^(?:dev\.azure\.com|ssh\.dev\.azure\.com|[a-z0-9][a-z0-9-]*\.visualstudio\.com)$/;

/** collection: what stands before the project in an API path ("" when the host name carries the organisation). base: only dev.azure.com needs it, where a
 *  repository named like its project may leave the project out. */
function parts(slug: string, base = ""): { collection: string; project: string; repo: string } {
  const s = slug.split("/");
  if (s[0] === "v3" && s.length === 4) return { collection: s[1]!, project: s[2]!, repo: s[3]! };
  const repo = s.at(-1)!, before = s.slice(0, -2);
  if (before.length === 1 && /\/\/dev\.azure\.com$/.test(base)) return { collection: before[0]!, project: repo, repo };
  return { collection: before.slice(0, -1).join("/"), project: before.at(-1) ?? repo, repo };
}
const under = (...s: string[]): string => s.filter((x) => x !== "").map((x) => `/${x}`).join("");
/** The web address of Azure DevOps for a remote's base address: the ssh hosts serve no web pages. */
const webBase = (base: string): string => { const u = new URL(base); return SSH_HOSTS.has(u.host) ? "https://dev.azure.com" : base; };

/** What restHost asks for, as Azure DevOps takes it: the API host for an ssh remote, the project of a short dev.azure.com address, the api-version every call
 *  needs, and a refused key (Azure DevOps answers it with a 203 sign-in page) read as 401. */
function wire(f: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    if (SSH_HOSTS.has(u.host)) { u.protocol = "https:"; u.host = "dev.azure.com"; }
    if (u.host === "dev.azure.com") u.pathname = u.pathname.replace(/^\/([^/]+)\/_apis\/git\/repositories\/([^/]+)/, "/$1/$2/_apis/git/repositories/$2");
    if (!u.searchParams.has("api-version")) u.searchParams.set("api-version", API);
    const res = await f(u.toString(), init);
    return res.status === 203 ? new Response("", { status: 401 }) : res;
  }) as typeof fetch;
}

/** A list Azure DevOps pages with $top and $skip. */
async function pages(read: Wire["get"], path: string): Promise<AdapterResult<J[]>> {
  const all: J[] = [];
  for (let n = 0; ; n += 100) {
    const r = await read(`${path}${path.includes("?") ? "&" : "?"}$top=100&$skip=${n}`);
    if (!r.ok) return r;
    const v = obj(r.json)["value"];
    if (!Array.isArray(v)) return unreadable();
    all.push(...arr(v));
    if (v.length < 100) return { ok: true, value: all };
  }
}
async function values(w: Wire, path: string): Promise<AdapterResult<J[]>> {
  const r = await w.get(path); if (!r.ok) return r;
  const v = obj(r.json)["value"];
  return Array.isArray(v) ? { ok: true, value: arr(v) } : unreadable();
}

const num = (j: J): string | null => (Number.isInteger(j["pullRequestId"]) ? String(j["pullRequestId"]) : null);
const branchOf = (ref: unknown): string => hostText(ref, 300).replace(/^refs\/heads\//, "");
const commit = (v: unknown): string | null => { const id = obj(v)["commitId"]; return typeof id === "string" && /^[0-9a-f]{40}$/.test(id) ? id : null; };
const person = (v: unknown): string => hostText(obj(v)["uniqueName"], 100) || hostText(obj(v)["displayName"], 100);
const pull = (w: Wire, id: string): ReturnType<Wire["get"]> => w.get(`/pullrequests/${id}`);

// Comments live in threads: https://learn.microsoft.com/rest/api/azure/devops/git/pull-request-threads
const threadsOf = (id: string): string => `/pullRequests/${id}/threads`;
const written = (t: J): J[] => (t["isDeleted"] === true ? [] : arr(t["comments"]).filter((c) => c["isDeleted"] !== true && c["commentType"] !== "system"));
const done = (r: Awaited<ReturnType<Wire["send"]>>): AdapterResult => (r.ok ? { ok: true, value: undefined } : r);
const said = (content: string): J => ({ parentCommentId: 0, content, commentType: 1 });

const threads: RestThreads = {
  // GET {collection}/_apis/connectionData: the account of the key.
  async me(w) {
    const r = await w.top(`${under(parts(w.slug, w.base).collection)}/_apis/connectionData?api-version=${API}-preview`); if (!r.ok) return r;
    const id = obj(obj(r.json)["authenticatedUser"])["id"];
    return typeof id === "string" && id ? { ok: true, value: id } : unreadable();
  },
  async list(w, id) {
    const r = await values(w, threadsOf(id)); if (!r.ok) return r;
    return { ok: true, value: r.value.flatMap((t) => {
      const notes = written(t), status = t["status"];
      if (!notes.length) return [];
      return [{ id: String(t["id"]), resolved: status !== "active" && status !== "pending", notes: notes.map((n) => ({ body: hostText(n["content"], 200_000), by: hostText(obj(n["author"])["id"], 255) })) }];
    }) };
  },
  async placer(w, id, head) {
    const r = await values(w, `/pullRequests/${id}/iterations`); if (!r.ok) return r;
    // A thread is placed on the latest iteration, so that one must be of this head.
    if (commit(r.value.at(-1)?.["sourceRefCommit"]) !== head) return { ok: false, reason: "the latest iteration of the pull request is not of this commit", retryable: true };
    return { ok: true, value: async (row) => {
      const at = { line: Math.trunc(row.line), offset: 1 };
      const made = await w.send("POST", threadsOf(id), { comments: [said(row.text)], status: "active", threadContext: { filePath: `/${row.path}`, rightFileStart: at, rightFileEnd: at } });
      return !made.ok && made.status === 400 ? { ok: false, reason: "the code host refused this line", retryable: false } : done(made);
    } };
  },
  async reply(w, id, thread, body) { return done(await w.send("POST", `${threadsOf(id)}/${encodeURIComponent(thread)}/comments`, { ...said(body), parentCommentId: 1 })); },
  async resolve(w, id, thread) { return done(await w.send("PATCH", `${threadsOf(id)}/${encodeURIComponent(thread)}`, { status: "fixed" })); },
};

type Check = "green" | "pending" | "red";
const statusName = (s: J): string => `${hostText(obj(s["context"])["genre"], 200)}/${hostText(obj(s["context"])["name"], 200)}`;
/** The newest status of each name. */
function newest(rows: J[]): J[] {
  const by = new Map<string, J>();
  for (const s of rows) { const k = statusName(s), had = by.get(k); if (!had || Number(s["id"]) > Number(had["id"])) by.set(k, s); }
  return [...by.values()];
}
/** A status as a check; null when it says nothing. Loki's own receipt never counts as a passing check; a failed one still counts. */
function statusCheck(s: J): Check | null {
  const state = s["state"];
  if (state === "notApplicable") return null;
  if (state === "failed" || state === "error") return "red";
  if (state !== "succeeded") return "pending";
  return statusName(s) === "loki/receipt" ? null : "green";
}

const CLOSED_STATES = new Set(["closed", "done", "completed", "removed"]);
const OPEN_STATES = new Set(["new", "active", "proposed", "to do", "doing", "approved", "committed", "in progress", "resolved", "open"]);
const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " ", "&amp;": "&" };
/** A work item field holds HTML; its words, as plain data. */
const plain = (v: unknown): string => hostText(v, 400_000).replace(/<(?:br|\/p|\/div|\/li|\/h\d|\/tr)\b[^>]*>/gi, "\n").replace(/<[^<>]*>/g, "").replace(/&(?:lt|gt|quot|#39|nbsp|amp);/g, (e) => ENTITIES[e]!).trim();
const safeDecode = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };

/** What verify-pr reads about one pull request (pull_reader.ts). Only GETs. */
async function pullFacts(w: Wire, id: string): Promise<AdapterResult<PullFacts>> {
  const r = await pull(w, id); if (!r.ok) return r;
  const j = obj(r.json), s = j["status"], head = commit(j["lastMergeSourceCommit"]), target = branchOf(j["targetRefName"]);
  if ((s !== "active" && s !== "completed" && s !== "abandoned") || !head || !target) return unreadable();
  const web = webBase(w.base), from = hostText(obj(obj(j["forkSource"])["repository"])["remoteUrl"], 2000);
  if (from) {
    const there = remoteAddress(from)?.host, here = new URL(web).host; // Microsoft's own host names are one service
    if (!there || (there !== here && !(CLOUD.test(there) && CLOUD.test(here)))) return { ok: false, reason: "the pull request comes from a repository on another host, so it was not judged", retryable: false };
  }
  // the branch itself: the commit the pull request recorded for its target may be old. The filter matches by prefix, so the name is compared.
  const refs = await values(w, `/refs?filter=${encodeURIComponent(`heads/${target}`)}`); if (!refs.ok) return refs;
  const targetSha = refs.value.find((x) => x["name"] === `refs/heads/${target}`)?.["objectId"];
  if (typeof targetSha !== "string" || !/^[0-9a-f]{40}$/.test(targetSha)) return { ok: false, reason: "Azure DevOps did not give the commit of the target branch", retryable: true };
  const repo = await w.get(""), main = repo.ok ? branchOf(obj(repo.json)["defaultBranch"]) : "";
  const at = parts(w.slug, w.base);
  return { ok: true, value: { state: s === "active" ? "open" : s === "completed" ? "merged" : "closed", headSha: head, targetBranch: target, targetSha, defaultBranch: main || null, author: person(j["createdBy"]) || null, cloneUrl: `${web}${under(at.collection, at.project)}/_git/${at.repo}` } };
}

const azure: RestDialect = {
  threads, pull: pullFacts,
  system: "azure-devops", title: "Azure DevOps", tokenName: "LOKI_AZURE_DEVOPS_TOKEN", pushUser: "loki", draftPrefix: DRAFT_MARK, slugOk: SLUG,
  ownsHost: (host) => CLOUD.test(host),
  headers: (token) => ({ authorization: `Basic ${Buffer.from(`:${token}`).toString("base64")}`, "x-tfs-fedauthredirect": "Suppress" }),
  root: (slug) => { const p = parts(slug); return `${under(p.collection, p.project)}/_apis/git/repositories/${p.repo}`; },
  changeUrl: (base, slug, id) => { const p = parts(slug, base); return `${webBase(base)}${under(p.collection, p.project)}/_git/${p.repo}/pullrequest/${id}`; },
  async probe(base, f) {
    const r = await f(`${base}/_apis/connectionData?api-version=${API}-preview`, { redirect: "manual", headers: { accept: "application/json" } });
    if (r.status === 401) return r.headers.has("x-tfs-processid");
    const j = obj(await r.json().catch(() => null));
    return r.status === 200 && typeof j["instanceId"] === "string" && j["authenticatedUser"] !== undefined;
  },
  async defaultBranch(w) { const r = await w.get(""); if (!r.ok) return r; const b = branchOf(obj(r.json)["defaultBranch"]); return b ? { ok: true, value: b } : unreadable(); },
  async find(w, branch) {
    const r = await pages(w.get, `/pullrequests?searchCriteria.status=active&searchCriteria.sourceRefName=${encodeURIComponent(`refs/heads/${branch}`)}`); if (!r.ok) return r;
    // A pull request from a fork may carry the same branch name; it is not this branch's.
    const m = r.value.find((x) => num(x) !== null && !x["forkSource"] && branchOf(x["sourceRefName"]) === branch);
    return { ok: true, value: m ? { id: num(m)!, head: commit(m["lastMergeSourceCommit"]) } : null };
  },
  async create(w, a) {
    const draft = a.title.startsWith(DRAFT_MARK), title = draft ? a.title.slice(DRAFT_MARK.length) : a.title;
    const r = await w.send("POST", "/pullrequests", { sourceRefName: `refs/heads/${a.branch}`, targetRefName: `refs/heads/${a.base}`, title: title.slice(0, TITLE_MAX), description: description(a.body), isDraft: draft });
    if (!r.ok) return r;
    const id = num(obj(r.json)); return id ? { ok: true, value: { id, head: null } as RestChange } : unreadable();
  },
  async refresh(w, id, a) {
    const title = a.title?.startsWith(DRAFT_MARK) ? a.title.slice(DRAFT_MARK.length) : a.title;
    return done(await w.send("PATCH", `/pullrequests/${id}`, { description: description(a.body), ...(title === undefined ? {} : { title: title.slice(0, TITLE_MAX) }), ...(a.ready ? { isDraft: false } : {}) }));
  },
  async comments(w, id) { const r = await values(w, threadsOf(id)); return r.ok ? { ok: true, value: r.value.flatMap((t) => written(t).map((c) => hostText(c["content"], 200_000))) } : r; },
  async post(w, id, body) { return done(await w.send("POST", threadsOf(id), { comments: [said(body)] })); },
  async status(w, sha, state, text) {
    return done(await w.send("POST", `/commits/${sha}/statuses`, { state: state === "success" ? "succeeded" : "failed", description: text, context: { genre: "loki", name: "receipt" } }));
  },
  // The checks of a change are its build and status policies, the statuses on the pull request and the statuses on its head commit.
  async checks(w, id) {
    const p = await pull(w, id); if (!p.ok) return p;
    const head = commit(obj(p.json)["lastMergeSourceCommit"]), project = obj(obj(obj(p.json)["repository"])["project"])["id"];
    if (!head || typeof project !== "string" || !/^[0-9A-Fa-f-]{36}$/.test(project)) return unreadable();
    const at = parts(w.slug, w.base);
    const policies = await pages((path) => w.top(path), `${under(at.collection, at.project)}/_apis/policy/evaluations?artifactId=${encodeURIComponent(`vstfs:///CodeReview/CodeReviewId/${project}/${id}`)}&api-version=${API}-preview.1`);
    if (!policies.ok) return policies;
    const iterations = await values(w, `/pullRequests/${id}/iterations`); if (!iterations.ok) return iterations;
    const onChange = await values(w, `/pullRequests/${id}/statuses`); if (!onChange.ok) return onChange;
    const onHead = await pages(w.get, `/commits/${head}/statuses`); if (!onHead.ok) return onHead;
    const found: Check[] = [];
    for (const e of policies.value) {
      const kind = obj(obj(e["configuration"])["type"])["displayName"], s = e["status"];
      if ((kind !== "Build" && kind !== "Status") || s === "notApplicable") continue;
      // An expired evaluation is of an earlier head, so it cannot describe this one.
      found.push(obj(e["context"])["isExpired"] === true ? "pending" : s === "approved" ? "green" : s === "rejected" || s === "broken" ? "red" : "pending");
    }
    const latest = iterations.value.at(-1), current = commit(latest?.["sourceRefCommit"]) === head ? latest?.["id"] : undefined;
    for (const s of newest(onChange.value)) {
      const c = statusCheck(s);
      // A pass that does not name the iteration of this head may be of an earlier one.
      if (c) found.push(c === "green" && (current === undefined || s["iterationId"] !== current) ? "pending" : c);
    }
    for (const s of newest(onHead.value)) { const c = statusCheck(s); if (c) found.push(c); }
    return { ok: true, value: { state: found.includes("red") ? "red" : found.includes("pending") ? "pending" : found.length ? "green" : "none" } };
  },
  // A vote of 10 or 5 approves; -5 (waiting for the author) and -10 ask for changes. A group's vote repeats a member's, so it is left out.
  async reviews(w, id) {
    const p = await pull(w, id); if (!p.ok) return p;
    const reviewers = obj(p.json)["reviewers"]; if (!Array.isArray(reviewers)) return unreadable();
    const t = await values(w, threadsOf(id)); if (!t.ok) return t;
    const votes = arr(reviewers).filter((r) => r["isContainer"] !== true && typeof r["vote"] === "number" && r["vote"] !== 0).map((r) => ({ by: person(r), state: (r["vote"] as number) > 0 ? "approved" as const : "changes" as const, body: "" }));
    const comments = t.value.flatMap((x) => written(x).map((c) => ({ by: person(c["author"]), state: "comment" as const, body: hostText(c["content"], 20_000) })));
    return { ok: true, value: [...votes, ...comments] };
  },
  async merge(w, id) {
    const r = await pull(w, id); if (!r.ok) return r;
    const j = obj(r.json), s = j["status"];
    if (s !== "active" && s !== "completed" && s !== "abandoned") return { ok: false, reason: "Azure DevOps gave a state Loki does not know", retryable: false, unsure: true };
    const merged = s === "completed";
    return { ok: true, value: {
      state: merged ? "merged" : s === "abandoned" ? "closed" : "open",
      head: commit(j["lastMergeSourceCommit"]),
      merge_commit: merged ? commit(j["lastMergeCommit"]) : null,
      merged_by: merged ? person(j["closedBy"]) || null : null,
      base: branchOf(j["targetRefName"]) || null,
    } };
  },
  async list(w) {
    const r = await pages(w.get, "/pullrequests?searchCriteria.status=active"); if (!r.ok) return r;
    return { ok: true, value: r.value.filter((x) => num(x) !== null && typeof x["sourceRefName"] === "string").map((x) => ({ change: num(x)!, title: hostText(x["title"], 500), head: branchOf(x["sourceRefName"]), draft: x["isDraft"] === true, fork: !!x["forkSource"] })) };
  },
  // An issue here is a work item of the repository's project.
  async issue(w, n) {
    const at = parts(w.slug, w.base);
    const r = await w.top(`${under(at.collection, at.project)}/_apis/wit/workitems/${n}`); if (!r.ok) return r;
    const f = obj(obj(r.json)["fields"]), title = f["System.Title"], state = f["System.State"];
    if (typeof title !== "string" || typeof state !== "string") return unreadable();
    if (hostText(f["System.TeamProject"], 300).toLowerCase() !== safeDecode(at.project).toLowerCase()) return { ok: false, reason: "this work item is not in the project of the repository", retryable: false };
    const s = state.toLowerCase();
    return { ok: true, value: { title, body: plain(f["System.Description"] ?? f["Microsoft.VSTS.TCM.ReproSteps"]), state: CLOSED_STATES.has(s) ? "closed" : OPEN_STATES.has(s) ? "open" : state } };
  },
  // Service hooks sign nothing: the sender is proven by the password of the hook's basic authentication being the shared secret.
  proven(h, _body, secret) {
    const b = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(h["authorization"] ?? "")?.[1];
    if (!b) return false;
    const pair = Buffer.from(b, "base64").toString("utf8"), i = pair.indexOf(":");
    return i >= 0 && sameSecret(pair.slice(i + 1), secret);
  },
  read(_h, body) {
    let j: J = {}; try { j = obj(JSON.parse(body)); } catch { /* proven, but the body is not an object */ }
    const res = obj(j["resource"]), n = res["pullRequestId"] ?? obj(res["pullRequest"])["pullRequestId"];
    return { kind: typeof j["eventType"] === "string" ? j["eventType"] : "unknown", change: Number.isInteger(n) ? String(n) : null };
  },
};

export function azureDevopsAdapter(o: { fetchImpl?: typeof fetch } = {}): SourceControlAdapter & PullReads {
  return restHost(azure, { fetchImpl: wire(o.fetchImpl ?? (((u: string | URL | Request, i?: RequestInit) => fetch(u, i)) as typeof fetch)) });
}
