// The Bitbucket Cloud code host (adapter.ts SourceControlAdapter), REST 2.0: https://developer.atlassian.com/cloud/bitbucket/rest/. New file: it is the one place
// that knows Bitbucket's own answers; what every REST host shares is restHost in git_plain.ts. The key is read from LOKI_BITBUCKET_TOKEN only: a repository,
// project or workspace access token. A remote on bitbucket.org is asked at api.bitbucket.org. Bitbucket Data Center has another API and is refused before
// any call or push (a loopback address is let through for a local stand-in). A pull request is a "change".
import { secureUrl, signedBy, unsupported } from "./adapter.ts";
import type { AdapterResult, HostCan, SourceControlAdapter } from "./adapter.ts";
import { hostText, restHost } from "./git_plain.ts";
import type { RestChange, RestDialect, RestThreads, Wire } from "./git_plain.ts";
import { remoteAddress } from "./host_names.ts";
import type { PullFacts, PullReads } from "./pull_reader.ts";

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): J[] => (Array.isArray(v) ? v.map(obj) : []);
const unreadable = (): { ok: false; reason: string; retryable: true; unsure: true } => ({ ok: false, reason: "Bitbucket returned an answer Loki could not read", retryable: true, unsure: true });
const DRAFT = /^\s*(?:draft:|\[draft\]|\(draft\))\s*/i;
const FULL = /^[0-9a-f]{40}$/;
const num = (j: J): string | null => (Number.isInteger(j["id"]) ? String(j["id"]) : null);
const who = (u: unknown): string => hostText(obj(u)["nickname"], 100) || hostText(obj(u)["display_name"], 100);
const branchOf = (side: unknown): string => hostText(obj(obj(side)["branch"])["name"], 201);
const repoOf = (side: unknown): string => hostText(obj(obj(side)["repository"])["full_name"], 300).toLowerCase();

export const NOT_CLOUD = "Loki speaks to Bitbucket Cloud (bitbucket.org) only. Bitbucket Data Center has another API, so nothing was sent to it.";
export const NO_ISSUES = "Loki does not read issues on Bitbucket, so give the issue text itself.";

/** Every page of a list. The "next" address in an answer is never requested: only its page mark is read, and it is put on the path Loki already asked. */
async function pages(w: Wire, path: string): Promise<AdapterResult<J[]>> {
  const all: J[] = [], seen = new Set<string>();
  for (let page = ""; ; ) {
    const r = await w.get(`${path}${path.includes("?") ? "&" : "?"}pagelen=50${page ? `&page=${encodeURIComponent(page)}` : ""}`);
    if (!r.ok) return r;
    const j = obj(r.json), values = j["values"];
    if (!Array.isArray(values)) return unreadable();
    all.push(...arr(values));
    if (j["next"] === undefined || j["next"] === null) return { ok: true, value: all };
    let mark: string | null = null;
    try { mark = new URL(String(j["next"])).searchParams.get("page"); } catch { /* not an address */ }
    if (!mark || seen.has(mark)) return unreadable(); // a list that cannot be finished is not a whole list
    seen.add(mark); page = mark;
  }
}

/** A pull request names its commits in short form: the full id, or null when the host does not give one that starts the same. */
async function fullHash(w: Wire, short: unknown): Promise<string | null> {
  if (typeof short !== "string" || !/^[0-9a-f]{7,40}$/.test(short)) return null;
  if (FULL.test(short)) return short;
  const r = await w.get(`/commit/${short}`); if (!r.ok) return null;
  const h = obj(r.json)["hash"];
  return typeof h === "string" && FULL.test(h) && h.startsWith(short) ? h : null;
}

