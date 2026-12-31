// The code host: issues, pull requests, comments and review comments of one GitHub repository, with the repository's own readers. After the first read only
// what changed is read again. Everything here is data; the store removes secrets before it writes.
import type { GhExec } from "../integrations/github.ts";
import { iso, list, MAX_PAGES, NoAccess, obj, PAGE, text, type Obj, type Reading } from "./connectors.ts";
import { PUBLIC, type ItemIn } from "./store.ts";

export const GITHUB_REPO = /^[A-Za-z0-9][\w.-]{0,99}\/[\w.-]{1,100}$/;

/** One read through gh api (a GET). A refusal keeps its HTTP status; status 0 means no HTTP answer was seen. */
export const ghGet = (gh: GhExec) => async (path: string): Promise<{ ok: true; body: unknown } | { ok: false; status: number }> => {
  const r = await gh(["api", path]);
  if (r.code === 0) return { ok: true, body: JSON.parse(r.stdout) };
  return { ok: false, status: Number(/HTTP (\d{3})/.exec(r.stderr)?.[1] ?? 0) };
};

export async function readGithub(repo: string, gh: GhExec, since: string | null): Promise<Reading> {
  if (!GITHUB_REPO.test(repo)) throw new Error(`${repo} is not owner/repository`);
  const get = ghGet(gh);
  const need = async (path: string): Promise<unknown> => {
    const r = await get(path);
    if (r.ok) return r.body;
    if (r.status === 404 || r.status === 401) throw new NoAccess(`GitHub says this account cannot read ${repo} (HTTP ${r.status})`);
    throw new Error(`GitHub did not answer for ${repo}${r.status ? ` (HTTP ${r.status})` : ""}`);
  };
  const pages = async (path: string, until: (row: Obj) => boolean = () => false): Promise<Obj[]> => {
    const out: Obj[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const rows = list(await need(`${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`));
      const end = rows.findIndex(until);
      out.push(...(end < 0 ? rows : rows.slice(0, end)));
      if (end >= 0 || rows.length < PAGE) break;
    }
    return out;
  };
  const me = `github:${text(obj(await need("user")).login).toLowerCase()}`;
  const about = obj(await need(`repos/${repo}`));
  let note: string | null = null;
  let readers: string[] = [PUBLIC];
  if (about.private !== false) {
    readers = [me];
    const first = await get(`repos/${repo}/collaborators?affiliation=all&per_page=${PAGE}&page=1`);
    if (first.ok) {
      const all = await pages(`repos/${repo}/collaborators?affiliation=all`);
      readers.push(...all.filter((c) => obj(c.permissions).pull === true).map((c) => `github:${text(c.login).toLowerCase()}`));
    } else {
      note = "GitHub does not let this account list who else can read the repository, so only this account can read it here";
    }
  }
  const latest = await get(`repos/${repo}/commits?per_page=1`); // an empty repository has none
  const head = latest.ok ? text(list(latest.body)[0]?.sha) || null : null;
  const from = since ? `&since=${encodeURIComponent(since)}` : "";
  const issues = await pages(`repos/${repo}/issues?state=all${from}`);
  const pulls = await pages(`repos/${repo}/pulls?state=all&sort=updated&direction=desc`, (p) => since !== null && iso(p.updated_at) < since);
  const comments = await pages(`repos/${repo}/issues/comments?sort=updated${from}`);
  const reviews = await pages(`repos/${repo}/pulls/comments?sort=updated${from}`);
  const numberOf = (url: unknown): string => /(\d+)$/.exec(text(url))?.[1] ?? "?";
  const items: ItemIn[] = [
    ...issues.filter((i) => i.pull_request === undefined).map((i): ItemIn => ({
      id: `issue-${text(i.number)}`, kind: "issue", title: `#${text(i.number)} ${text(i.title)}`, body: `${text(i.state)}. ${text(i.body)}`, url: text(i.html_url), at: iso(i.updated_at), commit: head,
    })),
    ...pulls.map((p): ItemIn => ({
      id: `pull-${text(p.number)}`, kind: "pull_request", title: `#${text(p.number)} ${text(p.title)}`, body: `${p.merged_at ? "merged" : text(p.state)}. ${text(p.body)}`, url: text(p.html_url), at: iso(p.updated_at),
      commit: (p.merged_at ? text(p.merge_commit_sha) : text(obj(p.head).sha)) || head,
    })),
    ...comments.map((c): ItemIn => ({ id: `comment-${text(c.id)}`, kind: "comment", title: `Comment on #${numberOf(c.issue_url)}`, body: text(c.body), url: text(c.html_url), at: iso(c.updated_at), commit: head })),
    ...reviews.map((c): ItemIn => ({
      id: `review-${text(c.id)}`, kind: "review_comment", title: `Review of #${numberOf(c.pull_request_url)} on ${text(c.path)}`, body: text(c.body), url: text(c.html_url), at: iso(c.updated_at), commit: text(c.commit_id) || head,
    })),
  ];
  return { readers: [...new Set(readers)], items, mine: [me], commit: head, note, ...(since ? { partial: true } : {}) };
}
