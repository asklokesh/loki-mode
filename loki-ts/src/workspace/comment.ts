// Workspaces: the integration result as one comment on each repo's pull request for the run branch, and the links between sibling PRs.
// No model call. Uses the `gh` CLI with the caller's own environment, so a token is read by gh itself and never placed in argv, the comment body
// or a log line. Best effort: it never throws and never changes the run's exit code. LOKI_WORKSPACE_COMMENT=0 turns it off.
// Ported from autonomy/lib/workspace_comment.py.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { actCtxOf, commentAct } from "../engine10/acts.ts";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const GH_TIMEOUT_MS = 60_000;
export interface PrLink { number: number; url: string; draft: boolean }
export interface Evidence { status?: string; exit_code?: number | null; note?: string; heads?: Record<string, string | null>; outcomes?: Record<string, string>; log_sha256?: string | null; [k: string]: unknown }

/** The label for integration evidence. Only a clean exit 0 reads as PASSED. */
export function verdict(ev: Evidence): string {
  if (String(ev.note ?? "").toLowerCase().includes("timeout")) return "TIMEOUT";
  if (ev.status === "passed" && ev.exit_code === 0) return "PASSED";
  if (ev.status === "not_configured") return "NOT CONFIGURED";
  return "FAILED";
}

const sortedKeys = (...sets: Array<Iterable<string>>): string[] => [...new Set(sets.flatMap((s) => [...s]))].sort();

export function render(wsName: string, runId: string, repo: string, ev: Evidence, links?: Record<string, PrLink>): string {
  const heads = ev.heads ?? {}, outcomes = ev.outcomes ?? {};
  const lines = ["<!-- loki-workspace -->", `Loki workspace \`${wsName}\` run \`${runId}\``, "", `Integration: **${verdict(ev)}** (exit code ${ev.exit_code === null || ev.exit_code === undefined ? "None" : ev.exit_code})`, "", "| Repo | Outcome | Head SHA |", "| --- | --- | --- |"];
  for (const r of sortedKeys(Object.keys(heads), Object.keys(outcomes))) {
    const o = outcomes[r] ?? "unknown";
    lines.push(`| ${r}${r === repo ? " (this PR)" : ""} | ${o === "ok" ? "ok" : String(o).replace(/\|/g, "/")} | ${heads[r] || "none"} |`);
  }
  if (ev.log_sha256) lines.push("", `Integration log sha256: \`${ev.log_sha256}\``);
  if (links !== undefined) {
    lines.push("", "Linked PRs:");
    for (const r of sortedKeys(Object.keys(links), Object.keys(heads), Object.keys(outcomes))) {
      const pr = links[r];
      lines.push(pr ? `- ${r}: ${pr.url}${r === repo ? " (this PR)" : ""}${pr.draft ? " (draft)" : ""}` : `- ${r}: no open PR`);
    }
  }
  lines.push("", "Integration evidence is not part of the Seal.");
  return `${lines.join("\n")}\n`;
}

const gh = (args: string[], cwd: string): { status: number | null; stdout: string } => {
  const r = spawnSync("gh", args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: GH_TIMEOUT_MS });
  return { status: r.status, stdout: r.stdout ?? "" };
};

/** { repo: {number, url, draft} } for each repo with an open PR on its run branch. Never throws. */
export function findPrs(worktrees: Record<string, string>): Record<string, PrLink> {
  const found: Record<string, PrLink> = {};
  for (const repo of Object.keys(worktrees).sort()) {
    const wt = worktrees[repo]!;
    try {
      const b = spawnSync("git", ["-C", wt, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", timeout: GH_TIMEOUT_MS });
      const branch = b.status === 0 ? b.stdout.trim() : "";
      if (!branch || branch === "HEAD") continue;
      const r = gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "open", "--json", "number,url,isDraft", "--jq", ".[0]"], wt);
      const d = r.status === 0 && r.stdout.trim() ? (JSON.parse(r.stdout) as { number?: unknown; url?: unknown; isDraft?: unknown }) : null;
      if (d && Number.isInteger(d.number) && typeof d.url === "string") found[repo] = { number: d.number as number, url: d.url, draft: Boolean(d.isDraft) };
    } catch { /* this repo has no usable PR */ }
  }
  return found;
}

/** One comment per repo that has an open PR on its run branch. Never throws. With a run (LOKI_E10_RUN_ID) each comment goes through the action ledger and the
 *  answer is a promise of the count; with none it sends at once and returns the count, as before. */
export function postComments(wsName: string, runId: string, runDir: string, worktrees: Record<string, string>, ev: Evidence, say: (s: string) => void, links?: Record<string, PrLink>): number | Promise<number> {
  if (process.env["LOKI_WORKSPACE_COMMENT"] === "0") return 0;
  let posted = 0;
  const bodyOf = (repo: string, l: Record<string, PrLink>): string => render(wsName, runId, repo, ev, l);
  const sendFile = (repo: string, num: string, text: string): { status: number | null } => {
    const dir = mkdtempSync(join(runDir || tmpdir(), "comment-"));
    try { const body = join(dir, "comment.md"); writeFileSync(body, text, { mode: 0o600 }); return gh(["pr", "comment", num, "--repo", repo, "--body-file", body], worktrees[repo]!); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  try {
    const l = links ?? findPrs(worktrees);
    const first = Object.keys(worktrees)[0], c0 = first ? actCtxOf(worktrees[first]!) : null;
    if (c0) {
      return (async (): Promise<number> => {
        for (const repo of Object.keys(worktrees).sort()) {
          try {
            if (!(repo in l)) continue;
            const num = String(l[repo]!.number), text = bodyOf(repo, l);
            const r = await commentAct(c0, { act: "pr.comment", step: "workspace", target: `${repo}#${num}`, body: text,
              send: (b) => { const x = sendFile(repo, num, b); if (x.status !== 0) throw new Error(`gh exit ${x.status}`); },
              bodies: () => { const v = gh(["pr", "view", num, "--repo", repo, "--json", "comments"], worktrees[repo]!); if (v.status !== 0) throw new Error("gh could not read the comments"); return ((JSON.parse(v.stdout) as { comments?: { body?: string }[] }).comments ?? []).map((c) => String(c.body ?? "")); } });
            if (r.outcome === "done") posted++;
            else say(`workspace: comment on ${repo}#${num} ${r.outcome === "unknown" ? "may not have been sent" : "was not sent"}`);
          } catch (e) { say(`workspace: comment for ${repo} skipped (${(e as Error).name})`); }
        }
        return posted;
      })();
    }
    for (const repo of Object.keys(worktrees).sort()) {
      try {
        if (!(repo in l)) continue;
        const num = String(l[repo]!.number);
        const c = sendFile(repo, num, bodyOf(repo, l));
        if (c.status === 0) posted++;
        else say(`workspace: comment on ${repo}#${num} failed (gh exit ${c.status})`);
      } catch (e) { say(`workspace: comment for ${repo} skipped (${(e as Error).name})`); }
    }
  } catch (e) { say(`workspace: commenting skipped (${(e as Error).name})`); }
  return posted;
}
