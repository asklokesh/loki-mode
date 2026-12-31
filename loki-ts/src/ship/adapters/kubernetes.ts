// The installation ID travels with the Pod template so even a second rollout of the same image has its own identity.
// kubectl runs through runStep with just the deploy step's secrets. Never include a cluster document or error in an audit note.
import { isDeepStrictEqual } from "node:util";
import { runStep, type StepRun } from "../secrets.ts";
import { digest, type DeployPlan, type DeployProvider, type DeployRequest, type DeployResult } from "../providers.ts";

const ROLLOUT_S = 300;
const ID = "autonomi.dev/deployment-id", UID = "autonomi.dev/deployment-uid";
const hasText = (v: unknown): v is string => typeof v === "string" && !!v.trim();

function destination(r: DeployRequest) {
  const k = r.target.kubernetes;
  if (!k) return { problem: `target ${r.target.name} names no kubernetes block (namespace, deployment, image) in .loki/policies.json` };
  if (!k.image.includes("{commit}")) return { problem: `the image of target ${r.target.name} does not hold {commit}, so this build has no image of its own` };
  const validDigest = (value: unknown) => value === undefined
    ? k.image_signer === undefined
    : typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
  if (!validDigest(r.image_digest) || (r.expectedDeployment && !validDigest(r.expectedDeployment.image_digest)))
    return { problem: "A Kubernetes image digest must be sha256 followed by a colon and 64 lowercase hex digits." };
  const here = (s: string): string => s.replaceAll("{environment}", r.environment);
  const image = (commit: string, pin?: string): string =>
    here(k.image).replaceAll("{commit}", commit) + (pin ? "@" + pin : "");
  const deployment = here(k.deployment), namespace = here(k.namespace), container = k.container ? here(k.container) : deployment;
  const base = ["kubectl", ...(k.context ? ["--context", here(k.context)] : []), "-n", namespace];
  const run = (argv: string[], timeoutMs: number) => runStep([...base, ...argv], { cwd: r.repoDir, secrets: r.secrets, timeoutMs, env: r.env });
  return { deployment, namespace, container, image, run, seconds: k.rollout_s ?? ROLLOUT_S };
}
type Destination = Extract<ReturnType<typeof destination>, { deployment: string }>;

interface Deployment {
  kind: string;
  metadata: { name: string; namespace: string; uid: string; resourceVersion: string; deletionTimestamp?: string; generation: number };
  spec: {
    paused?: boolean; replicas: number;
    template: { metadata: { annotations?: Record<string, string> }; spec: { containers: { name: string; image: string }[] } };
  };
  status?: { observedGeneration: number; replicas: number; updatedReplicas: number; readyReplicas: number; availableReplicas: number; unavailableReplicas?: number };
}

async function readDeployment(d: Destination) {
  return deploymentFrom(d, await d.run(["get", "deployment", d.deployment, "-o", "json"], 30_000));
}

function deploymentFrom(d: Destination, got: StepRun) {
  const failed = { code: got.code, current: null };
  if (got.code !== 0) return failed;
  try {
    const { kind, metadata: m, spec, status } = JSON.parse(got.stdout) as Deployment;
    if (kind !== "Deployment" || m.name !== d.deployment || m.namespace !== d.namespace || m.deletionTimestamp ||
        !hasText(m.uid) || !hasText(m.resourceVersion) || !Number.isSafeInteger(m.generation) || m.generation <= 0 || spec.paused) return failed;
    const cs = spec.template.spec.containers, tags = spec.template.metadata.annotations;
    if (!Array.isArray(cs) || cs.filter((c) => c.name === d.container).length !== 1) return failed;
    const index = cs.findIndex((c) => c.name === d.container), image = cs[index]!.image;
    if (!hasText(image) || (tags != null && (typeof tags !== "object" || Array.isArray(tags)))) return failed;
    // rollout status can follow a replacement rollout. Read the fully observed generation and all replicas together.
    const n = spec.replicas;
    const healthy = status?.observedGeneration === m.generation &&
      Number.isSafeInteger(n) && n > 0 && status.replicas === n && status.updatedReplicas === n &&
      status.readyReplicas === n && status.availableReplicas === n && (status.unavailableReplicas ?? 0) === 0;
    return { code: got.code, current: { uid: m.uid, version: m.resourceVersion, generation: m.generation, template: spec.template, index, image, tags, healthy } };
  } catch { return failed; }
}
type Current = NonNullable<Awaited<ReturnType<typeof readDeployment>>["current"]>;

