// A3: the GitHub source-control adapter (adapter.ts SourceControlAdapter). It wraps, and does not replace, the credentialed push child
// autonomy/lib/engine10-push.sh through the helpers the pr stage already uses (engine10/stages/pr.ts runPushPr, runPrReady, runReceiptStatus):
// the same pinned origin, token scoping, timeouts and URL checks. The pr stage keeps calling those helpers directly inside util/outbox.ts runOnce,
// byte for byte as before; this adapter is the interface later lanes (campaigns, delivery) call. A gitlab.com origin is routed by runPushPr itself.
import { spawn } from "node:child_process";
import type { AdapterResult, HostAsk, HostCall, HostCan, Listed, SourceControlAdapter, PipelineAdapter } from "./adapter.ts";
import { HOST_CALLS, originRefusal, signedBy } from "./adapter.ts";
import { DEFAULT_PUSH_SH, runPrReady, runPushPr, runReceiptStatus } from "../engine10/stages/pr.ts";
import { ghHost, loginCommand, slugOnHost } from "../util/code_host.ts";

/** One gh call: fixed argv, no shell. Everything gh returns is data. */
export type GhExec = (argv: string[], env?: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string; stderr: string }>;
/** The real gh: spawned with an argv list, never through a shell. */
export const realGh: GhExec = (argv, env) => new Promise((res) => {
  let stdout = "", stderr = "", done = false;
  const fin = (code: number): void => { if (!done) { done = true; res({ code, stdout, stderr }); } };
  let child: ReturnType<typeof spawn>;
  try { child = spawn("gh", argv, { env: { ...(env ?? process.env), GH_PROMPT_DISABLED: "1" }, stdio: ["ignore", "pipe", "pipe"] }); } catch { fin(127); return; }
  child.stdout?.on("data", (d) => { stdout += String(d); }); child.stderr?.on("data", (d) => { stderr += String(d); });
  child.on("error", () => fin(127)); child.on("close", (c) => fin(c ?? 1));
});

const CHANGE = /^\d{1,9}$/;
const MARKER = /^[A-Za-z0-9_.:-]{1,100}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;
const NO_GH = "gh is not signed in on this machine, so GitHub cannot be reached. Sign it in with: gh auth login";
const OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SIGNED_OUT = /gh auth login|not logged in|authentication|HTTP 401|bad credentials|requires? authentication/i;
const text = (v: unknown, n: number): string => (typeof v === "string" ? v.slice(0, n) : "");

/** scriptPath: the push script (tests inject a stub). gh: the one gh runner (tests inject a stub). Failures are final for the call (the script's own exit
 *  reason); a caller that wants retries spools them. The three calls that exist are the push child's, unchanged and made async; the others use gh with a fixed argv. */
