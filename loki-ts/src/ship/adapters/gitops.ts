// A deploy target that is a commit of plain Kubernetes files (no file owned this target): a working copy of the configuration repository is kept under
// <recordDir>/gitops/<target>.<environment> (a plan gets a throwaway one); a Deployment, a Service and, when host is set, an HTTPRoute are rendered as plain objects (JSON text is valid YAML) and committed.
// The team's own Argo CD or Flux applies them; Loki changes nothing in a cluster.
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { ensureSub } from "../../util/repo_record.ts";
import { runStep } from "../secrets.ts";
import type { DeployProvider, DeployRequest, DeployResult } from "../providers.ts";
import type { OpenPlan, Said } from "./command.ts";

export interface GitopsSpec {
  repo: string; branch?: string; path: string; image: string; port: number; namespace?: string; host?: string; gateway?: string; replicas?: number;
  image_signer?: string; controller_signer?: string; controller_id?: string;
} // image holds {commit}; path, namespace and host may hold {environment}

const NO_WAIT = 2_147_483_647;
const MANAGED = { "app.kubernetes.io/managed-by": "loki" };
const specOf = (r: DeployRequest): GitopsSpec | undefined => (r.target as { gitops?: GitopsSpec }).gitops;
// Clone resolves a relative path against the source repository. Later Git
// commands run in a managed copy with a different working directory.
const destination = (r: DeployRequest, g: GitopsSpec): string => isAbsolute(g.repo) || /^[^/]+:/.test(g.repo)
  ? g.repo : resolvePath(r.repoDir, g.repo);
const first = (s: string): string => s.trim().split("\n")[0]!.slice(0, 200);
const bare = (url: string): string => url.replace(/\/\/[^/@\s]*@/, "//"); // no password or token of an address goes into a sentence
const no = (note: string, more: Partial<Said> = {}): Said => ({ ok: false, ref: null, url: null, note, ...more });
const NOTE_AFTER = "your team's own Argo CD or Flux then applies them";
const NOTE = "Check the applied revision and serving image in Argo CD or Flux before accepting this deployment.";
const NO_IDENTITY = "git has no name and email on this machine, so Loki cannot commit the files; set them with git config --global user.name and user.email, then try again";

function imageReference(r: DeployRequest, g: GitopsSpec, removing = false): { image: string } | { error: string } {
  const image = g.image.replaceAll("{environment}", r.environment).replaceAll("{commit}", r.commit);
  if (g.image_signer === undefined && g.controller_signer === undefined && g.controller_id === undefined) return { image };
  const key = (value: unknown) => typeof value === "string" && /^(?!0{64}$)[a-f0-9]{64}$/.test(value);
  if (!key(g.image_signer) || !key(g.controller_signer) || g.image_signer === g.controller_signer ||
      typeof g.controller_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(g.controller_id))
    return { error: "GitOps requires a complete builder and controller identity." };
  if (removing) return { image };
  if (!r.image_digest || !/^sha256:(?!0{64}$)[a-f0-9]{64}$/.test(r.image_digest))
    return { error: "Import the signed builder evidence for this GitOps build before planning or moving it." };
  return { image: `${image}@${r.image_digest}` };
}

