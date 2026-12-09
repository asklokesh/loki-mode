// A3: the GitHub source-control adapter (adapter.ts SourceControlAdapter). It wraps, and does not replace, the credentialed push child
// autonomy/lib/engine10-push.sh through the helpers the pr stage already uses (engine10/stages/pr.ts runPushPr, runPrReady, runReceiptStatus):
// the same pinned origin, token scoping, timeouts and URL checks. The pr stage keeps calling those helpers directly inside util/outbox.ts runOnce,
// byte for byte as before; this adapter is the interface later lanes (campaigns, delivery) call. A gitlab.com origin is routed by runPushPr itself.
import type { AdapterResult, PipelineAdapter, SourceControlAdapter } from "./adapter.ts";
import { DEFAULT_PUSH_SH, runPrReady, runPushPr, runReceiptStatus } from "../engine10/stages/pr.ts";

/** scriptPath: the push script (tests inject a stub). Failures are final for the call (the script's own exit reason); a caller that wants retries spools them. */
export function githubAdapter(o: { scriptPath?: string; gitlabScriptPath?: string } = {}): SourceControlAdapter {
  const scriptPath = o.scriptPath ?? DEFAULT_PUSH_SH;
  return {
    system: "github",
    openOrUpdatePr(a): AdapterResult<{ url: string; existing: boolean | null; local: boolean }> {
      const r = runPushPr({ ...a, scriptPath, ...(o.gitlabScriptPath ? { gitlabScriptPath: o.gitlabScriptPath } : {}) });
      return r.ok ? { ok: true, value: { url: r.url, existing: r.existing, local: r.localOk } } : { ok: false, reason: r.reason, retryable: false };
    },
    updatePr(a): AdapterResult {
      const r = runPrReady({ ...a, scriptPath });
      return r.ok ? { ok: true, value: undefined } : { ok: false, reason: r.reason, retryable: false };
    },
    setStatus(a): AdapterResult {
      return runReceiptStatus({ ...a, scriptPath }) ? { ok: true, value: undefined } : { ok: false, reason: "commit status loki/receipt not set", retryable: false };
    },
  };
}

// C2 DELIVERY: the GitHub Actions pipeline observer (adapter.ts PipelineAdapter.observe). Read-only, through gh with a fixed argv and no shell
// (the Control Plane passes its repos.ts defaultGh, the CLI its own): two reads per pull request, `gh pr view` for the merge commit and
// `gh run list --commit` for the configured workflow's run on it. Everything GitHub returns is untrusted: ids must be digits, a status is mapped
// from a closed set, a URL is kept only when it is https://github.com/<repo>/actions/runs/<id>, and no text from GitHub reaches a shell.
export type GhExec = (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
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