export function githubAdapter(o: { scriptPath?: string; gitlabScriptPath?: string; gh?: GhExec } = {}): SourceControlAdapter {
  const scriptPath = o.scriptPath ?? DEFAULT_PUSH_SH, gh = o.gh ?? realGh;
  const fail = (reason: string, retryable = false): { ok: false; reason: string; retryable: boolean } => ({ ok: false, reason, retryable });
  /** The repository gh is asked about: only the pinned origin, only on the server GH_HOST names, only when the repo's own origin agrees. */
  const target = (a: HostAsk): { slug: string; env: NodeJS.ProcessEnv } | { err: string } => {
    const env = a.env ?? process.env, slug = slugOnHost(a.pinnedOrigin, env), refused = originRefusal(a.repoDir, a.pinnedOrigin);
    if (refused) return { err: refused };
    return slug && SLUG.test(slug) ? { slug, env } : { err: "the pinned origin is not a GitHub repository on the server gh is set to" };
  };
  const run = async (argv: string[], env: NodeJS.ProcessEnv, what: string): Promise<{ ok: true; json: unknown } | { ok: false; reason: string; retryable: boolean; unsure?: true }> => {
    const r = await gh(argv, env);
    if (r.code !== 0) { const limited = /rate limit|HTTP 429|secondary rate/i.test(r.stderr); return fail(`${what} failed (${limited ? "GitHub rate limit" : `gh exit ${r.code}`})`, limited || r.code !== 1); }
    try { return { ok: true, json: JSON.parse(r.stdout.slice(0, 2_000_000)) }; } catch { return { ok: false, reason: `${what} returned unreadable output`, retryable: true, unsure: true }; }
  };
  return {
    system: "github",
    standIn: false,
    owns: (remote) => slugOnHost(remote, process.env) !== null,
    async can(remote, env = process.env): Promise<HostCan> {
      const signed = slugOnHost(remote, env) !== null && (await gh(["auth", "status"], env)).code === 0;
      return Object.fromEntries(HOST_CALLS.map((c: HostCall) => [c, c === "event" || signed ? true : NO_GH])) as HostCan;
    },
    async readIssue(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!Number.isInteger(a.number) || a.number < 1) return fail("the issue number is not a positive whole number");
      const r = await run(["issue", "view", String(a.number), "--repo", t.slug, "--json", "title,body,state,url"], t.env, "gh issue view");
      if (!r.ok) return r;
      const j = r.json as Record<string, unknown>;
      return { ok: true, value: { title: text(j["title"], 500), body: text(j["body"], 200_000), state: text(j["state"], 20).toLowerCase(), url: typeof j["url"] === "string" && /^https:\/\//.test(j["url"]) ? j["url"] : null } };
    },
    async openOrUpdatePr(a): Promise<AdapterResult<{ url: string; existing: boolean | null; local: boolean }>> {
      const r = runPushPr({ ...a, scriptPath, ...(o.gitlabScriptPath ? { gitlabScriptPath: o.gitlabScriptPath } : {}) });
      return r.ok ? { ok: true, value: { url: r.url, existing: r.existing, local: r.localOk } } : { ok: false, reason: r.reason, retryable: false };
    },
    async updatePr(a): Promise<AdapterResult> {
      const r = runPrReady({ ...a, scriptPath });
      return r.ok ? { ok: true, value: undefined } : { ok: false, reason: r.reason, retryable: false };
    },
    async comment(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change) || !MARKER.test(a.marker)) return fail("the change number or the marker is not in a form Loki will send");
      const tag = `<!-- loki:${a.marker} -->`;
      const seen = await run(["pr", "view", a.change, "--repo", t.slug, "--json", "comments"], t.env, "gh pr view");
      if (!seen.ok) return seen;
      const list = (seen.json as { comments?: { body?: unknown }[] }).comments;
      if (!Array.isArray(list)) return { ok: false, reason: "gh pr view returned no comment list, so the comment was not posted", retryable: true, unsure: true };
      if (list.some((c) => typeof c.body === "string" && c.body.includes(tag))) return { ok: true, value: { posted: false } };
      const r = await gh(["pr", "comment", a.change, "--repo", t.slug, "--body", `${tag}\n${a.body}`], t.env);
      return r.code === 0 ? { ok: true, value: { posted: true } } : fail(`gh pr comment failed (gh exit ${r.code})`, r.code !== 1);
    },
    async setStatus(a): Promise<AdapterResult> {
      return runReceiptStatus({ ...a, scriptPath }) ? { ok: true, value: undefined } : { ok: false, reason: "commit status loki/receipt not set", retryable: false };
    },
    async checks(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change)) return fail("the change number is not in a form Loki will send");
      const r = await gh(["pr", "checks", a.change, "--repo", t.slug, "--json", "bucket"], t.env); // exits 8 while checks are pending and 1 when one failed; the list is still printed
      let rows: unknown; try { rows = JSON.parse(r.stdout.slice(0, 500_000)); } catch { rows = null; }
      if (!Array.isArray(rows)) return /no checks reported/i.test(r.stderr) ? { ok: true, value: { state: "none" } } : { ok: false, reason: `gh pr checks gave no readable list (gh exit ${r.code})`, retryable: true, unsure: true };
      const b = rows.map((x) => String((x as { bucket?: unknown }).bucket ?? "").toLowerCase());
      return { ok: true, value: { state: b.length === 0 ? "none" : b.some((x) => x === "fail" || x === "cancel") ? "red" : b.some((x) => x === "pending") ? "pending" : "green" } };
    },
    async reviews(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change)) return fail("the change number is not in a form Loki will send");
      const r = await run(["pr", "view", a.change, "--repo", t.slug, "--json", "reviews"], t.env, "gh pr view");
      if (!r.ok) return r;
      const list = (r.json as { reviews?: { author?: { login?: unknown }; state?: unknown; body?: unknown }[] }).reviews;
      if (!Array.isArray(list)) return { ok: false, reason: "gh pr view returned no review list", retryable: true, unsure: true };
      return { ok: true, value: list.map((v) => ({ by: text(v.author?.login, 100), state: v.state === "APPROVED" ? "approved" as const : v.state === "CHANGES_REQUESTED" ? "changes" as const : "comment" as const, body: text(v.body, 20_000) })) };
    },
    async mergeState(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      if (!CHANGE.test(a.change)) return fail("the change number is not in a form Loki will send");
      const r = await run(["pr", "view", a.change, "--repo", t.slug, "--json", "state,headRefOid"], t.env, "gh pr view");
      if (!r.ok) return r;
      const j = r.json as { state?: unknown; headRefOid?: unknown }, st = String(j.state ?? "").toUpperCase();
      if (st !== "OPEN" && st !== "MERGED" && st !== "CLOSED") return { ok: false, reason: "gh pr view gave a state Loki does not know", retryable: false, unsure: true };
      return { ok: true, value: { state: st === "OPEN" ? "open" : st === "MERGED" ? "merged" : "closed", head: typeof j.headRefOid === "string" && /^[0-9a-f]{40}$/.test(j.headRefOid) ? j.headRefOid : null } };
    },
    async listChanges(a) {
      const t = target(a); if ("err" in t) return fail(t.err);
      const r = await run(["pr", "list", "--repo", t.slug, "--state", "open", "--limit", "1000", "--json", "number,url,title,headRefName,isDraft"], t.env, "gh pr list");
      if (!r.ok) return r;
      if (!Array.isArray(r.json)) return { ok: false, reason: "gh pr list returned no list", retryable: true, unsure: true };
      const rows = (r.json as { number?: unknown; url?: unknown; title?: unknown; headRefName?: unknown; isDraft?: unknown }[])
        .filter((x) => Number.isInteger(x.number) && typeof x.headRefName === "string" && (!a.branchPrefix || x.headRefName.startsWith(a.branchPrefix)))
        .map((x) => ({ change: String(x.number), url: typeof x.url === "string" && /^https:\/\//.test(x.url) ? x.url : null, title: text(x.title, 500), head: String(x.headRefName), draft: x.isDraft === true }));
      return { ok: true, value: rows };
    },
    /** gh lists an organisation's repositories and a person's alike, paging itself; only what the sign-in may read comes back. The address of each is made here
     *  from its owner/name, never taken from what GitHub sent. */
    async listRepositories(a): Promise<AdapterResult<Listed[]>> {
      const env = a.env ?? process.env, host = ghHost(env);
      if (!OWNER.test(a.owner)) return fail("the owner name is not one Loki will send to gh");
      if (host === null || a.host.toLowerCase() !== host) return fail("this is not the GitHub server gh is set to (GH_HOST), so it was not asked");
      const r = await gh(["repo", "list", a.owner, "--limit", "1000000", "--json", "nameWithOwner,isArchived,isFork,isEmpty,diskUsage"], env);
      if (r.code !== 0) {
        if (SIGNED_OUT.test(r.stderr)) return fail(`gh is not signed in on this machine, so GitHub cannot be reached. Sign it in with: ${loginCommand(host)}`);
        if (/could not resolve to an? (organization|user)|HTTP 404|not found/i.test(r.stderr)) return fail(`GitHub has no owner named ${a.owner} that this sign-in can see`);
        const limited = /rate limit|HTTP 429|secondary rate/i.test(r.stderr);
        return fail(`gh repo list failed (${limited ? "GitHub rate limit" : `gh exit ${r.code}`})`, limited || r.code !== 1);
      }
      let rows: unknown;
      try { rows = JSON.parse(r.stdout.slice(0, 100_000_000)); } catch { return { ok: false, reason: "gh repo list returned unreadable output", retryable: true, unsure: true }; }
      if (!Array.isArray(rows)) return { ok: false, reason: "gh repo list returned no list", retryable: true, unsure: true };
      const seen = new Set<string>(), listed: Listed[] = [];
      for (const x of rows as { nameWithOwner?: unknown; isArchived?: unknown; isFork?: unknown; isEmpty?: unknown; diskUsage?: unknown }[]) {
        const name = typeof x.nameWithOwner === "string" ? x.nameWithOwner : "";
        if (!SLUG.test(name) || seen.has(name.toLowerCase())) continue; // a name that is not owner/name is not a repository Loki will clone
        seen.add(name.toLowerCase());
        listed.push({ name, address: `https://${host}/${name}.git`, folder: null, archived: x.isArchived === true, fork: x.isFork === true, empty: x.isEmpty === true,
          size_kb: typeof x.diskUsage === "number" && Number.isFinite(x.diskUsage) && x.diskUsage >= 0 ? Math.round(x.diskUsage) : null });
      }
      return { ok: true, value: listed };
    },
    async event(a) {
      if (!signedBy(a.headers, a.body, a.secret)) return { ok: true, value: null };
      const low: Record<string, string> = {}; for (const [k, v] of Object.entries(a.headers)) low[k.toLowerCase()] = String(v);
      let n: unknown = null;
      try { const j = JSON.parse(a.body) as { pull_request?: { number?: unknown }; issue?: { number?: unknown }; number?: unknown }; n = j.pull_request?.number ?? j.issue?.number ?? j.number ?? null; } catch { return { ok: true, value: null }; }
      return { ok: true, value: { kind: (low["x-github-event"] ?? "").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) || "unknown", change: typeof n === "number" && Number.isInteger(n) && n > 0 ? String(n) : null } };
    },
  };
}