interface Files { dir: string; files: Record<string, string> } // path inside the repository -> text
function render(r: DeployRequest, g: GitopsSpec, image: string): Files {
  const here = (s: string): string => s.replaceAll("{environment}", r.environment);
  const name = r.target.name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const namespace = here(g.namespace ?? "default");
  const labels = { "app.kubernetes.io/name": name, ...MANAGED, "loki/target": r.target.name, "loki/environment": r.environment, "loki/commit": r.commit };
  const selector = { "app.kubernetes.io/name": name };
  const meta = { name, namespace, labels };
  const dir = here(g.path).replace(/^\/+|\/+$/g, "");
  const out: Record<string, unknown> = {
    "deployment.yaml": { apiVersion: "apps/v1", kind: "Deployment", metadata: meta, spec: { replicas: g.replicas ?? 1, selector: { matchLabels: selector }, template: { metadata: { labels }, spec: { containers: [{ name, image, ports: [{ containerPort: g.port }] }] } } } },
    "service.yaml": { apiVersion: "v1", kind: "Service", metadata: meta, spec: { selector, ports: [{ port: g.port, targetPort: g.port }] } },
  };
  if (g.host) out["httproute.yaml"] = { apiVersion: "gateway.networking.k8s.io/v1", kind: "HTTPRoute", metadata: meta, spec: { ...(g.gateway ? { parentRefs: [{ name: g.gateway }] } : {}), hostnames: [here(g.host)], rules: [{ backendRefs: [{ name, port: g.port }] }] } };
  return { dir, files: Object.fromEntries(Object.entries(out).map(([f, o]) => [join(dir, f), `${JSON.stringify(o, null, 2)}\n`])) };
}
const carriesLabel = (text: string): boolean => { try { return (JSON.parse(text) as { metadata?: { labels?: Record<string, string> } }).metadata?.labels?.["app.kubernetes.io/managed-by"] === "loki"; } catch { return false; } };
const imageIn = (text: string): string | null => { try { return (JSON.parse(text) as { spec?: { template?: { spec?: { containers?: { image?: string }[] } } } }).spec?.template?.spec?.containers?.[0]?.image ?? null; } catch { return null; } };

interface Git { ok: boolean; out: string; err: string; code: number }
const oid = (s: string): boolean => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s) && !/^0+$/.test(s);
const gitIn = (r: DeployRequest, cwd: string, raw = false) => async (...args: string[]): Promise<Git> => {
  const got = await runStep(["git", ...args], { cwd, secrets: r.secrets, extra: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: NO_WAIT, env: r.env, raw });
  return { ok: got.code === 0, out: got.stdout, err: got.stderr, code: got.code };
};

/** The read side cannot confirm a push sent to a different or additional destination. */
async function sameDestination(r: DeployRequest, wc: string, expected: string): Promise<boolean> {
  const git = gitIn(r, wc, true); // a masked address (user@host) never equals the configured one; the output is compared and dropped
  if (!expected || /[\r\n]/.test(expected)) return false;
  for (const flags of [[], ["--push"]]) {
    const remote = await git("remote", "get-url", ...flags, "--all", "origin");
    if (!remote.ok || remote.out !== expected + "\n") return false;
  }
  return true;
}

async function sameBranch(git: ReturnType<typeof gitIn>, ref: string, base: string): Promise<boolean> {
  const tip = await git("ls-remote", "--refs", "origin", ref);
  return tip.ok && tip.out === (base ? `${base}\t${ref}\n` : "");
}

