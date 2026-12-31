// The one place a run start asks its Hub which model builds. New file: policy.ts is what a person allows and reaches no network, and supervisor.ts only calls.
// With no Hub, or with choosing turned off there, the policy comes back as it was.
import { catalogModelIds, catalogTierRank, roleModel } from "../../util/claude_model.ts";
import { hubHeaders, namedHub } from "../../util/credential_env.ts";
import { githubRepoFromUrl, readOriginUrl } from "../../util/engine_origin.ts";
import { chooseBuilder, type Choice } from "../../measures/choose.ts";
import { cachedRepoMap, repoCacheDir, repoKey } from "../../engine10/cache.ts";
import { buildRepoMap } from "../../engine10/repomap.ts";
import { safeGit } from "../../util/safe_git.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { policyRootDir } from "../../util/run_outputs.ts";
import { categoryOf } from "../../ship/change.ts";
import { footprintOf } from "../../ship/footprint.ts";
import { sameModel, startSettings, withinCeiling, type ModelPolicy } from "./policy.ts";

type Env = Record<string, string | undefined>;
export interface Chosen { policy: ModelPolicy; env: Env; choice: Choice | null }

/** The model a person or the project named for this run, or null when the start model is Loki's own default. */
function pinOf(env: Env, adapter: string, policy: ModelPolicy): { model: string; by: "person" | "project" } | null {
  const model = policy.build[0]!;
  if (policy.source === "file") return { model, by: "project" };
  const source = env["LOKI_SESSION_MODEL_SOURCE"];
  const byPerson = policy.source === "named" || source === "explicit" || source === "provider" || (env["LOKI_DEFAULT_SESSION_MODEL"] ?? "").trim() !== "" || roleModel("dev", env as NodeJS.ProcessEnv, adapter) !== undefined;
  return byPerson ? { model, by: "person" } : null;
}

/** The kind this task is likely to make, from the files it points at; null when that cannot be read, and for a bare reference, which names no file.
 *  The repository map is the one intake reads next (same cache, keyed by the HEAD tree), so it is walked once for both. No model call. */
function predictedKind(task: string, repoDir: string): string | null {
  if (!/\s/.test(task.trim())) return null;
  let map: (() => ReturnType<typeof buildRepoMap>) | undefined;
  try {
    const tree = safeGit(repoDir, ["rev-parse", "HEAD^{tree}"], { stdio: ["ignore", "pipe", "ignore"] }).trim();
    map = () => cachedRepoMap(repoCacheDir(repoKey(null, repoDir)), tree, () => buildRepoMap(repoDir));
  } catch { /* no commit yet: walked without the cache */ }
  const fp = footprintOf(task, repoDir, map);
  return fp ? categoryOf(fp.files) : null;
}

/** The practice builds of this repository, from the person's own checkout (a run in a worktree of its own holds none). Nothing on record: none is sent. */
async function practised(repoDir: string, repo: string): Promise<unknown[]> {
  try {
    const root = policyRootDir(repoDir);
    if (!repo || !existsSync(join(root, ".loki", "practice"))) return [];
    return (await import("../../measures/evidence.ts")).practiceBuilds(root, repo);
  } catch {
    return [];
  }
}

export async function chooseAtStart(o: StartAsk): Promise<Chosen> {
  const hub = await chooseFromHub(o);
  return hub.choice?.chosen ? hub : await triedHere(o, hub);
}
type StartAsk = { env: Env; provider: string; repoDir: string; runId: string; runModel: string; policy: ModelPolicy; task?: string };

/** A model raise a person is trying or kept in this repository (metrics/improve_loop.ts), applied only where neither a person, the project nor the
 *  Hub named the model, within the ceiling, and never to a model that checks the run. */
async function triedHere(o: StartAsk, hub: Chosen): Promise<Chosen> {
  const { policy, runModel } = o, r = (await import("../../metrics/improve_loop.ts")).liveRoute(o.repoDir, o.env as NodeJS.ProcessEnv);
  if (!r || pinOf(o.env, o.provider, policy) || !sameModel(policy.build[0]!, r.from) || !withinCeiling(o.env, r.to) || Object.values(policy.checker).some((c) => c.model !== "" && sameModel(c.model, r.to))) return hub;
  const usual = policy.build[0]!, choice: Choice = { model: r.to, chosen: true, from: "repository", because: `${r.state === "kept" ? "a person kept" : "a person is trying"} starting on it in this repository (${r.id})` };
  const next: ModelPolicy = { ...policy, build: [r.to, usual, ...policy.build.slice(1).filter((m) => !sameModel(m, r.to) && !sameModel(m, usual))], chosen: choice };
  return { policy: next, env: startSettings({ ...next, source: "file" }, o.env, runModel), choice };
}

