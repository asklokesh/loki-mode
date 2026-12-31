// The Forgejo code host (adapter.ts SourceControlAdapter), at the address of the remote: codeberg.org, or any server once its host is named for the system
// (host_names.ts). New file: it is the one place that knows Forgejo's own answers; what every REST host shares is restHost in git_plain.ts. The key is read
// from LOKI_FORGEJO_TOKEN only. A pull request is a "change"; a draft is Forgejo's own "WIP: " title form.
import { createHmac } from "node:crypto";
import type { AdapterResult, SourceControlAdapter } from "./adapter.ts";
import { signedBy } from "./adapter.ts";
import { hostText, restHost, sameSecret } from "./git_plain.ts";
import type { RestChange, RestDialect, Wire } from "./git_plain.ts";

type J = Record<string, unknown>;
/** Forgejo's dialect has no threads part, so findings are never placed there; this is what a person is told. */
export const NO_THREADS = "Forgejo has no call to close a thread, so findings stay in the pull request text.";
const obj = (v: unknown): J => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): J[] => (Array.isArray(v) ? v.map(obj) : []);
const unreadable = (what: string): { ok: false; reason: string; retryable: true; unsure: true } => ({ ok: false, reason: `${what} returned an answer Loki could not read`, retryable: true, unsure: true });
const DRAFT = /^\s*(?:wip:|\[wip\])\s*/i;
const num = (j: J): string | null => (Number.isInteger(j["number"]) ? String(j["number"]) : null);

async function pages(w: Wire, path: string): Promise<AdapterResult<J[]>> {
  const all: J[] = [];
  for (let n = 1; ; n++) {
    const r = await w.get(`${path}${path.includes("?") ? "&" : "?"}limit=50&page=${n}`);
    if (!r.ok) return r;
    if (!Array.isArray(r.json)) return unreadable("Forgejo");
    all.push(...arr(r.json));
    if (r.json.length < 50) return { ok: true, value: all };
  }
}