/** The working copy `name`, made or brought level with the branch of the configuration repository. No two moves share one, so none commits another's files. */
async function copy(r: DeployRequest, g: GitopsSpec, name: string): Promise<{ wc: string; git: ReturnType<typeof gitIn>; branch: string; base: string; start: string } | string> {
  const root = ensureSub(r.recordDir, "gitops");
  const wc = join(root, name);
  const branch = g.branch ?? "main";
  const home = gitIn(r, r.repoDir);
  let git = gitIn(r, existsSync(join(wc, ".git")) ? wc : r.repoDir);
  if (existsSync(join(wc, ".git"))) {
    const url = await gitIn(r, wc, true)("remote", "get-url", "origin");
    if (!url.ok || url.out.trim() !== destination(r, g)) rmSync(wc, { recursive: true, force: true });
  } else rmSync(wc, { recursive: true, force: true });
  if (!existsSync(join(wc, ".git"))) {
    mkdirSync(root, { recursive: true });
    const c = await home("clone", "--quiet", destination(r, g), wc);
    if (!c.ok) return `Loki could not read the configuration repository ${bare(g.repo)}: ${first(c.err) || `exit ${c.code}`}`;
  }
  git = gitIn(r, wc);
  if (branch.startsWith("-") || !(await git("check-ref-format", `refs/heads/${branch}`)).ok) return "The GitOps branch name is invalid.";
  const f = await git("fetch", "--quiet", "--prune", "origin");
  if (!f.ok) return `Loki could not fetch the configuration repository ${bare(g.repo)}: ${first(f.err) || `exit ${f.code}`}`;
  // A refused first push can leave a local HEAD with no remote branch. Never
  // use that commit as evidence of the remote contents or as a new parent.
  const resolve = async (ref: string) => {
    const found = await git("rev-parse", "--verify", "--quiet", ref);
    const sha = found.out.trim();
    return found.ok && oid(sha) ? sha : found.code === 1 && !sha ? "" : null;
  };
  const base = await resolve(`refs/remotes/origin/${branch}`);
  const start = base === "" ? await resolve("refs/remotes/origin/HEAD") : base;
  if (base === null || start === null)
    return "Loki could not confirm the configuration branch. Reconcile the working copy before trying again.";
  let local = branch;
  if (!start) {
    const previous = await resolve("HEAD");
    if (previous === null) return "The local configuration history could not be confirmed.";
    if (previous) {
      // A first push may have been withheld. Keep its local object for review
      // and start an independent root only on a confirmed empty remote.
      const remote = await git("ls-remote", "--refs", "origin");
      if (!remote.ok || remote.out || !await sameDestination(r, wc, destination(r, g)))
        return "Loki could not confirm an empty configuration repository. Reconcile its branches before retrying.";
      local = "loki-root-" + randomBytes(12).toString("hex");
    }
  }
  const reset = start ? await git("checkout", "--quiet", "--force", "-B", branch, start) : await git("symbolic-ref", "HEAD", `refs/heads/${local}`);
  if (!reset.ok || (!start && !(await git("read-tree", "--empty")).ok) ||
      !(await git("clean", "--quiet", "-ffdx")).ok) return "Loki could not prepare the configuration branch.";
  return { wc, git, branch, base, start };
}

/** Why Loki may not write its files in this working copy, or null: a file of the team's own is there, the way there is a link, or git ignores it. */
async function stops(git: ReturnType<typeof gitIn>, wc: string, f: Files, g: GitopsSpec): Promise<string | null> {
  for (const path of Object.keys(f.files)) {
    const parts = path.split("/").filter((s) => s && s !== ".");
    for (let i = 1; i <= parts.length; i++) {
      const at = parts.slice(0, i).join("/");
      const is = lstatSync(join(wc, at), { throwIfNoEntry: false });
      if (!is) break;
      if (is.isSymbolicLink()) return `${at} in ${bare(g.repo)} is a link, and Loki writes only to real folders and files of the repository; name another path in the gitops block`;
      if (i < parts.length ? !is.isDirectory() : !is.isFile()) return `${at} in ${bare(g.repo)} is not a ${i < parts.length ? "folder" : "file"}, so Loki cannot put its files there; name another path in the gitops block`;
      if (i === parts.length && !carriesLabel(readFileSync(join(wc, at), "utf8"))) return `${at} is already in ${bare(g.repo)} and Loki did not write it, so it was left as it is; name another path in the gitops block`;
    }
    if ((await git("check-ignore", "--quiet", "--", path)).ok) return `git ignores ${path} in ${bare(g.repo)} (a .gitignore names it), so it would never be committed; name another path, or take that line out`;
  }
  return null;
}
/** Read the exact candidate object, never a moving HEAD. */
async function holds(git: ReturnType<typeof gitIn>, sha: string, add: readonly string[], drop: readonly string[]): Promise<boolean> {
  for (const p of add) {
    const [there, want] = [await git("rev-parse", "--verify", "--quiet", `${sha}:${p}`), await git("hash-object", "--", p)];
    if (!there.ok || !want.ok || !oid(there.out.trim()) || there.out.trim() !== want.out.trim()) return false;
  }
  for (const p of drop) {
    const removed = await git("ls-tree", "-z", sha, "--", `:(literal)${p}`);
    if (!removed.ok || removed.out) return false;
  }
  return true;
}
/** `-c` words with the name and email a commit is made under: this machine's, else those of the app's own repository; null when git has neither. */
async function identity(r: DeployRequest, git: ReturnType<typeof gitIn>): Promise<string[] | null> {
  const out: string[] = [];
  for (const k of ["user.name", "user.email"]) {
    let v = (await git("config", k)).out.trim();
    if (!v) v = (await gitIn(r, r.repoDir)("config", k)).out.trim();
    if (!v) return null;
    out.push("-c", `${k}=${v}`);
  }
  return out;
}