// Line threads are pull request comments with an inline position; a reply names its parent, and a thread is closed by resolving its first comment.
const comment = (id: string, thread: string): string => `/pullrequests/${id}/comments/${encodeURIComponent(thread)}`;
const done = (r: Awaited<ReturnType<Wire["send"]>>): AdapterResult => (r.ok ? { ok: true, value: undefined } : r);
const threads: RestThreads = {
  // GET /2.0/user: the account of the key, by its uuid.
  async me(w) { const r = await w.top("/2.0/user"); if (!r.ok) return r; const u = obj(r.json)["uuid"]; return typeof u === "string" && u ? { ok: true, value: u } : unreadable(); },
  async list(w, id) {
    const r = await pages(w, `/pullrequests/${id}/comments`); if (!r.ok) return r;
    const byId = new Map(r.value.map((c) => [c["id"], c]));
    const rootOf = (c: J): unknown => { const walked = new Set<unknown>(); let at = c; while (obj(at["parent"])["id"] !== undefined && !walked.has(at["id"])) { walked.add(at["id"]); const up = byId.get(obj(at["parent"])["id"]); if (!up) return undefined; at = up; } return at["id"]; };
    return { ok: true, value: r.value.filter((c) => c["parent"] === undefined && c["inline"] !== undefined && c["deleted"] !== true && num(c) !== null).map((root) => ({
      id: num(root)!, resolved: root["resolution"] !== undefined && root["resolution"] !== null,
      notes: r.value.filter((c) => c["deleted"] !== true && rootOf(c) === root["id"]).map((c) => ({ body: hostText(obj(c["content"])["raw"], 200_000), by: hostText(obj(c["user"])["uuid"], 255) })),
    })) };
  },
  async placer(w, id, head) {
    const r = await w.get(`/pullrequests/${id}`); if (!r.ok) return r;
    const at = obj(obj(obj(r.json)["source"])["commit"])["hash"];
    if (typeof at !== "string" || at.length < 7 || !head.startsWith(at)) return { ok: false, reason: "Bitbucket does not show this commit as the head of the pull request", retryable: true };
    // inline.to is a line of the new side of the diff.
    return { ok: true, value: async (row) => {
      const made = await w.send("POST", `/pullrequests/${id}/comments`, { content: { raw: row.text }, inline: { path: row.path, to: Math.trunc(row.line) } });
      return !made.ok && made.status === 400 ? { ok: false, reason: "the code host refused this line", retryable: false } : done(made);
    } };
  },
  async reply(w, id, thread, body) { return done(await w.send("POST", `/pullrequests/${id}/comments`, { content: { raw: body }, parent: { id: Number(thread) } })); },
  async resolve(w, id, thread) { return done(await w.send("POST", `${comment(id, thread)}/resolve`, {})); },
};

/** What verify-pr reads about one pull request (pull_reader.ts). Only GETs. */
async function pull(w: Wire, id: string): Promise<AdapterResult<PullFacts>> {
  const r = await w.get(`/pullrequests/${id}`); if (!r.ok) return r;
  const j = obj(r.json), s = j["state"], source = obj(j["source"]), target = branchOf(j["destination"]);
  if ((s !== "OPEN" && s !== "MERGED" && s !== "DECLINED" && s !== "SUPERSEDED") || !target) return unreadable();
  const from = hostText(obj(obj(obj(source["repository"])["links"])["html"])["href"], 2000);
  if (from && remoteAddress(from)?.host !== new URL(w.base).host) /* the base has no path, which remoteAddress needs */ return { ok: false, reason: "the pull request comes from a repository on another host, so it was not judged", retryable: false };
  const head = await fullHash(w, obj(source["commit"])["hash"]);
  if (!head) return { ok: false, reason: "Bitbucket did not give the full head commit of this pull request", retryable: true };
  // the branch itself: the commit the pull request recorded for its destination may be old
  const tip = await w.get(`/refs/branches/${target.split("/").map(encodeURIComponent).join("/")}`); if (!tip.ok) return tip;
  const targetSha = obj(obj(tip.json)["target"])["hash"];
  if (typeof targetSha !== "string" || !FULL.test(targetSha)) return unreadable();
  const repo = await w.get(""), main = repo.ok ? branchOfRepo(repo.json) : null;
  return { ok: true, value: { state: s === "OPEN" ? "open" : s === "MERGED" ? "merged" : "closed", headSha: head, targetBranch: target, targetSha, defaultBranch: main, author: who(j["author"]) || null, cloneUrl: `${w.base}/${w.slug}.git` } };
}
const branchOfRepo = (j: unknown): string | null => { const b = obj(obj(j)["mainbranch"])["name"]; return typeof b === "string" && b ? b : null; };

