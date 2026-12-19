// Opens the one pull request that adds .github/workflows/loki-verify.yml to a repository, or says why not. It reads the default branch's
// state (is the file there), our branch, and the pull request list; it writes exactly three things: our branch, one file on it, one pull request.
// It never pushes to the default branch, never touches another file, never merges. Every outcome is idempotent: running it again changes nothing.
import type { Octokit } from "octokit";
import type { HostInfo } from "./config.ts";

export const BRANCH = "loki/add-verify";
export const FILE = ".github/workflows/loki-verify.yml";

/** The fields of a repository object this service reads; a webhook payload carries only full_name, so the rest is fetched when missing. */
export interface RepoInfo { full_name: string; default_branch?: string | undefined; archived?: boolean | undefined; disabled?: boolean | undefined; fork?: boolean | undefined }
export type Outcome = { result: "opened"; pr: number } | { result: "skipped"; reason: string };
const skip = (reason: string): Outcome => ({ result: "skipped", reason });
const statusOf = (e: unknown): number | undefined => (e as { status?: number } | null)?.status;

export function prBody(h: HostInfo): string {
  return [
    "This pull request adds one file, `.github/workflows/loki-verify.yml`. It was opened by the Loki verify GitHub App after someone installed it on this repository. It changes nothing else.",
    "",
    "Once merged, every pull request in this repository gets a \"Loki verify\" check. It runs the pull request's own tests on the base commit and on the pull request in a container, and says whether they fail before the change and pass after it.",
    "",
    "To decline, close this pull request. The App will not open another one here, and it never merges anything. To remove the App, uninstall it from the organization or account settings.",
    ...(h.host === undefined ? ["", "How it works: https://github.com/asklokesh/loki-mode/blob/main/docs/verify-pr.md"] : []),
  ].join("\n");
}

export interface RepoDeps { workflow: string; host: HostInfo; paceMs: number; sleep: (ms: number) => Promise<void> }

/** Decides and, when every rule passes, opens the pull request. Throws on an unexpected API error (the caller logs it and goes on to the next repository). */
export async function openVerifyPr(octokit: Octokit, repo: RepoInfo, d: RepoDeps): Promise<Outcome> {
  const [owner, name] = repo.full_name.split("/") as [string, string];
  const r = { owner, repo: name };
  let info = repo;
  if (info.default_branch === undefined || info.archived === undefined) info = (await octokit.rest.repos.get(r)).data;
  if (info.archived) return skip("archived");
  if (info.disabled) return skip("disabled");
  if (info.fork) return skip("fork");
  const base = info.default_branch;
  if (!base) return skip("no default branch");

  // A pull request from our branch, open or closed, merged or not: a closed one means the team said no, so never open another.
  const prs = await octokit.rest.pulls.list({ ...r, state: "all", head: `${owner}:${BRANCH}`, per_page: 1 });
  if (prs.data.length > 0) return skip(`a pull request from ${BRANCH} exists (${prs.data[0]!.state})`);

  let sha: string;
  try { sha = (await octokit.rest.repos.getBranch({ ...r, branch: base })).data.commit.sha; } catch (e) {
    if (statusOf(e) === 404) return skip("empty repository");
    throw e;
  }
  try {
    const f = await octokit.rest.repos.getContent({ ...r, path: FILE, ref: base });
    if (!Array.isArray(f.data)) return skip("file exists on the default branch");
  } catch (e) { if (statusOf(e) !== 404) throw e; }
  try { await octokit.rest.git.getRef({ ...r, ref: `heads/${BRANCH}` }); return skip(`branch ${BRANCH} exists`); } catch (e) { if (statusOf(e) !== 404) throw e; }

  // The writes below never retry on their own: a retry after a lost answer would hit "already exists" for something this call just made.
  const once = { request: { retries: 0 } };
  try { await octokit.rest.git.createRef({ ...r, ref: `refs/heads/${BRANCH}`, sha, ...once }); } catch (e) {
    const st = statusOf(e);
    if (st !== 422 && st !== undefined && st < 500) throw e;
    // 422, a 5xx or a dropped connection: did our own request make the branch? If it points at the commit we used, carry on; if it points elsewhere
    // someone else made it; if there is none, GitHub refused (a ruleset, say) and says why.
    let ref: string | null = null;
    try { ref = (await octokit.rest.git.getRef({ ...r, ref: `heads/${BRANCH}` })).data.object.sha; } catch (g) { if (statusOf(g) !== 404) throw g; }
    if (ref !== null && ref !== sha) return skip(`branch ${BRANCH} exists`);
    if (ref === null) { if (st === 422) return skip(`GitHub refused to create ${BRANCH}: ${(e instanceof Error ? e.message : "").split("\n")[0]!.slice(0, 160)}`); throw e; }
  }
  try {
    await octokit.rest.repos.createOrUpdateFileContents({ ...r, path: FILE, branch: BRANCH, message: "Add Loki verify", content: Buffer.from(d.workflow, "utf8").toString("base64"), ...once });
    const pr = await octokit.rest.pulls.create({ ...r, title: "Add Loki verify", head: BRANCH, base, body: prBody(d.host), maintainer_can_modify: false, ...once });
    if (d.paceMs > 0) await d.sleep(d.paceMs);
    return { result: "opened", pr: pr.data.number };
  } catch (e) {
    // The pull request may exist even though the answer was lost: deleting its branch would close it. Look first; delete only when none is open.
    let open: number | undefined, looked = false;
    try { open = (await octokit.rest.pulls.list({ ...r, state: "open", head: `${owner}:${BRANCH}`, per_page: 1 })).data[0]?.number; looked = true; } catch { /* unknown: leave the branch */ }
    if (open !== undefined) return { result: "opened", pr: open };
    // Leave no half-made branch behind: it would make every later run skip this repository as "branch exists" with no pull request.
    if (looked) { try { await octokit.rest.git.deleteRef({ ...r, ref: `heads/${BRANCH}` }); } catch { /* the original error is the one that matters */ } }
    throw e;
  }
}
