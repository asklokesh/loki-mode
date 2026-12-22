// A deploy target that is a commit of plain Kubernetes files (no file owned this target): a working copy of the configuration repository is kept under
// <recordDir>/gitops/<target>.<environment> (a plan gets a throwaway one); a Deployment, a Service and, when host is set, an HTTPRoute are rendered as plain objects (JSON text is valid YAML) and committed.
// The team's own Argo CD or Flux applies them; Loki changes nothing in a cluster.
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
const NOTE_AFTER = "your team's own Argo CD or Flux then applies them";
const NOTE = "Your team's own Argo CD or Flux applies the files; Loki changed nothing in the cluster";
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

/** The working copy `name`, made or brought level with the branch of the configuration repository. No two moves share one, so none commits another's files. */
async function copy(r: DeployRequest, g: GitopsSpec, name: string): Promise<{ wc: string; git: ReturnType<typeof gitIn>; branch: string } | string> {
  const root = ensureSub(r.recordDir, "gitops");
  const wc = join(root, name);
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
  await git("clean", "--quiet", "-ffdx");
  return { wc, git, branch };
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
/** Does HEAD hold each file with exactly this content, and none of the dropped ones? Asked of git, never taken from the files on disk. */
async function holds(git: ReturnType<typeof gitIn>, add: readonly string[], drop: readonly string[]): Promise<boolean> {
  for (const p of add) {
    const [there, want] = [await git("rev-parse", "--verify", "--quiet", `HEAD:${p}`), await git("hash-object", "--", p)];
    if (!there.ok || !want.ok || there.out.trim() !== want.out.trim()) return false;
  }
  for (const p of drop) if ((await git("rev-parse", "--verify", "--quiet", `HEAD:${p}`)).ok) return false;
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
  const own = `${r.target.name}.${r.environment}.plan-${randomBytes(6).toString("hex")}`;
  try {
    const c = await copy(r, g, own);
    if (typeof c === "string") return { ok: false, changes: [], note: c };
    const f = render(r, g);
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

const TRIES = 5; // how often a commit is made again on top of a branch that moved while it was pushed
async function send(r: DeployRequest, did: string, message: string, change: (wc: string, f: Files) => { add: string[]; drop: string[] }): Promise<Said> {
  const g = specOf(r);
  if (!g) return no(`target ${r.target.name} names no gitops block in .loki/policies.json`);
  const here = { ok: true, unseen: true as const, ref: r.id, url: r.target.url?.[r.environment] ?? null };
  for (let tries = 1; ; tries++) {
    const c = await copy(r, g, `${r.target.name}.${r.environment}`);
    if (typeof c === "string") return no(c);
    const { wc, git, branch } = c;
    const who = await identity(r, git);
    if (!who) return no(NO_IDENTITY);
    const f = render(r, g);
    const { add, drop } = change(wc, f);
    const stop = add.length ? await stops(git, wc, f, g) : null;
    if (stop) return no(stop);
    for (const p of add) {
      mkdirSync(join(wc, p, ".."), { recursive: true });
      writeFileSync(join(wc, p), f.files[p]!);
    }
    for (const x of [...(add.length ? [await git("add", "--", ...add)] : []), ...(drop.length ? [await git("rm", "--quiet", "--ignore-unmatch", "--", ...drop)] : [])]) {
      if (!x.ok) return no(`git would not take the files, so nothing was committed: ${first(x.err || x.out) || `exit ${x.code}`}`);
    }
    if ((await git("diff", "--cached", "--quiet")).code === 0) {
      if (!(await holds(git, add, drop))) return no(`${bare(g.repo)} does not hold these files and git found nothing to commit, so nothing was changed; look at the repository's own git settings`);
      return { ...here, note: `${bare(g.repo)} already holds these files for ${r.commit.slice(0, 12)} in ${r.environment}, so no new commit was made. ${NOTE}` };
    }
    const base = (await git("rev-parse", "--verify", "--quiet", `origin/${branch}`)).out.trim();
    const made = await git(...who, "commit", "--quiet", "-m", message);
    if (!made.ok) return no(`git could not commit the files: ${first(made.err || made.out) || `exit ${made.code}`}`);
    const sha = (await git("rev-parse", "HEAD")).out.trim();
    if (!(await holds(git, add, drop))) return no(`commit ${sha.slice(0, 12)} does not hold the files as Loki wrote them, so it was not pushed; look at the repository's own git hooks`);
    const pushed = await git("push", "--quiet", "origin", `${sha}:refs/heads/${branch}`);
    if (pushed.ok) return { ...here, note: `${did} ${r.commit.slice(0, 12)} in ${r.environment}: commit ${sha.slice(0, 12)} pushed to ${bare(g.repo)}. ${NOTE}` };
    const there = await git("ls-remote", "origin", `refs/heads/${branch}`);
    if (!there.ok) return no(`the push was cut and the repository cannot be reached to check, so Loki does not know whether commit ${sha.slice(0, 12)} arrived. ${NOTE}`, { unsure: true });
    const head = there.out.split(/\s/)[0] ?? "";
    if (head === sha) return { ...here, note: `${did} ${r.commit.slice(0, 12)} in ${r.environment}: commit ${sha.slice(0, 12)} is in ${bare(g.repo)}. ${NOTE}` };
    if (head === base || tries >= TRIES) return no(`the push of commit ${sha.slice(0, 12)} to ${bare(g.repo)} was refused: ${first(pushed.err) || `exit ${pushed.code}`}`);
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