const forgejo: RestDialect = {
  system: "forgejo", title: "Forgejo", tokenName: "LOKI_FORGEJO_TOKEN", pushUser: "loki", draftPrefix: "WIP: ", slugOk: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
  ownsHost: (host) => host === "codeberg.org",
  headers: (token) => ({ authorization: `token ${token}` }),
  root: (slug) => `/api/v1/repos/${slug}`,
  changeUrl: (base, slug, id) => `${base}/${slug}/pulls/${id}`,
  async probe(base, f) {
    const r = await f(`${base}/api/forgejo/v1/version`, { redirect: "manual", headers: { accept: "application/json" } });
    return r.status === 200 && typeof obj(await r.json().catch(() => null))["version"] === "string";
  },
  headRef: (n) => `refs/pull/${n}/head`,
  async pull(w, id) {
    const r = await w.get(`/pulls/${id}`); if (!r.ok) return r;
    const j = obj(r.json), s = j["state"], head = obj(j["head"])["sha"], target = obj(j["base"])["ref"];
    if ((s !== "open" && s !== "closed") || typeof head !== "string" || typeof target !== "string" || !target) return unreadable("Forgejo");
    const b = await w.get(`/branches/${target.split("/").map(encodeURIComponent).join("/")}`); if (!b.ok) return b;
    const tip = obj(obj(b.json)["commit"])["id"]; if (typeof tip !== "string") return unreadable("Forgejo");
    const repo = await w.get(""), main = repo.ok ? obj(repo.json)["default_branch"] : null;
    return { ok: true, value: { state: j["merged"] === true ? "merged" : s, headSha: head, targetBranch: target, targetSha: tip, defaultBranch: typeof main === "string" && main ? main : null, author: hostText(obj(j["user"])["login"], 100) || null } };
  },
  async defaultBranch(w) { const r = await w.get(""); if (!r.ok) return r; const b = obj(r.json)["default_branch"]; return typeof b === "string" && b ? { ok: true, value: b } : unreadable("Forgejo"); },
  async find(w, branch) {
    const r = await pages(w, "/pulls?state=open"); if (!r.ok) return r;
    const m = r.value.find((x) => num(x) !== null && obj(x["head"])["ref"] === branch);
    return { ok: true, value: m ? { id: num(m)!, head: typeof obj(m["head"])["sha"] === "string" ? String(obj(m["head"])["sha"]) : null } : null };
  },
  async create(w, a) {
    const r = await w.send("POST", "/pulls", { head: a.branch, base: a.base, title: a.title, body: a.body }); if (!r.ok) return r;
    const id = num(obj(r.json)); return id ? { ok: true, value: { id, head: null } as RestChange } : unreadable("Forgejo");
  },
  async refresh(w, id, a) {
    let title = a.title;
    if (a.ready && title === undefined) { const c = await w.get(`/pulls/${id}`); if (!c.ok) return c; const t = obj(c.json)["title"]; if (typeof t !== "string") return unreadable("Forgejo"); title = t; }
    if (a.ready && title !== undefined) title = title.replace(DRAFT, "");
    const r = await w.send("PATCH", `/pulls/${id}`, { body: a.body, ...(title === undefined ? {} : { title }) });
    return r.ok ? { ok: true, value: undefined } : r;
  },
  async comments(w, id) { const r = await pages(w, `/issues/${id}/comments`); return r.ok ? { ok: true, value: r.value.map((n) => hostText(n["body"], 200_000)) } : r; },
  async post(w, id, body) { const r = await w.send("POST", `/issues/${id}/comments`, { body }); return r.ok ? { ok: true, value: undefined } : r; },
  async status(w, sha, state, description) {
    const r = await w.send("POST", `/statuses/${sha}`, { state, context: "loki/receipt", description });
    return r.ok ? { ok: true, value: undefined } : r;
  },
  async checks(w, id, ignore) {
    const p = await w.get(`/pulls/${id}`); if (!p.ok) return p;
    const sha = obj(obj(p.json)["head"])["sha"]; if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) return unreadable("Forgejo");
    const r = await w.get(`/commits/${sha}/status`); if (!r.ok) return r;
    const j = obj(r.json), s = j["state"];
    const all = arr(j["statuses"]);
    if (all.length === 0) return { ok: true, value: { state: "none" } };
    const own = all.filter((x) => ignore?.includes(String(x["context"])));
    if (!own.length) return { ok: true, value: { state: s === "success" ? "green" : s === "failure" || s === "error" ? "red" : "pending" } };
    const rest = all.filter((x) => !ignore?.includes(String(x["context"])));
    const red = (x: unknown): boolean => x === "failure" || x === "error";
    // A red or unfinished combined state stays so unless one of the ignored statuses is what makes it that.
    if (rest.some((x) => red(x["status"])) || (red(s) && !own.some((x) => red(x["status"])))) return { ok: true, value: { state: "red" } };
    const cut = typeof j["total_count"] === "number" && j["total_count"] > all.length; // statuses not listed here were not read
    const running = cut || rest.some((x) => x["status"] !== "success") || (s !== "success" && !red(s) && !own.some((x) => x["status"] !== "success" && !red(x["status"])));
    return { ok: true, value: { state: running ? "pending" : rest.length ? "green" : "none" } };
  },
  async reviews(w, id) {
    const r = await pages(w, `/pulls/${id}/reviews`); if (!r.ok) return r;
    return { ok: true, value: r.value.map((v) => ({ by: hostText(obj(v["user"])["login"], 100), state: v["state"] === "APPROVED" ? "approved" as const : v["state"] === "REQUEST_CHANGES" ? "changes" as const : "comment" as const, body: hostText(v["body"], 20_000), id: String(v["id"] ?? ""), writes: v["official"] === true })) };
  },
  async merge(w, id) {
    const r = await w.get(`/pulls/${id}`); if (!r.ok) return r;
    const j = obj(r.json), s = j["state"];
    if (s !== "open" && s !== "closed") return { ok: false, reason: "Forgejo gave a state Loki does not know", retryable: false, unsure: true };
    const sha = obj(j["head"])["sha"];
    const merged = j["merged"] === true;
    return { ok: true, value: {
      state: merged ? "merged" : s,
      head: typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) ? sha : null,
      merge_commit: merged ? hostText(j["merge_commit_sha"], 100) || null : null,
      merged_by: merged ? hostText(obj(j["merged_by"])["login"], 100) || null : null,
      base: hostText(obj(j["base"])["ref"], 201) || null,
    } };
  },
  async list(w) {
    const r = await pages(w, "/pulls?state=open"); if (!r.ok) return r;
    return { ok: true, value: r.value.filter((x) => num(x) !== null && typeof obj(x["head"])["ref"] === "string").map((x) => ({ change: num(x)!, title: hostText(x["title"], 500), head: String(obj(x["head"])["ref"]), draft: x["draft"] === true || DRAFT.test(hostText(x["title"], 500)), fork: obj(x["head"])["repo_id"] !== obj(x["base"])["repo_id"] })) };
  },
  async issue(w, n) {
    const r = await w.get(`/issues/${n}`); if (!r.ok) return r;
    const j = obj(r.json); return typeof j["title"] === "string" ? { ok: true, value: { title: j["title"], body: hostText(j["body"], 200_000), state: j["state"] === "closed" ? "closed" : "open" } } : unreadable("Forgejo");
  },
  proven(h, body, secret) {
    if (signedBy(h, body, secret)) return true;
    const want = createHmac("sha256", secret).update(body).digest("hex");
    return sameSecret(h["x-forgejo-signature"] ?? "", want) || sameSecret(h["x-gitea-signature"] ?? "", want);
  },
  read(h, body) {
    let j: J = {}; try { j = obj(JSON.parse(body)); } catch { /* proven, but the body is not an object */ }
    const n = obj(j["pull_request"])["number"] ?? obj(j["issue"])["number"] ?? j["number"] ?? j["change"];
    return { kind: h["x-forgejo-event"] ?? h["x-gitea-event"] ?? "unknown", change: Number.isInteger(n) ? String(n) : typeof n === "string" && /^\d{1,9}$/.test(n) ? n : null };
  },
};

export function forgejoAdapter(o: { fetchImpl?: typeof fetch } = {}): SourceControlAdapter { return restHost(forgejo, o); }