async function chooseFromHub(o: StartAsk): Promise<Chosen> {
  const { provider, policy, runModel } = o, env = o.env as NodeJS.ProcessEnv;
  const unchanged: Chosen = { policy, env: {}, choice: null };
  if (env["LOKI_CONTROL"] === "0" && !env["LOKI_CONTROL_URL"]) return unchanged;
  let url: string | null = namedHub(env);
  if (!url) { try { url = await (await import("../../../../packages/control-plane/src/shipper/discover.ts")).discoverControlUrl(env); } catch { url = null; } }
  if (!url) return unchanged;
  const usual = policy.build[0]!;
  const pinned = pinOf(o.env, provider, policy);
  const stay = (because: string): Chosen => {
    const choice: Choice = { model: usual, chosen: false, from: "usual", because };
    return { policy: { ...policy, chosen: choice }, env: {}, choice };
  };
  const repo = githubRepoFromUrl(readOriginUrl(o.repoDir)) ?? "";
  const body = {
    repo,
    run: o.runId,
    usual,
    pinned,
    runnable: catalogModelIds(provider).filter((m) => catalogTierRank(m, provider) !== null && withinCeiling(o.env, m)),
  };
  let choice: Choice;
  try {
    // the limit every start question to a Hub has (e10ext/budget_cap.ts askHub)
    const ask = (more: object) => fetch(`${url!.replace(/\/+$/, "")}/v1/choose`, { method: "POST", headers: { ...hubHeaders(env, url!), "content-type": "application/json" }, body: JSON.stringify({ ...body, ...more }), signal: AbortSignal.timeout(5000) });
    // The files and the practice record are read only where the switch is on, so a run with it off waits for neither.
    let r = await ask(pinned ? {} : { peek: true });
    if (r.status === 404) return unchanged; // an older Hub
    if (!r.ok) return stay(`the Hub answered ${r.status}, so the usual model is used`);
    let said = (await r.json()) as { on?: boolean; choice?: Choice };
    if (said.on === false) return unchanged;
    if (said.on === true) {
      const kind = o.task ? predictedKind(o.task, o.repoDir) : null, practice = await practised(o.repoDir, repo);
      r = await ask({ ...(kind ? { kind } : {}), ...(practice.length ? { practice } : {}) });
      if (!r.ok) return stay(`the Hub answered ${r.status}, so the usual model is used`);
      said = (await r.json()) as { choice?: Choice };
    } // a Hub that does not know peek has answered with its choice
    choice = said.choice as Choice;
  } catch {
    return stay("the Hub did not answer, so the usual model is used");
  }
  if (!choice || typeof choice.model !== "string") return stay("the Hub's answer could not be read, so the usual model is used");
  if (choice.from === "off") return unchanged;
  if (pinned && !sameModel(choice.model, usual)) return stay("this run is pinned to it, and the Hub named another");
  if (!choice.chosen || sameModel(choice.model, usual)) return { policy: { ...policy, chosen: choice }, env: {}, choice };
  // the Hub's word is checked here: only a model this run offered, and never one that checks its work
  if (!body.runnable.some((m) => sameModel(m, choice.model))) return stay("the Hub named a model this run may not use, so the usual model is used");
  if (Object.values(policy.checker).some((c) => c.model !== "" && sameModel(c.model, choice.model))) return stay("the Hub named a model that checks this run, so the usual model is used");
  // An explicitly supplied local comparison is an additional gate, not a
  // substitute for Hub policy. Never send the report to the Hub.
  const raw = env.LOKI_MODEL_COHORT;
  if (raw !== undefined) {
    let report: unknown;
    try { report = raw.length <= 512_000 ? JSON.parse(raw) : null; } catch { report = null; }
    const compared = chooseBuilder({ on: true, pinned, usual, runnable: body.runnable, never: [], repoRows: [], orgRows: [],
      kind: o.task ? predictedKind(o.task, o.repoDir) : null, cohort: { report, repo, now: Date.now() } });
    if (!compared.chosen || !sameModel(compared.model, choice.model)) return stay(compared.chosen ? "the Hub suggestion differs from the reviewed peer" : compared.because);
    choice = compared;
  }
  // the chosen model first and the usual one next, so the path for a model that stalls or stops answering falls back to it and writes that down
  const build = [choice.model, usual, ...policy.build.slice(1).filter((m) => !sameModel(m, choice.model) && !sameModel(m, usual))];
  const next: ModelPolicy = { ...policy, build, chosen: choice };
  return { policy: next, env: startSettings({ ...next, source: "file" }, o.env, runModel), choice };
}
