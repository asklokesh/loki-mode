// Production through the company's own pipeline (#1013). Loki starts the workflow the target names, finds the one run it started by the id it passed, and
// watches it to its end. It never runs the deploy itself. The credential is a short-lived token from the broker, given to these gh calls only: the
// person's own gh sign-in is not read. New file: integrations/github.ts observes runs of a merged pull request; nothing started one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { originRepo } from "../integrations/delivery.ts";
import type { DeployProvider, DeployRequest, DeployResult } from "./providers.ts";
import { runStep } from "./secrets.ts";

export const PIPELINE_TOKEN = "PIPELINE_TOKEN";
/** The job or step name a workflow gives whatever writes to the target. */
export const DEPLOY_STEP = "loki-deploy";
interface Run { headBranch?: string; attempt?: number; databaseId: number; status: string; conclusion: string | null; displayTitle: string; url: string }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const failed = (note: string, run?: Run): DeployResult => ({ ok: false, ref: run ? String(run.databaseId) : null, url: null, note });

type Named = { name?: string; conclusion?: string };
/** True only when the run's own job record shows that everything named loki-deploy was skipped, in its one and only attempt. */
function neverStarted(got: { code: number; stdout: string }): boolean {
  try {
    const run = JSON.parse(got.stdout) as { attempt?: number; jobs?: (Named & { steps?: Named[] })[] };
    const marked = run.jobs!.flatMap(j => [j, ...(j.steps ?? [])]).filter(x => x.name === DEPLOY_STEP);
    return got.code === 0 && run.attempt === 1 && marked.length > 0 && marked.every(x => x.conclusion === "skipped");
  } catch { return false; }
}