function installed(c: Current, d: Destination, commit: string, id: string, pin?: string, template?: string): boolean {
  // Older records have only the original two markers. New records keep the
  // admitted template across restarts, independently of replica count.
  return hasText(commit) && hasText(id) && c.image === d.image(commit, pin) && c.tags?.[ID] === id && c.tags[UID] === c.uid &&
    (template === undefined || template === digest(c.template));
}

async function owns(r: DeployRequest): Promise<boolean> {
  const d = destination(r);
  if (d.problem !== undefined) return false;
  const { current } = await readDeployment(d);
  return !!current?.healthy && installed(current, d, r.commit, r.id, r.image_digest, r.template_sha256);
}

function priorConflict(was: Current, d: Destination, expected: DeployRequest["expectedDeployment"]): string | null {
  // Read-only legacy markers can identify an image, but a second controller
  // may preserve both markers while changing another container or its config.
  if (!expected) return was.tags && (Object.hasOwn(was.tags, ID) || Object.hasOwn(was.tags, UID))
    ? "This Deployment already has an installation marker. Reconcile its active record before deploying. Nothing was changed." : null;
  if (!hasText(expected.template_sha256))
    return "The original Kubernetes Pod template fingerprint is missing. Reconcile the active installation before changing it.";
  return installed(was, d, expected.commit, expected.deploy, expected.image_digest, expected.template_sha256)
    ? null : "The Kubernetes installation changed. Reconcile it before trying again.";
}

const beforePatch = Object.freeze({ ok: false, ref: null, url: null,
  note: "The rollout could not confirm authorization before the Kubernetes write. Nothing was changed." } as const);
const deployImage = (r: DeployRequest) => setImage(r, false);
/** Only a refusal from this adapter before invoking patch establishes that no write was sent. */
export function refusedBeforePatch(provider: DeployProvider, result: DeployResult): boolean {
  return provider === kubernetesDeploy && provider.deploy === deployImage && result === beforePatch;
}

async function setImage(r: DeployRequest, rollback: boolean): Promise<DeployResult> {
  const no = (note: string, more: Partial<DeployResult> = {}): DeployResult => ({ ok: false, ref: null, url: null, note, ...more });
  const d = destination(r);
  if (d.problem !== undefined) return no(d.problem);
  if (!hasText(r.id) || !hasText(r.commit)) return no("A Kubernetes rollout needs a commit and deployment ID.");
  const expected = r.expectedDeployment;
  if (rollback && !expected) return no("A Kubernetes rollback needs the current commit and deployment ID.");
  const { current: was, code } = await readDeployment(d);
  if (!was) return no("kubectl could not identify the active Deployment and named container. Nothing was changed.", code ? { exit: code } : {});
  const refusal = priorConflict(was, d, expected);
  if (refusal) return no(refusal);

  // Test and write on the API server in a single request. Never retry against a new resourceVersion without a fresh decision.
  const container = `/spec/template/spec/containers/${was.index}`, tags = "/spec/template/metadata/annotations";
  const idPath = tags + "/" + ID.replace("/", "~1"), uidPath = tags + "/" + UID.replace("/", "~1");
  const test = (path: string, value: string) => ({ op: "test", path, value });
  const patch = [
    test("/metadata/uid", was.uid), test("/metadata/resourceVersion", was.version),
    test(container + "/name", d.container), test(container + "/image", was.image),
    ...(expected ? [test(idPath, expected.deploy), test(uidPath, was.uid)] : []),
    { op: "replace", path: container + "/image", value: d.image(r.commit, r.image_digest) },
    ...(was.tags ? [] : [{ op: "add", path: tags, value: {} }]),
    { op: "add", path: idPath, value: r.id }, { op: "add", path: uidPath, value: was.uid },
  ];
  const resource = `deployment/${d.deployment}`;
  if (rollback && r.kubernetesRollbackCurrent && (!expected?.template_sha256 || !r.kubernetesRollbackCurrent()))
    return no("The automatic rollback authorization or signed installation changed before the Kubernetes write. Nothing was changed.");
  if (!rollback && (r.kubernetesAdmitted || r.kubernetesForward)) {
    // A withdrawn queue result must not spend an unused approval. Recheck
    // local authority after the remote read and just before the conditional patch.
    const guard = r.kubernetesForward;
    try {
      if (!guard || (guard.refresh && await guard.refresh() !== true) ||
          guard.authorize() !== true || guard.current() !== true) return beforePatch;
    } catch { return beforePatch; }
  }
  const set = await d.run(["patch", resource, "--type=json", "-o", "json", "-p", JSON.stringify(patch)], 60_000);
  if (set.code !== 0) {
    // Only the API server's own rejection shows this patch wrote nothing: after a lost reply it may have committed and been undone since. The read back
    // must also find the same object with the previous image and markers. The result stays unsure, so nothing retries or reverses data on it.
    const refused = /the server rejected our request|the request is invalid/i.test(set.stderr);
    const after = refused ? (await readDeployment(d)).current : null;
    if (after && after.uid === was.uid && after.image === was.image && after.tags?.[ID] === was.tags?.[ID] && after.tags?.[UID] === was.tags?.[UID])
      return no("The API server refused the guarded update, so nothing was written. The previous installation is still there.", { exit: set.code, unsure: true, rejected: true });
    return no("kubectl could not confirm the conditional update. Check the active installation before trying again.", { exit: set.code, unsure: true });
  }
  // Compare the API server's admitted template, including its defaults. A later
  // scale change is fine, a competing rollout that inherited our labels is not.
  const { current: admitted } = deploymentFrom(d, set);
  if (!admitted || admitted.uid !== was.uid || !installed(admitted, d, r.commit, r.id, r.image_digest))
    return no("The update was sent but the server response did not confirm this installation. Check the active Deployment.", { unsure: true });
  const evidence = {
    template_sha256: digest(admitted.template),
    ...(r.image_digest ? { image_digest: r.image_digest } : {}),
  };
  if (r.kubernetesAdmitted && !r.kubernetesAdmitted(evidence))
    return no("The Deployment changed but its admission could not be retained. Reconcile the active installation.", { unsure: true, ...evidence });
  const seen = await d.run(["rollout", "status", resource, `--timeout=${d.seconds}s`], (d.seconds + 30) * 1000);
  if (seen.code !== 0) return no("The update was sent but kubectl did not confirm the rollout.", { exit: seen.code, unsure: true, ...evidence });
  const { current } = await readDeployment(d);
  if (!current?.healthy || current.uid !== was.uid || !installed(current, d, r.commit, r.id, r.image_digest) ||
      current.generation < admitted.generation || !isDeepStrictEqual(current.template, admitted.template))
    return no("The active Deployment does not confirm this rollout. Check the installation and replica health.", { unsure: true, ...evidence });
  return { ok: true, read_back: true, ref: r.id, ...evidence, url: r.target.url?.[r.environment] ?? null, note: `${rollback ? "went back to" : "rolled out"} ${r.commit.slice(0, 12)} in ${r.environment}: deployment ${d.deployment} rolled out in ${d.namespace}${r.image_digest ? "" : "; the image is named by a tag, so which bytes the pods run is not confirmed"}`, exit: 0 };
}