const bitbucket: RestDialect = {
  threads, pull,
  system: "bitbucket", title: "Bitbucket", tokenName: "LOKI_BITBUCKET_TOKEN", pushUser: "x-token-auth", draftPrefix: "Draft: ", slugOk: /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/,
  ownsHost: (host) => host === "bitbucket.org",
  headers: (token) => ({ authorization: `Bearer ${token}` }),
  root: (slug) => `/2.0/repositories/${slug}`,
  changeUrl: (base, slug, id) => `${base}/${slug}/pull-requests/${id}`,
  probe: async () => false,
  async defaultBranch(w) { const r = await w.get(""); if (!r.ok) return r; const b = branchOfRepo(r.json); return b ? { ok: true, value: b } : unreadable(); },
  async find(w, branch) {
    const r = await pages(w, `/pullrequests?q=${encodeURIComponent(`source.branch.name="${branch}" AND state="OPEN"`)}`); if (!r.ok) return r;
    // a pull request from a fork can carry the same branch name: only one from this repository is this run's
    const m = r.value.find((x) => num(x) !== null && branchOf(x["source"]) === branch && repoOf(x["source"]) === w.slug.toLowerCase());
    return { ok: true, value: m ? { id: num(m)!, head: null } : null };
  },
  async create(w, a) {
    const r = await w.send("POST", "/pullrequests", { title: a.title, description: a.body, source: { branch: { name: a.branch } }, destination: { branch: { name: a.base } }, draft: DRAFT.test(a.title) }); if (!r.ok) return r;
    const id = num(obj(r.json)); return id ? { ok: true, value: { id, head: null } as RestChange } : unreadable();
  },
  async refresh(w, id, a) {
    // PUT takes the title with every change and may drop reviewers it is not given, so both are read first.
    const c = await w.get(`/pullrequests/${id}`); if (!c.ok) return c;
    const now = obj(c.json), had = now["title"];
    let title = a.title ?? (typeof had === "string" ? had : undefined);
    if (title === undefined) return unreadable();
    if (a.ready) title = title.replace(DRAFT, "");
    const reviewers = arr(now["reviewers"]).flatMap((u) => (typeof u["uuid"] === "string" ? [{ uuid: u["uuid"] }] : []));
    return done(await w.send("PUT", `/pullrequests/${id}`, { title, description: a.body, reviewers, ...(a.ready ? { draft: false } : {}) }));
  },
  async comments(w, id) { const r = await pages(w, `/pullrequests/${id}/comments`); return r.ok ? { ok: true, value: r.value.filter((c) => c["deleted"] !== true).map((c) => hostText(obj(c["content"])["raw"], 200_000)) } : r; },
  async post(w, id, body) { return done(await w.send("POST", `/pullrequests/${id}/comments`, { content: { raw: body } })); },
  // A build status must carry a web address: the commit's own page.
  async status(w, sha, state, description) {
    return done(await w.send("POST", `/commit/${sha}/statuses/build`, { key: "loki/receipt", name: "loki/receipt", state: state === "success" ? "SUCCESSFUL" : "FAILED", description, url: `${w.base}/${w.slug}/commits/${sha}` }));
  },
  async checks(w, id) {
    const r = await w.get(`/pullrequests/${id}`); if (!r.ok) return r;
    const head = obj(obj(obj(r.json)["source"])["commit"])["hash"];
    if (typeof head !== "string" || !/^[0-9a-f]{7,40}$/.test(head)) return unreadable();
    const s = await pages(w, `/commit/${head}/statuses`); if (!s.ok) return s;
    const states = s.value.map((x) => ({ state: x["state"], ours: x["key"] === "loki/receipt" }));
    if (states.some((x) => x.state === "FAILED" || x.state === "STOPPED")) return { ok: true, value: { state: "red" } };
    if (states.some((x) => x.state !== "SUCCESSFUL")) return { ok: true, value: { state: "pending" } };
    // Loki's own receipt is not a check of the repository: alone it is no check at all.
    return { ok: true, value: { state: states.some((x) => !x.ours) ? "green" : "none" } };
  },
  async reviews(w, id) {
    const r = await w.get(`/pullrequests/${id}`); if (!r.ok) return r;
    const notes = await pages(w, `/pullrequests/${id}/comments?sort=created_on`); if (!notes.ok) return notes;
    const voted = arr(obj(r.json)["participants"]).flatMap((p): { by: string; state: "approved" | "changes"; body: string }[] => (p["approved"] === true ? [{ by: who(p["user"]), state: "approved", body: "" }] : p["state"] === "changes_requested" ? [{ by: who(p["user"]), state: "changes", body: "" }] : []));
    const said = notes.value.filter((c) => c["deleted"] !== true).map((c) => ({ by: who(c["user"]), state: "comment" as const, body: hostText(obj(c["content"])["raw"], 20_000) }));
    return { ok: true, value: [...voted, ...said] };
  },
  async merge(w, id) {
    const r = await w.get(`/pullrequests/${id}`); if (!r.ok) return r;
    const j = obj(r.json), s = j["state"];
    if (s !== "OPEN" && s !== "MERGED" && s !== "DECLINED" && s !== "SUPERSEDED") return { ok: false, reason: "Bitbucket gave a state Loki does not know", retryable: false, unsure: true };
    const merged = s === "MERGED";
    return { ok: true, value: {
      state: merged ? "merged" : s === "OPEN" ? "open" : "closed",
      head: await fullHash(w, obj(obj(j["source"])["commit"])["hash"]),
      merge_commit: merged ? await fullHash(w, obj(j["merge_commit"])["hash"]) : null,
      merged_by: merged ? who(j["closed_by"]) || null : null,
      base: branchOf(j["destination"]) || null,
    } };
  },
  async list(w) {
    const r = await pages(w, "/pullrequests?state=OPEN"); if (!r.ok) return r;
    return { ok: true, value: r.value.filter((x) => num(x) !== null && branchOf(x["source"])).map((x) => ({ change: num(x)!, title: hostText(x["title"], 500), head: branchOf(x["source"]), draft: x["draft"] === true || DRAFT.test(hostText(x["title"], 500)), fork: repoOf(x["source"]) !== w.slug.toLowerCase() })) };
  },
  issue: async () => unsupported(NO_ISSUES),
  // Bitbucket signs the body with the webhook's secret in x-hub-signature.
  proven: (h, body, secret) => signedBy({ "x-hub-signature-256": h["x-hub-signature"] ?? "" }, body, secret),
  read(h, body) {
    let j: J = {}; try { j = obj(JSON.parse(body)); } catch { /* proven, but the body is not an object */ }
    const n = obj(j["pullrequest"])["id"];
    return { kind: (h["x-event-key"] ?? "unknown").replace(":", "."), change: Number.isInteger(n) ? String(n) : null };
  },
};