// C2 DELIVERY: the GitHub Actions pipeline observer (adapter.ts PipelineAdapter.observe). Read-only, through gh with a fixed argv and no shell
// (the Control Plane passes its repos.ts defaultGh, the CLI its own): two reads per pull request, `gh pr view` for the merge commit and
// `gh run list --commit` for the configured workflow's run on it. Everything GitHub returns is untrusted: ids must be digits, a status is mapped
// from a closed set, a URL is kept only when it is https://github.com/<repo>/actions/runs/<id>, and no text from GitHub reaches a shell.
export interface ObservedRun { id: string; status: "started" | "succeeded" | "failed"; url: string | null; startedAt: string | null }
export interface PipelineObservation { merged: boolean; mergeCommit: string; run: ObservedRun | null }
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
/** A gh failure in one short line: the rate limit named as such, never the raw stderr (it may echo a URL or token scope). */
export function ghFailure(what: string, r: { code: number; stderr: string }): AdapterResult<never> {
  const limited = /rate limit|HTTP 429|secondary rate/i.test(r.stderr);
  return { ok: false, reason: `${what} failed (${limited ? "GitHub rate limit" : `gh exit ${r.code}`})`, retryable: limited || r.code !== 1 };
}
export function githubActionsObserver(gh: GhExec, workflow: string): PipelineAdapter & { observe(a: { repo: string; pr: number }): Promise<AdapterResult<PipelineObservation | null>> } {
  return {
    system: "github_actions",
    enabled: () => true,
    async observe(a) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/.test(a.repo) || !Number.isInteger(a.pr) || a.pr < 1) return { ok: true, value: null };
      const v = await gh(["pr", "view", String(a.pr), "--repo", a.repo, "--json", "state,mergedAt,mergeCommit"]);
      if (v.code !== 0) return ghFailure("gh pr view", v);
      let pr: { state?: unknown; mergedAt?: unknown; mergeCommit?: { oid?: unknown } | null };
      try { pr = JSON.parse(v.stdout.slice(0, 100_000)) as typeof pr; } catch { return { ok: false, reason: "gh pr view returned unreadable output", retryable: true }; }
      const oid = typeof pr.mergeCommit?.oid === "string" && /^[0-9a-f]{40}$/.test(pr.mergeCommit.oid) ? pr.mergeCommit.oid : "";
      const merged = String(pr.state ?? "").toUpperCase() === "MERGED" && oid !== "";
      if (!merged) return { ok: true, value: { merged: false, mergeCommit: "", run: null } };
      const l = await gh(["run", "list", "--repo", a.repo, "--workflow", workflow, "--commit", oid, "--limit", "5", "--json", "databaseId,status,conclusion,url,createdAt,headSha"]);
      if (l.code !== 0) return ghFailure("gh run list", l);
      let runs: unknown;
      try { runs = JSON.parse(l.stdout.slice(0, 500_000)); } catch { return { ok: false, reason: "gh run list returned unreadable output", retryable: true }; }
      const first = Array.isArray(runs) ? (runs as Array<Record<string, unknown>>).find((r) => r && r.headSha === oid && (typeof r.databaseId === "number" || (typeof r.databaseId === "string" && /^\d{1,20}$/.test(r.databaseId)))) : undefined;
      if (!first) return { ok: true, value: { merged: true, mergeCommit: oid, run: null } };
      const id = String(first.databaseId);
      const st = String(first.status ?? "").toLowerCase(), con = String(first.conclusion ?? "").toLowerCase();
      const status: ObservedRun["status"] = st !== "completed" ? "started" : con === "success" ? "succeeded" : "failed";
      const url = typeof first.url === "string" && first.url.toLowerCase() === `https://github.com/${a.repo}/actions/runs/${id}`.toLowerCase() ? first.url : null;
      const startedAt = typeof first.createdAt === "string" && ISO.test(first.createdAt) ? first.createdAt : null;
      return { ok: true, value: { merged: true, mergeCommit: oid, run: { id, status, url, startedAt } } };
    },
  };
}
