// A deploy target that is a commit of plain Kubernetes files (no file owned this target): a working copy of the configuration repository is kept under
// <recordDir>/gitops/<target>; a Deployment, a Service and, when host is set, an HTTPRoute are rendered as plain objects (JSON text is valid YAML) and committed.
// The team's own Argo CD or Flux applies them; Loki changes nothing in a cluster.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureSub } from "../../util/repo_record.ts";
import { runStep } from "../secrets.ts";
import type { DeployRequest } from "../providers.ts";
import type { OpenPlan, Said } from "./command.ts";

export interface GitopsSpec { repo: string; branch?: string; path: string; image: string; port: number; namespace?: string; host?: string; gateway?: string; replicas?: number } // image holds {commit}; path, namespace and host may hold {environment}

const NO_WAIT = 2_147_483_647;
const MANAGED = { "app.kubernetes.io/managed-by": "loki" };
const specOf = (r: DeployRequest): GitopsSpec | undefined => (r.target as { gitops?: GitopsSpec }).gitops;
const first = (s: string): string => s.trim().split("\n")[0]!.slice(0, 200);
const bare = (url: string): string => url.replace(/\/\/[^/@\s]*@/, "//"); // no password or token of an address goes into a sentence
const no = (note: string, more: Partial<Said> = {}): Said => ({ ok: false, ref: null, url: null, note, ...more });
const NOTE = "the team's own Argo CD or Flux applies the files; Loki changed nothing in the cluster";
const NO_IDENTITY = "git has no name and email on this machine, so Loki cannot commit the files; set them with git config --global user.name and user.email, then try again";

interface Files { dir: string; files: Record<string, string> } // path inside the repository -> text
function render(r: DeployRequest, g: GitopsSpec): Files {
  const here = (s: string): string => s.replaceAll("{environment}", r.environment);
  const name = r.target.name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const namespace = here(g.namespace ?? "default");
  const labels = { "app.kubernetes.io/name": name, ...MANAGED, "loki/target": r.target.name, "loki/environment": r.environment, "loki/commit": r.commit };
  const selector = { "app.kubernetes.io/name": name };
  const meta = { name, namespace, labels };
  const image = here(g.image).replaceAll("{commit}", r.commit);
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
const gitIn = (r: DeployRequest, cwd: string) => async (...args: string[]): Promise<Git> => {
  const got = await runStep(["git", ...args], { cwd, secrets: r.secrets, extra: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: NO_WAIT, env: r.env });
  return { ok: got.code === 0, out: got.stdout, err: got.stderr, code: got.code };
};

/** The working copy, made or brought level with the branch of the configuration repository. */
async function copy(r: DeployRequest, g: GitopsSpec): Promise<{ wc: string; git: ReturnType<typeof gitIn>; branch: string } | string> {
  const root = ensureSub(r.recordDir, "gitops");
  const wc = join(root, r.target.name);
  const branch = g.branch ?? "main";
  const home = gitIn(r, r.repoDir);
  let git = gitIn(r, existsSync(join(wc, ".git")) ? wc : r.repoDir);
  if (existsSync(join(wc, ".git"))) {
    const url = await git("remote", "get-url", "origin");
    if (!url.ok || url.out.trim() !== g.repo) rmSync(wc, { recursive: true, force: true });
  } else rmSync(wc, { recursive: true, force: true });
  if (!existsSync(join(wc, ".git"))) {
    mkdirSync(root, { recursive: true });
    const c = await home("clone", "--quiet", g.repo, wc);
    if (!c.ok) return `Loki could not read the configuration repository ${bare(g.repo)}: ${first(c.err) || `exit ${c.code}`}`;
  }
  git = gitIn(r, wc);
  const f = await git("fetch", "--quiet", "origin");
  if (!f.ok) return `Loki could not fetch the configuration repository ${bare(g.repo)}: ${first(f.err) || `exit ${f.code}`}`;
  if ((await git("rev-parse", "--verify", "--quiet", `origin/${branch}`)).ok) await git("checkout", "--quiet", "--force", "-B", branch, `origin/${branch}`);
  else if ((await git("rev-parse", "--verify", "--quiet", "HEAD")).ok) await git("checkout", "--quiet", "--force", "-B", branch);
  else await git("symbolic-ref", "HEAD", `refs/heads/${branch}`);
  await git("clean", "--quiet", "-fd");
  return { wc, git, branch };
}

const stale = (wc: string, f: Files): string[] => {
  const p = join(wc, f.dir, "httproute.yaml");
  return !(join(f.dir, "httproute.yaml") in f.files) && existsSync(p) && carriesLabel(readFileSync(p, "utf8")) ? [join(f.dir, "httproute.yaml")] : [];
};
const readOr = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };

