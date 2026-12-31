// The GitLab code host (adapter.ts SourceControlAdapter), at the address of the remote: gitlab.com, or a company's own server once its host is named for the
// system (host_names.ts). New file: it is the one place that knows GitLab's own answers; what every REST host shares is restHost in git_plain.ts. The key is
// read from LOKI_GITLAB_TOKEN only. A merge request is a "change"; a draft is GitLab's own "Draft: " title form.
import type { AdapterResult } from "./adapter.ts";
import { hostText, restHost, sameSecret } from "./git_plain.ts";
import type { RestChange, RestDialect, RestThreads, Wire } from "./git_plain.ts";
import type { SourceControlAdapter } from "./adapter.ts";

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): J[] => (Array.isArray(v) ? v.map(obj) : []);
const unreadable = (what: string): { ok: false; reason: string; retryable: true; unsure: true } => ({ ok: false, reason: `${what} returned an answer Loki could not read`, retryable: true, unsure: true });
const DRAFT = /^\s*(?:draft:|\[draft\]|\(draft\))\s*/i;

async function pages(w: Wire, path: string): Promise<AdapterResult<J[]>> {
  const all: J[] = [];
  for (let n = 1; ; n++) {
    const r = await w.get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${n}`);
    if (!r.ok) return r;
    if (!Array.isArray(r.json)) return unreadable("GitLab");
    all.push(...arr(r.json));
    if (r.json.length < 100) return { ok: true, value: all };
  }
}
const iid = (j: J): string | null => (Number.isInteger(j["iid"]) ? String(j["iid"]) : null);

// Line threads are merge request discussions: https://docs.gitlab.com/api/discussions/
const discussion = (id: string, thread: string): string => `/merge_requests/${id}/discussions/${encodeURIComponent(thread)}`;
const done = (r: Awaited<ReturnType<Wire["send"]>>): AdapterResult => (r.ok ? { ok: true, value: undefined } : r);
const threads: RestThreads = {
  // GET /api/v4/user (https://docs.gitlab.com/api/users/): the account of the key.
  async me(w) { const r = await w.top("/api/v4/user"); if (!r.ok) return r; const u = obj(r.json)["username"]; return typeof u === "string" && u ? { ok: true, value: u } : unreadable("GitLab"); },
  // GET .../merge_requests/:iid/discussions: every thread with its notes. A system note is GitLab's own notice, not a person's words.
  async list(w, id) {
    const r = await pages(w, `/merge_requests/${id}/discussions`); if (!r.ok) return r;
    return { ok: true, value: r.value.map((d) => {
      const notes = arr(d["notes"]).filter((n) => n["system"] !== true);
      return { id: hostText(d["id"], 100), resolved: notes[0]?.["resolvable"] !== true || notes[0]["resolved"] === true, notes: notes.map((n) => ({ body: hostText(n["body"], 200_000), by: hostText(obj(n["author"])["username"], 255) })) };
    }) };
  },
  // GET .../merge_requests/:iid/versions (https://docs.gitlab.com/api/merge_requests/): the three commits a position names, from the version at this head.
  async placer(w, id, head) {
    const r = await pages(w, `/merge_requests/${id}/versions`); if (!r.ok) return r;
    const v = r.value.find((x) => x["head_commit_sha"] === head);
    if (!v || typeof v["base_commit_sha"] !== "string" || typeof v["start_commit_sha"] !== "string") return { ok: false, reason: "GitLab has not read this commit of the merge request yet", retryable: true };
    const at = { position_type: "text", base_sha: v["base_commit_sha"], start_sha: v["start_commit_sha"], head_sha: head };
    // POST .../merge_requests/:iid/discussions with position: new_line and no old_line is an added line; both paths are required.
    return { ok: true, value: async (row) => {
      const made = await w.send("POST", `/merge_requests/${id}/discussions`, { body: row.text, position: { ...at, new_path: row.path, old_path: row.path, new_line: Math.trunc(row.line) } });
      return !made.ok && made.status === 400 ? { ok: false, reason: "the code host refused this line", retryable: false } : done(made);
    } };
  },
  // POST .../discussions/:discussion_id/notes: one reply in the thread.
  async reply(w, id, thread, body) { return done(await w.send("POST", `${discussion(id, thread)}/notes`, { body })); },
  // PUT .../discussions/:discussion_id with resolved: true.
  async resolve(w, id, thread) { return done(await w.send("PUT", discussion(id, thread), { resolved: true })); },
};

const gitlab: RestDialect = {
  threads,
  system: "gitlab", title: "GitLab", tokenName: "LOKI_GITLAB_TOKEN", pushUser: "oauth2", draftPrefix: "Draft: ", slugOk: /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/,
  ownsHost: (host) => host === "gitlab.com",
  headers: (token) => ({ "private-token": token }),
  root: (slug) => `/api/v4/projects/${encodeURIComponent(slug)}`,
  changeUrl: (base, slug, id) => `${base}/${slug}/-/merge_requests/${id}`,
  async probe(base, f) {
    const r = await f(`${base}/api/v4/version`, { redirect: "manual", headers: { accept: "application/json" } });
    const j = obj(await r.json().catch(() => null));
    return r.status === 200 ? typeof j["version"] === "string" && typeof j["revision"] === "string" : r.status === 401 && j["message"] === "401 Unauthorized";
  },
  headRef: (n) => `refs/merge-requests/${n}/head`,
  async pull(w, id) {
    const r = await w.get(`/merge_requests/${id}`); if (!r.ok) return r;
    const j = obj(r.json), s = j["state"], head = j["sha"], target = j["target_branch"];
    if ((s !== "opened" && s !== "merged" && s !== "closed" && s !== "locked") || typeof head !== "string" || typeof target !== "string" || !target) return unreadable("GitLab");
    const b = await w.get(`/repository/branches/${encodeURIComponent(target)}`); if (!b.ok) return b;
    const tip = obj(obj(b.json)["commit"])["id"]; if (typeof tip !== "string") return unreadable("GitLab");
    const project = await w.get(""), main = project.ok ? obj(project.json)["default_branch"] : null;
    return { ok: true, value: { state: s === "merged" ? "merged" : s === "closed" ? "closed" : "open", headSha: head, targetBranch: target, targetSha: tip, defaultBranch: typeof main === "string" && main ? main : null, author: hostText(obj(j["author"])["username"], 100) || null } };
  },
  async defaultBranch(w) { const r = await w.get(""); if (!r.ok) return r; const b = obj(r.json)["default_branch"]; return typeof b === "string" && b ? { ok: true, value: b } : unreadable("GitLab"); },
  async find(w, branch) {
    const r = await w.get(`/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`); if (!r.ok) return r;
    if (!Array.isArray(r.json)) return unreadable("GitLab");
    const m = arr(r.json).find((x) => iid(x) !== null);
    return { ok: true, value: m ? { id: iid(m)!, head: typeof m["sha"] === "string" ? m["sha"] : null } : null };
  },
  async create(w, a) {
    const r = await w.send("POST", "/merge_requests", { source_branch: a.branch, target_branch: a.base, title: a.title, description: a.body }); if (!r.ok) return r;
    const id = iid(obj(r.json)); return id ? { ok: true, value: { id, head: null } as RestChange } : unreadable("GitLab");
  },
  async refresh(w, id, a) {
    let title = a.title;
    if (a.ready && title === undefined) { const c = await w.get(`/merge_requests/${id}`); if (!c.ok) return c; const t = obj(c.json)["title"]; if (typeof t !== "string") return unreadable("GitLab"); title = t; }
    if (a.ready && title !== undefined) title = title.replace(DRAFT, "");
    const r = await w.send("PUT", `/merge_requests/${id}`, { description: a.body, ...(title === undefined ? {} : { title }) });
    return r.ok ? { ok: true, value: undefined } : r;
  },
  async comments(w, id) { const r = await pages(w, `/merge_requests/${id}/notes`); return r.ok ? { ok: true, value: r.value.map((n) => hostText(n["body"], 200_000)) } : r; },
  async post(w, id, body) { const r = await w.send("POST", `/merge_requests/${id}/notes`, { body }); return r.ok ? { ok: true, value: undefined } : r; },
  async status(w, sha, state, description) {
    const r = await w.send("POST", `/statuses/${sha}`, { state: state === "success" ? "success" : "failed", name: "loki/receipt", description });
    return r.ok ? { ok: true, value: undefined } : r;
  },
  async checks(w, id, ignore) {
    const r = await w.get(`/merge_requests/${id}`); if (!r.ok) return r;
    const change = obj(r.json), p = obj(change["head_pipeline"]), s = p["status"];
    if (typeof s !== "string") return { ok: true, value: { state: "none" } };
    // A pipeline returned for an earlier head cannot describe this revision.
    const head = change["sha"], piped = p["sha"];
    if (typeof head === "string" && typeof piped === "string" && head !== piped) return { ok: true, value: { state: "pending" } };
    const whole = { ok: true as const, value: { state: s === "success" ? "green" as const : s === "failed" || s === "canceled" ? "red" as const : "pending" as const } };
    const at = typeof piped === "string" ? piped : head;
    if (!ignore?.length || typeof at !== "string" || !/^[0-9a-f]{40}$/.test(at)) return whole;
    const all = await pages(w, `/repository/commits/${at}/statuses`); if (!all.ok) return all;
    const own = all.value.filter((x) => ignore.includes(String(x["name"])));
    if (!own.length) return whole;
    // Trigger jobs are not commit statuses: without them a failed one would be taken for Loki's own.
    const bridges = typeof p["id"] === "number" ? await pages(w, `/pipelines/${p["id"]}/bridges`) : null; if (bridges && !bridges.ok) return bridges;
    const rest = [...all.value.filter((x) => !ignore.includes(String(x["name"]))), ...(bridges?.value ?? [])]
      .filter((x) => x["status"] !== "skipped" && !(x["allow_failure"] === true && (x["status"] === "failed" || x["status"] === "canceled" || x["status"] === "manual")));
    const red = (x: unknown): boolean => x === "failed" || x === "canceled";
    // A red or unfinished pipeline stays so unless one of the ignored statuses is what makes it that.
    if (rest.some((x) => red(x["status"])) || (red(s) && !own.some((x) => red(x["status"])))) return { ok: true, value: { state: "red" } };
    const running = rest.some((x) => x["status"] !== "success") || (whole.value.state === "pending" && !own.some((x) => x["status"] !== "success" && !red(x["status"])));
    return { ok: true, value: { state: running ? "pending" : rest.length ? "green" : "none" } };
  },
  async reviews(w, id) {
    const ap = await w.get(`/merge_requests/${id}/approvals`); if (!ap.ok) return ap;
    const notes = await pages(w, `/merge_requests/${id}/notes?sort=asc&order_by=created_at`); if (!notes.ok) return notes;
    const approved = arr(obj(ap.json)["approved_by"]).map((x) => ({ by: hostText(obj(x["user"])["username"], 100), state: "approved" as const, body: "" }));
    const said = notes.value.filter((n) => n["system"] !== true).map((n) => ({ by: hostText(obj(n["author"])["username"], 100), state: "comment" as const, body: hostText(n["body"], 20_000) }));
    return { ok: true, value: [...approved, ...said] };
  },
  async merge(w, id) {
    const r = await w.get(`/merge_requests/${id}`); if (!r.ok) return r;
    const j = obj(r.json), s = j["state"];
    if (s !== "opened" && s !== "merged" && s !== "closed" && s !== "locked") return { ok: false, reason: "GitLab gave a state Loki does not know", retryable: false, unsure: true };
    const merged = s === "merged";
    return { ok: true, value: {
      state: merged ? "merged" : s === "closed" ? "closed" : "open",
      head: typeof j["sha"] === "string" && /^[0-9a-f]{40}$/.test(j["sha"]) ? j["sha"] : null,
      merge_commit: merged ? hostText(j["merge_commit_sha"], 100) || hostText(j["squash_commit_sha"], 100) || null : null,
      merged_by: merged ? hostText(obj(j["merge_user"])["username"], 100) || hostText(obj(j["merged_by"])["username"], 100) || null : null,
      base: hostText(j["target_branch"], 201) || null,
    } };
  },
  async list(w) {
    const r = await pages(w, "/merge_requests?state=opened"); if (!r.ok) return r;
    return { ok: true, value: r.value.filter((x) => iid(x) !== null && typeof x["source_branch"] === "string").map((x) => ({ change: iid(x)!, title: hostText(x["title"], 500), head: String(x["source_branch"]), draft: x["draft"] === true || DRAFT.test(hostText(x["title"], 500)), fork: x["source_project_id"] !== x["target_project_id"] })) };
  },
  async issue(w, n) {
    const r = await w.get(`/issues/${n}`); if (!r.ok) return r;
    const j = obj(r.json); return typeof j["title"] === "string" ? { ok: true, value: { title: j["title"], body: hostText(j["description"], 200_000), state: j["state"] === "closed" ? "closed" : "open" } } : unreadable("GitLab");
  },
  proven: (h, _body, secret) => sameSecret(h["x-gitlab-token"] ?? "", secret),
  read(h, body) {
    let j: J = {}; try { j = obj(JSON.parse(body)); } catch { /* proven, but the body is not an object */ }
    const n = obj(j["object_attributes"])["iid"] ?? obj(j["merge_request"])["iid"] ?? j["iid"] ?? j["change"];
    return { kind: h["x-gitlab-event"] ?? String(j["object_kind"] ?? "unknown"), change: Number.isInteger(n) ? String(n) : typeof n === "string" && /^\d{1,9}$/.test(n) ? n : null };
  },
};

export function gitlabAdapter(o: { fetchImpl?: typeof fetch } = {}): SourceControlAdapter { return restHost(gitlab, o); }
