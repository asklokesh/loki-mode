// Kubernetes as the open default deploy target: it runs anywhere kubectl reaches a cluster. A deploy sets the image of one deployment to the commit's image and
// waits for the rollout; a rollback sets the image of the earlier commit. The kubectl calls run through the secrets step (runStep) with the deploy step's
// values only, so a kubeconfig or token is read from the broker and never from the person's environment.
import { runStep } from "../secrets.ts";
import type { DeployPlan, DeployProvider, DeployRequest, DeployResult } from "../providers.ts";

const ROLLOUT_S = 300;
const line = (s: string): string => s.trim().split("\n")[0]!.slice(0, 200);

async function setImage(r: DeployRequest, going: string): Promise<DeployResult> {
  const no = (note: string, more: Partial<DeployResult> = {}): DeployResult => ({ ok: false, ref: null, url: null, note, ...more });
  const k = r.target.kubernetes;
  if (!k) return no(`target ${r.target.name} names no kubernetes block (namespace, deployment, image) in .loki/policies.json`);
  if (!k.image.includes("{commit}")) return no(`the image of target ${r.target.name} does not hold {commit}, so this build has no image of its own`);
  const here = (s: string): string => s.replaceAll("{environment}", r.environment);
  const image = here(k.image).replaceAll("{commit}", r.commit);
  const deployment = here(k.deployment);
  const namespace = here(k.namespace);
  const base = ["kubectl", ...(k.context ? ["--context", here(k.context)] : []), "-n", namespace];
  const seconds = k.rollout_s ?? ROLLOUT_S;
  const run = (argv: string[], timeoutMs: number) => runStep(argv, { cwd: r.repoDir, secrets: r.secrets, timeoutMs, env: r.env });
  const set = await run([...base, "set", "image", `deployment/${deployment}`, `${k.container ? here(k.container) : deployment}=${image}`], 60_000);
  if (set.code !== 0) return no(`kubectl could not set the image: ${line(set.stderr || set.stdout) || `exit ${set.code}`}`, { exit: set.code });
  const seen = await run([...base, "rollout", "status", `deployment/${deployment}`, `--timeout=${seconds}s`], (seconds + 30) * 1000);
  if (seen.code !== 0) return no(`the image was set and the rollout did not finish: ${line(seen.stderr || seen.stdout) || `exit ${seen.code}`}. What the cluster did is not known`, { exit: seen.code, unsure: true });
  return { ok: true, ref: r.id, url: r.target.url?.[r.environment] ?? null, note: `${going} ${r.commit.slice(0, 12)} in ${r.environment}: deployment ${deployment} rolled out in ${namespace}`, exit: 0 };
}

/** What a deploy would change: the image it would set on which deployment in which namespace, and the image there now when kubectl can read it. Reads only. */
async function planImage(r: DeployRequest): Promise<DeployPlan> {
  const k = r.target.kubernetes;
  if (!k) return { ok: false, changes: [], note: `target ${r.target.name} names no kubernetes block (namespace, deployment, image) in .loki/policies.json` };
  if (!k.image.includes("{commit}")) return { ok: false, changes: [], note: `the image of target ${r.target.name} does not hold {commit}, so this build has no image of its own` };
  const here = (s: string): string => s.replaceAll("{environment}", r.environment);
  const image = here(k.image).replaceAll("{commit}", r.commit);
  const deployment = here(k.deployment), namespace = here(k.namespace), container = k.container ? here(k.container) : deployment;
  const base = ["kubectl", ...(k.context ? ["--context", here(k.context)] : []), "-n", namespace];
  const got = await runStep([...base, "get", "deployment", deployment, "-o", "json"], { cwd: r.repoDir, secrets: r.secrets, timeoutMs: 30_000, env: r.env });
  if (got.code === 127) return { ok: false, changes: [], note: `kubectl did not start (${line(got.stderr) || "it is not on this machine"}), so nothing is known about the cluster and a deploy would not work either` };
  let now: string | null = null;
  if (got.code === 0) {
    try {
      const cs = (JSON.parse(got.stdout) as { spec?: { template?: { spec?: { containers?: { name: string; image: string }[] } } } }).spec?.template?.spec?.containers ?? [];
      now = (cs.find((c) => c.name === container) ?? (cs.length === 1 ? cs[0] : undefined))?.image ?? null;
    } catch { now = null; }
  }
  const where = `deployment ${deployment} in ${namespace}`;
  if (now === image) return { ok: true, changes: [], note: `${where} already runs ${image}` };
  const change = `set the image of ${where} to ${image}${now ? ` (it runs ${now} now)` : ""}`;
  return { ok: true, changes: [change], note: now ? "read from the cluster; nothing was changed" : `the image there now could not be read (${line(got.stderr || got.stdout) || `kubectl exit ${got.code}`}); nothing was changed` };
}

export const kubernetesDeploy: DeployProvider = {
  name: "kubernetes",
  rehearsal: false,
  deploy: (r) => setImage(r, "rolled out"),
  rollback: (r) => setImage(r, "went back to"),
  plan: planImage,
};