/** Read only. A new installation ID rolls the Pod template even if the image is unchanged. */
async function planImage(r: DeployRequest): Promise<DeployPlan> {
  const d = destination(r);
  if (d.problem !== undefined) return { ok: false, changes: [], note: d.problem };
  const { current, code } = await readDeployment(d);
  if (code === 127) return { ok: false, changes: [], note: "kubectl did not start, so nothing is known about the cluster and a deploy would not work either" };
  if (!current) return { ok: false, changes: [], note: "kubectl could not identify the active Deployment and named container. Nothing was changed." };
  const where = `deployment ${d.deployment} in ${d.namespace}`, image = d.image(r.commit, r.image_digest);
  const same = installed(current, d, r.commit, r.id, r.image_digest, r.template_sha256);
  const refusal = priorConflict(current, d, r.expectedDeployment);
  if (refusal && (r.expectedDeployment || !same || !r.template_sha256)) return { ok: false, changes: [], note: refusal };
  if (same && !current.healthy) return { ok: false, changes: [], note: "The active Deployment has not confirmed this rollout and all its replicas." };
  if (same) return { ok: true, changes: [], note: `${where} already has this installation of ${image}` };
  const change = current.image === image ? `roll out ${where} with a new deployment ID for ${image}` :
    `set the image of ${where} to ${image} (it runs ${current.image} now) and record the deployment ID`;
  return { ok: true, changes: [change], note: "read from the cluster; nothing was changed" };
}

export const kubernetesDeploy: DeployProvider = {
  name: "kubernetes",
  rehearsal: false,
  guardedRollback: () => true,
  owns,
  serving: async (r) => await owns(r) ? { commit: r.commit, confirmed: true, note: "the Deployment runs this installation with every replica available" }
    : { confirmed: false, note: "the Deployment does not show this installation with every replica available" },
  deploy: deployImage,
  rollback: (r) => setImage(r, true),
  plan: planImage,
};