async function throughPipeline(r: DeployRequest, action: "deploy" | "rollback" | "limit", percent?: number): Promise<DeployResult> {
  const spec = r.target.pipeline;
  const repo = spec?.repo ?? originRepo(r.repoDir);
  if (!spec || !repo) return failed("the target names no pipeline workflow, or this repository has no GitHub remote");
  const signed = !!spec.image_signer;
  let run: Run | undefined;
  const unknown = (): DeployResult => ({ ...failed("Could not confirm one matching pipeline invocation. Reconcile the original deployment before continuing.", run), unsure: true });
  if ((r.resumePipeline && !signed) || (signed && (!spec.ref || !spec.repo || !r.image_digest ||
      !/^sha256:[a-f0-9]{64}$/.test(r.image_digest) || !/^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(r.id)))) return unknown();
  // Scope the bounded inventory to this dispatch day and later. IDs carry UTC dates.
  const since = [r.id.slice(5, 9), r.id.slice(9, 11), r.id.slice(11, 13)].join("-");
  const title = [action, r.target.name, r.environment, r.commit, r.image_digest, r.id].join(" ");
  const guarded = action === "rollback" && spec.guarded_rollback === true;
  const expected = guarded ? r.expectedDeployment : undefined;
  if (guarded && (!expected || typeof expected.commit !== "string" || !/^(?!0+$)[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(expected.commit) ||
      typeof expected.deploy !== "string" || !/^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(expected.deploy)))
    return failed("Guarded rollback requires the installed commit and its Loki deployment ID.");
  const token = r.secrets[PIPELINE_TOKEN];
  if (!token) return failed(`no ${PIPELINE_TOKEN} is stored for ${r.environment}: loki deploy secrets form --target ${r.target.name} --environment ${r.environment} --name ${PIPELINE_TOKEN} --step deploy --expires 1h`);
  const emptyConfig = mkdtempSync(join(tmpdir(), "loki-gh-"));
  const gh = async (args: string[]) => runStep(["gh", ...args], { cwd: r.repoDir, secrets: { GH_TOKEN: token }, extra: { GH_CONFIG_DIR: emptyConfig, GH_PROMPT_DISABLED: "1" }, timeoutMs: 60_000 });
  try {
    // The workflow checks both values at the provider write, including when the same commit was installed again.
    const inputs = { environment: r.environment, commit: r.commit, action,
      ...(expected ? { expected_commit: expected.commit, expected_loki_id: expected.deploy } : {}),
      ...(signed ? { loki_target: r.target.name, image_digest: r.image_digest! } : {}), loki_id: r.id,
      // A workflow that does not declare limit_percent is refused by GitHub, so a limited run is never taken for a full deploy.
      ...(action === "limit" ? { limit_percent: String(percent) } : {}) };
    if (!r.resumePipeline) {
      const start = await gh(["workflow", "run", spec.workflow, "--repo", repo, ...(spec.ref ? ["--ref", spec.ref] : []), ...Object.entries(inputs).flatMap(([k, v]) => ["-f", `${k}=${v}`])]);
      // A failed acknowledgment can follow a successful dispatch. Only the original invocation may be watched.
      if (start.code !== 0) {
        const detail = (start.stderr || start.stdout).trim().split("\n")[0] ?? "";
        const rejected = /(?:^|: )HTTP (?:400|401|403|404|422)(?::|\s|$)/.test(detail);
        if (signed || guarded || !rejected) return unknown();
        return failed(`the pipeline rejected dispatch: ${detail.slice(0, 200)}`);
      }
    }
    const every = (spec.poll_s ?? 10) * 1000;
    const watch = (spec.watch_s ?? 1800) * 1000;
    const until = Date.now() + watch;
    const findBy = Date.now() + Math.min(180_000, watch);
    for (;;) {
      const list = await gh(["run", "list", "--repo", repo, "--workflow", spec.workflow, "--event", "workflow_dispatch",
        ...(signed ? ["--branch", spec.ref!, "--created", ">=" + since] : []), "--limit", signed ? "100" : "30", "--json",
        "databaseId,status,conclusion,displayTitle,url" + (signed ? ",headBranch,attempt" : "")]);
      let matches: Run[] = [];
      try {
        const rows = list.code === 0 ? JSON.parse(list.stdout) as Run[] : null;
        // A full page can hide a duplicate. Never attach on a partial inventory.
        if (signed && (!Array.isArray(rows) || rows.length >= 100 || rows.some(x => typeof x?.displayTitle !== "string"))) return unknown();
        matches = rows?.filter(x => typeof x?.displayTitle === "string" && x.displayTitle.split(/\s+/).includes(r.id)) ?? [];
      } catch { if (signed) return unknown(); }
      const mine = matches[0];
      if (signed && (mine ? mine.displayTitle !== title || mine.headBranch !== spec.ref || mine.attempt !== 1 ||
          (r.pipelineRun && String(mine.databaseId) !== r.pipelineRun) : r.resumePipeline || run)) return unknown();
      if (mine && (matches.length !== 1 || !Number.isSafeInteger(mine.databaseId) || mine.databaseId <= 0 ||
          (run && run.databaseId !== mine.databaseId)))
        return { ...failed(`The workflow did not identify a unique run for ${r.id}. Check the deployment before continuing.`, run), unsure: true };
      run = mine ?? run;
      if (run?.status === "completed") break;
      if (!run && Date.now() >= findBy) return { ...failed(`the pipeline was started, but none of its runs names ${r.id}: put \${{ inputs.loki_id }} in the workflow's run-name. What it did is not known`), unsure: true };
      if (Date.now() >= until) return { ...failed("the pipeline was still running when the watch ended: what it did is not known", run), unsure: true };
      await sleep(every);
    }
    if (signed && !["success", "failure"].includes(run.conclusion ?? "")) return unknown();
    const ok = run.conclusion === "success";
    // A run that did not succeed may have written part of its change. Only its job record can show that the write never began.
    const untouched = !ok && neverStarted(await gh(["run", "view", String(run.databaseId), "--repo", repo, "--json", "attempt,jobs"]));
    const url = r.target.url?.[r.environment] ?? null;
    const check = ok ? ", and what serves is not confirmed" : untouched ? `. No step named ${DEPLOY_STEP} started. That means nothing was written only if every step that writes to the target has that name`
      : `. It may have written part of its change: check in that run what ran${url ? ` and what is serving at ${url}` : " and what is serving"}. Naming the writing job or step ${DEPLOY_STEP} settles a failure before it`;
    return { ok, ...(signed && ok ? { image_digest: r.image_digest } : {}), ref: String(run.databaseId), url,
      ...(!ok && !untouched ? { unsure: true as const, ended: true as const } : {}),
      note: `the pipeline ${spec.workflow} ended ${run.conclusion ?? "with no result"} (${run.url})${check}` };
  } finally {
    rmSync(emptyConfig, { recursive: true, force: true });
  }
}

/** The original run of an earlier invocation, only read. null: it could not be read or did not name itself once. */
export async function readPipelineRun(r: Pick<DeployRequest, "target" | "repoDir" | "secrets">, invocation: string): Promise<{ status: string; conclusion: string | null; url: string } | null> {
  const spec = r.target.pipeline, repo = spec?.repo ?? originRepo(r.repoDir), token = r.secrets[PIPELINE_TOKEN];
  if (!spec || !repo || !token) return null;
  const emptyConfig = mkdtempSync(join(tmpdir(), "loki-gh-"));
  try {
    const list = await runStep(["gh", "run", "list", "--repo", repo, "--workflow", spec.workflow, "--event", "workflow_dispatch", "--limit", "100", "--json", "status,conclusion,displayTitle,url"],
      { cwd: r.repoDir, secrets: { GH_TOKEN: token }, extra: { GH_CONFIG_DIR: emptyConfig, GH_PROMPT_DISABLED: "1" }, timeoutMs: 60_000 });
    const mine = list.code === 0 ? (JSON.parse(list.stdout) as Run[]).filter((x) => x.displayTitle.split(/\s+/).includes(invocation)) : [];
    const going = mine.find((x) => x.status !== "completed"), one = going ?? (mine.length === 1 ? mine[0] : undefined);
    return one ? { status: one.status, conclusion: one.conclusion, url: one.url } : null;
  } catch {
    return null;
  } finally {
    rmSync(emptyConfig, { recursive: true, force: true });
  }
}

export const pipelineDeploy: DeployProvider & { limited(r: DeployRequest, percent: number): Promise<DeployResult> } = {
  name: "pipeline",
  rehearsal: false,
  guardedRollback: target => target.pipeline?.guarded_rollback === true,
  deploy: (r) => throughPipeline(r, "deploy"),
  limited: (r, percent) => throughPipeline(r, "limit", percent),
  rollback: (r) => throughPipeline(r, "rollback"),
  secretNames: [PIPELINE_TOKEN],
};