const stale = (wc: string, f: Files): string[] => {
  const p = join(wc, f.dir, "httproute.yaml");
  return !(join(f.dir, "httproute.yaml") in f.files) && existsSync(p) && carriesLabel(readFileSync(p, "utf8")) ? [join(f.dir, "httproute.yaml")] : [];
};
const readOr = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };

async function plan(r: DeployRequest): Promise<OpenPlan> {
  const g = specOf(r);
  if (!g) return { ok: false, changes: [], note: `target ${r.target.name} names no gitops block in .loki/policies.json` };
  const image = imageReference(r, g);
  if ("error" in image) return { ok: false, changes: [], note: image.error };
  const own = `${r.target.name}.${r.environment}.plan-${randomBytes(6).toString("hex")}`;
  try {
    const c = await copy(r, g, own);
    if (typeof c === "string") return { ok: false, changes: [], note: c };
    const f = render(r, g, image.image);
    const stop = await stops(c.git, c.wc, f, g);
    if (stop) return { ok: false, changes: [], note: stop };
    const changes: string[] = [];
    for (const [path, text] of Object.entries(f.files)) {
      const now = readOr(join(c.wc, path));
      if (now === null) changes.push(`add ${path}`);
      else if (now !== text) {
        changes.push(`change ${path}`);
        const was = imageIn(now), will = imageIn(text);
        if (path.endsWith("deployment.yaml") && was !== will) changes.push(`change the image from ${was ?? "none"} to ${will}`);
      }
    }
    for (const p of stale(c.wc, f)) changes.push(`delete ${p}`);
    if (!changes.length) return { ok: true, changes, note: `${bare(g.repo)} already holds these files` };
    return { ok: true, changes, note: `a deploy would commit these files to ${bare(g.repo)}; ${NOTE_AFTER}${(await identity(r, c.git)) ? "" : `. As it is now a deploy would stop: ${NO_IDENTITY}`}` };
  } finally {
    rmSync(join(r.recordDir, "gitops", own), { recursive: true, force: true });
  }
}

interface Rejected { sha: string; start: string; seen: string }

/** Retry only a rejected ref update over unrelated history, including when
 * several environments raced to create the first branch. A tip diff alone
 * misses an intervening update followed by a revert. */
async function unrelated(git: ReturnType<typeof gitIn>, prior: Rejected, tip: string, dir: string): Promise<boolean> {
  if (!tip || (prior.start && !(await git("merge-base", "--is-ancestor", prior.start, prior.seen)).ok) ||
      (prior.seen !== tip && !(await git("merge-base", "--is-ancestor", prior.seen, tip)).ok) ||
      (await git("merge-base", "--is-ancestor", prior.sha, tip)).code !== 1) return false;
  const changed = await git("rev-list", "--full-history", "-1", prior.start ? `${prior.start}..${tip}` : tip, "--", `:(literal)${dir}`);
  return changed.ok && !changed.out;
}

const TRIES = 5;
const beforePush = Object.freeze({ ok: false, ref: null, url: null,
  note: "GitOps could not confirm authority before the first push. No configuration update was sent." } as const);