async function plan(r: DeployRequest): Promise<OpenPlan> {
  const g = specOf(r);
  if (!g) return { ok: false, changes: [], note: `target ${r.target.name} names no gitops block in .loki/policies.json` };
  const c = await copy(r, g);
  if (typeof c === "string") return { ok: false, changes: [], note: c };
  const f = render(r, g);
  const changes: string[] = [];
  for (const [path, text] of Object.entries(f.files)) {
    const now = readOr(join(c.wc, path));
    if (now === null) changes.push(`add ${path}`);
    else if (now !== text) {
      changes.push(`change ${path}`);
      const was = imageIn(now), will = imageIn(text);
      if (path.endsWith("deployment.yaml") && was !== will) changes.push(`image ${was ?? "none"} becomes ${will}`);
    }
  }
  for (const p of stale(c.wc, f)) changes.push(`delete ${p}`);
  return { ok: true, changes, note: `${changes.length ? "a deploy would commit these files" : "the repository already holds these files"} to ${bare(g.repo)}; nothing was committed or pushed. ${NOTE}` };
}

async function send(r: DeployRequest, did: string, message: string, change: (wc: string, f: Files) => { add: string[]; drop: string[] }): Promise<Said> {
  const g = specOf(r);
  if (!g) return no(`target ${r.target.name} names no gitops block in .loki/policies.json`);
  const c = await copy(r, g);
  if (typeof c === "string") return no(c);
  const { wc, git, branch } = c;
  const who = await Promise.all([git("config", "user.name"), git("config", "user.email")]);
  if (who.some((w) => !w.ok || !w.out.trim())) return no(NO_IDENTITY);
  const f = render(r, g);
  const { add, drop } = change(wc, f);
  for (const p of add) {
    mkdirSync(join(wc, p, ".."), { recursive: true });
    writeFileSync(join(wc, p), f.files[p]!);
  }
  if (add.length) await git("add", "--", ...add);
  if (drop.length) await git("rm", "--quiet", "--ignore-unmatch", "--", ...drop);
  const staged = await git("diff", "--cached", "--quiet");
  const hash = async (): Promise<string> => first((await git("rev-parse", "HEAD")).out).slice(0, 12);
  if (staged.code === 0) return { ok: true, unseen: true, ref: r.id, url: r.target.url?.[r.environment] ?? null, note: `the repository ${bare(g.repo)} already holds these files for ${r.commit.slice(0, 12)} in ${r.environment}; no new commit was made. ${NOTE}` };
  const made = await git("commit", "--quiet", "-m", message);
  if (!made.ok) return no(`git could not commit the files: ${first(made.err || made.out) || `exit ${made.code}`}`);
  const sha = (await git("rev-parse", "HEAD")).out.trim();
  const pushed = await git("push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
  if (!pushed.ok) {
    const there = await git("ls-remote", "origin", `refs/heads/${branch}`);
    if (!there.ok) return no(`the push was cut and the repository cannot be reached to check, so Loki does not know whether commit ${sha.slice(0, 12)} arrived. ${NOTE}`, { unsure: true });
    if (there.out.split(/\s/)[0] === sha) return { ok: true, unseen: true, ref: r.id, url: r.target.url?.[r.environment] ?? null, note: `${did} ${r.commit.slice(0, 12)} in ${r.environment}: commit ${sha.slice(0, 12)} is in ${bare(g.repo)}. ${NOTE}` };
    return no(`the push of commit ${sha.slice(0, 12)} to ${bare(g.repo)} was refused: ${first(pushed.err) || `exit ${pushed.code}`}`);
  }
  return { ok: true, unseen: true, ref: r.id, url: r.target.url?.[r.environment] ?? null, note: `${did} ${r.commit.slice(0, 12)} in ${r.environment}: commit ${await hash()} pushed to ${bare(g.repo)}. ${NOTE}` };
}

const write = (wc: string, f: Files): { add: string[]; drop: string[] } => ({ add: Object.keys(f.files), drop: stale(wc, f) });

async function health(r: DeployRequest): Promise<Said> {
  const url = r.target.url?.[r.environment];
  if (!url) return no(`target ${r.target.name} names no address for ${r.environment}, so Loki has nothing to read`, { unsupported: true });
  const at = `${url.replace(/\/+$/, "")}${r.target.health_path ?? "/"}`;
  try {
    const got = await fetch(at, { redirect: "manual" });
    if (got.status >= 400) return no(`${at} answered ${got.status}`, { unhealthy: true, url });
    return { ok: true, ref: null, url, note: `${at} answered ${got.status}` };
  } catch {
    return no(`nothing answered at ${at}`, { unhealthy: true, url });
  }
}

async function remove(r: DeployRequest): Promise<Said> {
  return send(r, "removed", `loki: remove ${r.target.name} ${r.environment}`, (wc, f) => {
    let names: string[] = [];
    try { names = readdirSync(join(wc, f.dir)); } catch { /* no folder yet */ }
    return { add: [], drop: names.map((n) => join(f.dir, n)).filter((p) => carriesLabel(readOr(join(wc, p)) ?? "")) };
  });
}

export const gitopsDeploy = {
  name: "gitops",
  rehearsal: false,
  deploy: (r: DeployRequest) => send(r, "committed", `loki: deploy ${r.target.name} ${r.environment} ${r.commit.slice(0, 12)}`, write),
  rollback: (r: DeployRequest) => send(r, "committed the earlier image for", `loki: roll ${r.target.name} ${r.environment} back to ${r.commit.slice(0, 12)}`, write),
  plan,
  health,
  remove,
};