/** Why nothing is sent for this remote, or null. A remote that cannot be read is left to restHost, which refuses it. */
function notCloud(remote: string): string | null {
  const a = remoteAddress(remote);
  return !a || a.host === "bitbucket.org" || secureUrl(`http://${a.host}`) ? null : NOT_CLOUD;
}

export function bitbucketAdapter(o: { fetchImpl?: typeof fetch } = {}): SourceControlAdapter & PullReads {
  const send: typeof fetch = o.fetchImpl ?? (((u: string | URL | Request, i?: RequestInit) => fetch(u, i)) as typeof fetch);
  const host = restHost(bitbucket, { fetchImpl: ((u: string | URL | Request, i?: RequestInit) => send(String(u).replace(/^https:\/\/bitbucket\.org(?=\/)/, "https://api.bitbucket.org"), i)) as typeof fetch });
  const guard = <A extends { pinnedOrigin: string }, R>(call: (a: A) => Promise<R>) => async (a: A): Promise<R | { ok: false; reason: string; retryable: false }> => {
    const why = notCloud(a.pinnedOrigin);
    return why ? { ok: false, reason: why, retryable: false } : call(a);
  };
  const { probe: _none, ...rest } = host; // no server is ever named Bitbucket by asking it: the one Loki speaks to is known by its address
  return {
    ...rest,
    async can(remote, env): Promise<HostCan> {
      const can = await host.can(remote, env), why = notCloud(remote);
      if (why) return Object.fromEntries(Object.keys(can).map((c) => [c, why])) as HostCan;
      return { ...can, readIssue: NO_ISSUES };
    },
    signedIn: guard(host.signedIn!),
    readIssue: async () => unsupported(NO_ISSUES),
    openOrUpdatePr: guard(host.openOrUpdatePr),
    updatePr: guard(host.updatePr),
    comment: guard(host.comment),
    placeFindings: guard(host.placeFindings!),
    setStatus: guard(host.setStatus),
    checks: guard(host.checks),
    reviews: guard(host.reviews),
    mergeState: guard(host.mergeState),
    listChanges: guard(host.listChanges),
    async readPull(a) { const why = notCloud(a.remote); return why ? { ok: false, reason: why, retryable: false } : host.readPull!(a); },
    async pullComments(a) { const why = notCloud(a.remote); return why ? { ok: false, reason: why, retryable: false } : host.pullComments!(a); },
  };
}