const deployConfiguration = (r: DeployRequest) => send(r, "committed", `loki: deploy ${r.target.name} ${r.environment} ${r.commit.slice(0, 12)}`, write);
/** Only this adapter can confirm it never attempted a push. A later refusal cannot erase an earlier attempt. */
export function refusedBeforePush(provider: DeployProvider, result: DeployResult): boolean {
  return provider === gitopsDeploy && provider.deploy === deployConfiguration && result === beforePush;
}
async function send(r: DeployRequest, did: string, message: string, change: (wc: string, f: Files) => { add: string[]; drop: string[] }, removing = false): Promise<Said> {
  const g = specOf(r);
  if (!g) return no(`target ${r.target.name} names no gitops block in .loki/policies.json`);
  const image = imageReference(r, g, removing);
  if ("error" in image) return no(image.error);
  const here = { ok: true, unseen: true as const, ref: r.id, url: r.target.url?.[r.environment] ?? null };
  const unsure = (sha: string) => no(`Loki does not know whether commit ${sha.slice(0, 12)} arrived. Check the configuration branch and running build before retrying. ${NOTE}`, { unsure: true, configuration_attempt: sha });
  let prior: Rejected | undefined;
  const failed = (note: string) => prior ? unsure(prior.sha) : no(note);
  const denied = () => prior ? unsure(prior.sha) : beforePush;
  // The remote may already contain this build. An inability to confirm its
  // identity is never evidence that reversing its schema would be safe.
  const unconfirmed = () => prior ? unsure(prior.sha) : no(
    "The configuration branch or its authority is unconfirmed. Check the branch and serving image before changing data.", { unsure: true });
  const guard = r.gitopsPush;
  for (let tries = 1; ; tries++) {
    const c = await copy(r, g, `${r.target.name}.${r.environment}`);
    if (typeof c === "string") return failed(c);
    const { wc, git, branch, base, start } = c, ref = `refs/heads/${branch}`;
    const f = render(r, g, image.image);
    if (prior && !(await unrelated(git, prior, base, f.dir))) return unsure(prior.sha);
    const who = await identity(r, git);
    if (!who) return failed(NO_IDENTITY);
    const { add, drop } = change(wc, f);
    const stop = add.length ? await stops(git, wc, f, g) : null;
    if (stop) return failed(stop);
    for (const p of add) {
      mkdirSync(join(wc, p, ".."), { recursive: true });
      writeFileSync(join(wc, p), f.files[p]!);
    }
    for (const x of [...(add.length ? [await git("add", "--", ...add)] : []), ...(drop.length ? [await git("rm", "--quiet", "--ignore-unmatch", "--", ...drop)] : [])]) {
      if (!x.ok) return failed(`git would not take the files, so nothing was committed: ${first(x.err || x.out) || `exit ${x.code}`}`);
    }
    const diff = await git("diff", "--cached", "--quiet");
    if (diff.ok) {
      if (!base || !(await holds(git, base, add, drop))) return failed(`${bare(g.repo)} does not hold these files and git found nothing to commit, so nothing was changed; look at the repository's own git settings`);
      try {
        // A read-only no-op still needs the exact branch after refreshing
        // remote approval. A change during either read cannot confirm this base.
        if ((guard?.refresh && await guard.refresh() !== true) || !await sameDestination(r, wc, destination(r, g)) ||
            !await sameBranch(git, ref, base) || (guard?.refresh && await guard.refresh() !== true) ||
            (guard && guard.current(null, base) !== true)) return unconfirmed();
      } catch { return unconfirmed(); }
      return { ...here, configuration_commit: base, note: `Configuration commit ${base} already holds these files for ${r.commit.slice(0, 12)} in ${r.environment}. ${NOTE}` };
    }
    if (diff.code !== 1) return failed("Git could not check the staged files. Nothing was pushed.");
    const made = await git(...who, "commit", "--quiet", "-m", message);
    if (!made.ok) return failed(`git could not commit the files: ${first(made.err || made.out) || `exit ${made.code}`}`);
    const local = await git("rev-parse", "HEAD"), sha = local.out.trim();
    // An empty source in a refspec is a request to delete the branch.
    if (!local.ok || !oid(sha)) return failed("Git did not return a full commit ID. Nothing was pushed.");
    const lineage = await git("rev-list", "--parents", "-1", sha);
    if (!lineage.ok || lineage.out.trim() !== (start ? `${sha} ${start}` : sha) || !(await holds(git, sha, add, drop)))
      return failed(`commit ${sha.slice(0, 12)} does not hold the expected parent and files, so it was not pushed; look at the repository's own git hooks`);
    const update = `${sha}:${ref}`;
    // No asynchronous preparation between the last local check and the send.
    // A rejected ref update must pass the same checks again on its new base.
    try {
      if (!await sameDestination(r, wc, destination(r, g))) return failed("The GitOps read and push destinations must both match the configured repository.");
      if (guard && !await sameBranch(git, ref, base)) return unconfirmed();
      if ((guard?.refresh && await guard.refresh() !== true) || (guard && guard.current(sha, base) !== true)) return denied();
    } catch { return unconfirmed(); }
    // Use the approved destination itself. An async queue read must not let
    // a new push URL on the local alias redirect this operation.
    const pushed = await git("push", "--porcelain", "--", destination(r, g), update);
    const rows = pushed.out.split("\n").filter(s => s[1] === "\t");
    const flag = rows.length === 1 && rows[0]!.split("\t")[1] === update ? rows[0]![0] : undefined;
    if (pushed.ok && (flag === " " || flag === "*" || flag === "=")) return { ...here, configuration_commit: sha, note: `${did} ${r.commit.slice(0, 12)} in ${r.environment}: configuration commit ${sha} pushed to ${bare(g.repo)}. ${NOTE}` };
    if (!await sameDestination(r, wc, destination(r, g))) return unsure(sha);
    const there = await git("ls-remote", "--refs", "origin", ref);
    const head = there.out.split("\t")[0]!;
    if (!there.ok || !oid(head) || there.out !== `${head}\t${ref}\n`) return unsure(sha);
    if (head === sha) return { ...here, configuration_commit: sha, note: `${did} ${r.commit.slice(0, 12)} in ${r.environment}: configuration commit ${sha} is in ${bare(g.repo)}. ${NOTE}` };
    if (pushed.ok || flag !== "!" || head === base || tries >= TRIES) return unsure(sha);
    prior = { sha, start, seen: head };
  }
}

const write = (wc: string, f: Files): { add: string[]; drop: string[] } => ({ add: Object.keys(f.files), drop: stale(wc, f) });

async function health(r: DeployRequest): Promise<Said> {
  const url = r.target.url?.[r.environment];
  if (!url) return no(`target ${r.target.name} names no address for ${r.environment}, so Loki has nothing to read`, { unsupported: true });
  const at = `${url.replace(/\/+$/, "")}${r.target.health_path ?? "/"}`;
  try {
    const got = await fetch(at, { redirect: "manual" });
    if (got.status >= 400) return no(`${at} answered ${got.status}`, { unhealthy: true, url });
    return { ok: true, ref: null, url, note: `${at} answered ${got.status}; which build answered is not confirmed. ${NOTE}` };
  } catch {
    return no(`nothing answered at ${at}`, { unhealthy: true, url });
  }
}

async function remove(r: DeployRequest): Promise<Said> {
  return send(r, "removed", `loki: remove ${r.target.name} ${r.environment}`, (wc, f) => {
    let names: string[] = [];
    try { names = readdirSync(join(wc, f.dir)); } catch { /* no folder yet */ }
    return { add: [], drop: names.map((n) => join(f.dir, n)).filter((p) => carriesLabel(readOr(join(wc, p)) ?? "")) };
  }, true);
}

export const gitopsDeploy = {
  name: "gitops",
  rehearsal: false,
  deploy: deployConfiguration,
  rollback: (r: DeployRequest) => send(r, "committed the earlier image for", `loki: roll ${r.target.name} ${r.environment} back to ${r.commit.slice(0, 12)}`, write),
  plan,
  health,
  remove,
};
