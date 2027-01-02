// local_repos: the server-side map from source_id to a real repo path. Filled only by local discovery (never by /v1/ingest);
// the path never leaves the server. The API exposes display names only.
import { createHash, randomBytes } from "node:crypto";
import { currentActor } from "./actor.ts";
import { localPreflight } from "../../../../loki-ts/src/commands/onboard.ts";
import { ownerOrg, tenantOf } from "../db/tenancy.ts";
import { PR_STATEMENT_FILE, verifyPrStatement } from "../../../../loki-ts/src/features/pr_statement.ts";
import { execFile, execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { coveredIssues, draftHolds, OPEN_PR_LIMIT } from "../../../../loki-ts/src/commands/issues_run.ts";
import { findRun, keptRun, listRuns as listRecordRuns, parseRemote, readIssue, readLease, recordDir, repoId } from "../../../../loki-ts/src/util/repo_record.ts";
import { sourceId as shipSourceId } from "../shipper/ship.ts";
import { appsDir, childEnv, NEW_APP, registryRepos } from "./spawn.ts";
import { audit } from "./audit.ts";
import { safeGitRun } from "../../../../loki-ts/src/util/safe_git.ts";
import { credArgs } from "../../../../loki-ts/src/util/code_host.ts";
import { and, asc, desc, eq, gt, isNotNull, isNull, sql, type SQL, inArray, lt } from "drizzle-orm";
import type { Context, Hono } from "hono";
import type { Db } from "../db/migrate.ts";
import { changes, events, localRepos, prOutcomes, prState, runs } from "../db/schema.ts";
import { deliverySettingsPath, loadDeliverySettings, OBSERVED_GITHUB } from "../../../../loki-ts/src/integrations/delivery.ts";
import { githubActionsObserver } from "../../../../loki-ts/src/integrations/github.ts";
import { ingest } from "./ingest.ts";
import { displayFor, parseRun } from "./runs.ts";
import { readRunJson, runDirFor } from "./diffstat.ts";
import { discoverLocalRepos, isThrowawayPath } from "../shipper/discover.ts";
import { fitLines, initWorkflow, isBranchName, keptSettings, newFileLink, prDecision, readResultFile, pinnedSummary, exitCodeFor, checkRunFor } from "../../../../loki-ts/src/commands/verify_pr.ts";
import { originSlug } from "./routes/workspace.ts";
import { originOk } from "./routes/start.ts";
import { CodeIndex } from "../../../../loki-ts/src/knowledge/code_index.ts";
import { headOf } from "../../../../loki-ts/src/knowledge/facts.ts";
import { disconnectedCheckout, Knowledge } from "../../../../loki-ts/src/knowledge/knowledge.ts";
import { codeHostAccess, NARROW_HOW } from "../../../../loki-ts/src/runner/github_token.ts";
import { knowledgeDir, KnowledgeStore } from "../../../../loki-ts/src/knowledge/store.ts";
import { actorLabel } from "./actor.ts";
import { readOriginUrl } from "../../../../loki-ts/src/util/engine_origin.ts";
import { otherHostFor } from "../../../../loki-ts/src/integrations/other_hosts.ts";
import { changeAt } from "../../../../loki-ts/src/integrations/host_names.ts";

type RepoRow = { sourceId: string; realpath: string; name: string };
/** The top folder of a git checkout of its own: a .git directory, or a .git file of a submodule or of a worktree whose main folder is gone. A linked worktree whose
 *  main folder is here is listed under that main repository, not on its own. */
export function ownCheckout(dir: string): boolean {
  try {
    const g = join(dir, ".git");
    if (statSync(g).isDirectory()) return true;
    const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(g, "utf8"))?.[1]?.trim(), main = gitdir && /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(resolve(dir, gitdir))?.[1];
    if (!main) return true;
    try { return !statSync(join(main, ".git")).isDirectory(); } catch { return true; }
  } catch { return false; }
}
/** The one rule for which rows of local_repos are repositories of this computer to list: the folder is the top of a checkout of its own, is not the home folder and is
 *  not a throwaway path (LOKI_CONTROL_ALLOW_TMP=1 lifts that, as for discovery); or it has runs that name no origin_repo, whose folder name is the only name that work has
 *  (runs with an origin are listed by that origin, reposWithRuns). A throwaway path is never listed. */
export function listedRepos(db: Db, env: NodeJS.ProcessEnv = process.env, unnamed: ReadonlySet<string> = unnamedSources(db)): RepoRow[] {
  return db.select({ sourceId: localRepos.sourceId, realpath: localRepos.realpath, name: localRepos.name }).from(localRepos).all().filter((r) => isListed(r, unnamed, env));
}
/** The sources with a run that names no repository. */
const unnamedSources = (db: Db): Set<string> => new Set(db.selectDistinct({ s: runs.sourceId }).from(runs).where(isNull(runs.originRepo)).all().map((x) => x.s));
const isListed = (r: RepoRow, unnamed: ReadonlySet<string>, env: NodeJS.ProcessEnv): boolean => {
  if (env["LOKI_CONTROL_ALLOW_TMP"] !== "1" && isThrowawayPath(r.realpath)) return false;
  if (unnamed.has(r.sourceId)) return true;
  const dir = realDir(r.realpath);
  return !!dir && dir !== realDir(env["HOME"] || homedir()) && ownCheckout(dir);
};

/** Upsert every locally discovered folder, so a run's folder is always found by its source_id, and drop the rows whose folder is gone and that no run on this Hub
 *  names. What a page lists of them is listedRepos. Runs, changes and events are never touched. Returns the number of folders found. */
export function syncLocalRepos(db: Db, repoDir: string, env: NodeJS.ProcessEnv = process.env): number {
  const now = new Date().toISOString();
  const found = discoverLocalRepos(repoDir, env);
  for (const r of found) {
    db.insert(localRepos).values({ sourceId: r.sourceId, realpath: r.realpath, name: r.name, discoveredAt: now })
      .onConflictDoUpdate({ target: localRepos.sourceId, set: { realpath: r.realpath, name: r.name } }).run();
  }
  const withRuns = new Set(db.selectDistinct({ s: runs.sourceId }).from(runs).all().map((x) => x.s));
  for (const r of db.select({ sourceId: localRepos.sourceId, realpath: localRepos.realpath }).from(localRepos).all()) {
    if (!withRuns.has(r.sourceId) && !realDir(r.realpath)) db.delete(localRepos).where(eq(localRepos.sourceId, r.sourceId)).run();
  }
  return found.length;
}

/** The local directories a repository name can mean: a checkout whose folder has that name, or a checkout whose runs recorded an origin `owner/<name>`
 *  (the dashboard names a repository by its GitHub name, and a checkout of asklokesh/FireLater may sit in a folder called `work`). Existing directories only. */
export function repoPathsByName(db: Db, name: string): string[] {
  return repoPathLookup(db)(name);
}
/** Reuse one snapshot when comparing an application with many checkout names. Never send paths to a client. */
export function repoPathLookup(db: Db): (name: string) => string[] {
  const paths = new Map<string, Set<string>>();
  const add = (name: string, path: string) => {
    if (!paths.has(name)) paths.set(name, new Set());
    paths.get(name)!.add(path);
  };
  const bySource = new Map<string, string>();
  for (const r of db.select().from(localRepos).all()) {
    add(r.name, r.realpath);
    bySource.set(r.sourceId, r.realpath);
  }
  for (const { s, r } of db.selectDistinct({ s: runs.sourceId, r: runs.originRepo }).from(runs).all()) {
    const path = bySource.get(s);
    if (path && r !== null) add(r.split("/").pop()!, path);
  }
  return name => [...(paths.get(name) ?? [])].filter(d => { try { return statSync(d).isDirectory(); } catch { return false; } });
}
/** Records a folder as a repository of this Hub (local_repos), so GET /v1/repos, GET /v1/workspace and a start know it at once. addRepo uses it too. */
export function rememberRepo(db: Db, dir: string): { source_id: string; name: string; folder: string } | null {
  const real = realDir(dir);
  if (!real) return null;
  const sourceId = shipSourceId(real), name = basename(real);
  db.insert(localRepos).values({ sourceId, realpath: real, name, discoveredAt: new Date().toISOString() })
    .onConflictDoUpdate({ target: localRepos.sourceId, set: { realpath: real, name } }).run();
  return { source_id: sourceId, name, folder: real };
}
/** What knownToKnowledge did: how many checkouts this Hub knows, how many it connected now, and the ones it could not (name and one plain sentence, never a path). */
export interface KnownRead { known: number; connected: number; unread: { name: string; why: string }[] }
const reading = new Map<string, Promise<KnownRead>>();
const unreadWhy = (e: unknown): string => {
  const m = String((e as Error)?.message ?? e);
  if (/already connected/.test(m)) return "Another repository with this name is already connected from a different folder.";
  if (/not a git checkout/.test(m)) return "This folder is not a git checkout with a commit.";
  return "Loki could not connect this folder.";
};
/** One list, not two: every folder of local_repos that is a checkout and is not yet a knowledge source is connected and read (k.connect, k.sync), so what the
 *  Repositories page shows is what a search reads. `only`: just these folders. A second call while one runs for the same organisation waits for it. */
export function knownToKnowledge(db: Db, k: Knowledge, o: { only?: readonly string[]; sync?: boolean } = {}): Promise<KnownRead> {
  const key = `${k.store.tenant}|${(o.only ?? []).join(",")}`;
  const going = reading.get(key);
  if (going) return going;
  const run = (async (): Promise<KnownRead> => {
    const rows = listedRepos(db).map((r) => ({ real: r.realpath })), want = o.only ? new Set(o.only) : null;
    const have = new Set(k.store.sources().filter((s) => s.kind === "code").map((s) => s.location));
    const out: KnownRead = { known: 0, connected: 0, unread: [] };
    for (const real of [...new Set(rows.map((r) => r.real))].sort()) {
      if (want && !want.has(real)) continue;
      if (!realDir(real) || headOf(real) === null) continue; // a folder that is gone, or no checkout with a commit, is not a repository to read
      out.known++;
      if (have.has(real) || k.disconnected(real)) continue; // a person's disconnect holds until a person adds it again
      try {
        const s = k.connect(real);
        out.connected++;
        if (o.sync !== false) await k.sync(s);
      } catch (e) {
        out.unread.push({ name: basename(real), why: unreadWhy(e) });
      }
    }
    return out;
  })().finally(() => { reading.delete(key); });
  reading.set(key, run);
  return run;
}
/** The knowledge layer of this Hub's owner, over the Hub's own database; null when the Hub keeps its data elsewhere or the layer is off. The caller closes it. */
function layerOf(db: Db, env: NodeJS.ProcessEnv): { k: Knowledge; close: () => void } | null {
  const sqlite = (db as unknown as { $client?: import("bun:sqlite").Database }).$client;
  if (!sqlite || /^(0|off|false|no)$/i.test((env["LOKI_KNOWLEDGE"] ?? "").trim())) return null;
  const index = new CodeIndex(knowledgeDir(env), env);
  return { k: new Knowledge(new KnowledgeStore(sqlite, knowledgeDir(env), ownerOrg(db) ?? "", undefined, actorLabel), index, { env }), close: () => index.close() };
}
/** The folders a clone is writing now, each with its owner/name: a half-written one already names its origin, so it must not read as a repository. */
const cloning = new Map<string, string>();
/** POST /v1/repos/add: gh repo clone owner/name into <apps folder>/<name>, then record the folder so GET /v1/repos lists it and a start can use it. */
export async function addRepo(db: Db, gh: GhRunner, repo: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: true; repo: string; folder: string; searchable: boolean } | { ok: false; status: 400 | 409; error: string }> {
  const r = repo.trim(), parts = r.split("/"), name = parts[1] ?? "";
  if (!OWNER_NAME.test(r) || parts.length !== 2 || !/^[A-Za-z0-9]/.test(name)) return { ok: false, status: 400, error: "Name the repository as owner/name, such as acme/storefront, then press Add again." };
  const dest = join(appsDir(env), name);
  // a folder of that name is this repository only when its own origin says so: another owner's repository may have the same name
  const here = (dir: string): boolean => { try { return repoId(dir).key.toLowerCase().endsWith(`/${r.toLowerCase()}`); } catch { return false; } };
  // Add is a person's act: it ends an earlier disconnect of this folder, then the folder is read for search. A layer that cannot read it never fails the add.
  const read = async (real: string, onlyDisconnected: boolean): Promise<boolean | null> => {
    const layer = layerOf(db, env);
    if (!layer) return null;
    try {
      if (onlyDisconnected && !layer.k.disconnected(real)) return null;
      layer.k.allowAgain(real);
      const got = await knownToKnowledge(db, layer.k, { only: [real] });
      return got.known > 0 && got.unread.length === 0; // nothing read (a clone with no commit) is not searchable
    } catch { return false; } finally { layer.close(); }
  };
  const busy = cloning.get(dest);
  if (busy !== undefined) return { ok: false, status: 409, error: busy.toLowerCase() === r.toLowerCase() ? "Loki is still cloning this repository. Wait a minute, then press Add again." : `Another repository called ${name} is being cloned into Loki's apps folder.` };
  // GitHub ignores case in a name and a folder may be called anything, so a known folder whose origin is exactly this GitHub repository counts too
  const exact = (dir: string): boolean => { try { return repoId(dir).key.toLowerCase() === `${env["GH_HOST"]?.trim() || "github.com"}/${r}`.toLowerCase(); } catch { return false; } };
  const there = [dest, ...repoPathsByName(db, name)].find((d) => existsSync(d) && here(d))
    ?? db.select({ p: localRepos.realpath }).from(localRepos).all().map((x) => x.p).find((d) => existsSync(d) && !managedWorktree(d) && exact(d));
  if (there) {
    const real = realDir(there);
    // a clone that ran past its time may have finished after the answer: remember it, once git has written its commit and its index
    if (real && !db.select().from(localRepos).where(eq(localRepos.realpath, real)).get()) {
      if (headOf(real) === null || (existsSync(join(real, ".git", "HEAD")) && !existsSync(join(real, ".git", "index")))) return { ok: false, status: 409, error: `The copy of this repository in Loki's apps folder is not finished. Wait a minute, then press Add again. If this stays, remove the folder called ${name}. The folder is ${real}.` };
      rememberRepo(db, real);
      return { ok: true, repo: r, folder: real, searchable: (await read(real, false)) === true };
    }
    const again = real ? await read(real, true) : null;
    if (real && again !== null) { rememberRepo(db, real); return { ok: true, repo: r, folder: real, searchable: again }; }
    return { ok: false, status: 409, error: "This repository is already on this machine." };
  }
  if (existsSync(dest)) return { ok: false, status: 409, error: `Another folder called ${name} is already in Loki's apps folder, at ${dest}. Rename or remove it, then press Add again.` };
  try { mkdirSync(appsDir(env), { recursive: true }); } catch { return { ok: false, status: 409, error: "Loki could not make its apps folder. Check that it can be written, then press Add again." }; }
  cloning.set(dest, r);
  let out: Awaited<ReturnType<GhRunner>>;
  try { out = await gh(["repo", "clone", r, dest]); } finally { cloning.delete(dest); }
  if (out.code !== 0) return { ok: false, status: 409, error: ghTrouble(out.stderr, out.code, "this repository") };
  const real = realDir(dest);
  if (!real) return { ok: false, status: 409, error: "gh finished, but the folder is not there. Press Add again." };
  rememberRepo(db, real);
  // the same folder is read for search, so the next wide change finds it
  return { ok: true, repo: r, folder: real, searchable: (await read(real, false)) === true };
}
/** How far the sign-in that copied a repository reaches, read from the host after the add; null when the host did not say. Nothing is refused here. */
export async function accessOf(gh: GhRunner, repo: string): Promise<{ say: string; wider: string[]; narrow: string } | null> {
  // codeHostAccess asks one question at a time and takes no promise: each is fetched when it is first asked, then it is read again
  const seen = new Map<string, { ok: boolean; out: string; err: string }>();
  for (;;) {
    let ask: string[] | undefined;
    const got = codeHostAccess(repo, (args) => seen.get(JSON.stringify(args)) ?? (ask = args, { ok: false, out: "", err: "" }));
    if (!ask) return got ? { say: got.say, wider: got.wider, narrow: got.wider.length ? NARROW_HOW : "" } : null;
    const out = await gh(ask);
    seen.set(JSON.stringify(ask), { ok: out.code === 0, out: out.stdout, err: out.stderr });
  }
}
/** The address a person opens for an origin, with any sign-in in the address removed. */
export const webUrl = (origin: string): string => origin.replace(/^git@([^:/]+):/, "https://$1/").replace(/^ssh:\/\/git@/, "https://").replace(/\/\/[^/@]*@/, "//").replace(/\.git$/, "");
/** True when a push or a fetch has left a branch of origin in this folder. */
export const originHasBranch = async (folder: string): Promise<boolean> => (await safeGitRun(folder, ["for-each-ref", "--count=1", "refs/remotes/origin"])).stdout.trim() !== "";
export type MadeRemote =
  | { ok: true; url: string; pushed: boolean; say: string }
  | { ok: false; status: 400 | 409 | 502; code: "has_remote" | "no_login" | "name_taken" | "busy" | "host_refused"; error: string; url?: string };
const makingRemote = new Set<string>();
/** The first push of a folder's branch to this very address. A session can write the folder's own git settings (a hook, another push address), so the branch is copied
 *  into an empty repository that holds none of them and goes out from there (as integrations/git_plain.ts pushes). Null when it is there, else why not. */
async function pushFirst(folder: string, origin: string): Promise<string | null> {
  const branch = (await safeGitRun(folder, ["symbolic-ref", "--short", "HEAD"])).stdout.trim(), ref = `refs/heads/${branch}`;
  if (!branch) return "the folder is on no branch";
  let clean = "";
  try {
    clean = mkdtempSync(join(tmpdir(), "loki-push-"));
    const steps: [string, string[], boolean][] = [
      [clean, ["init", "-q", "--bare", "--template="], false],
      [clean, ["fetch", "-q", "--no-tags", folder, `+${ref}:${ref}`], false],
      [clean, [...credArgs(origin), "push", "-q", origin, `${ref}:${ref}`], true],
      [folder, ["update-ref", `refs/remotes/origin/${branch}`, ref], false],
      [folder, ["config", `branch.${branch}.remote`, "origin"], false],
      [folder, ["config", `branch.${branch}.merge`, ref], false],
    ];
    for (const [dir, args, net] of steps) {
      const r = await safeGitRun(dir, args, net ? { allowToken: true, timeoutMs: 180_000 } : {});
      if (r.exitCode !== 0) return r.stderr.trim() || "git gave no answer";
    }
    return null;
  } catch (e) { return (e as Error).message; } finally { if (clean) rmSync(clean, { recursive: true, force: true }); }
}
/** A private repository on the code host for a folder that has none, and the folder pushed there. A folder whose origin holds no branch is only pushed.
 *  That origin has to be a private repository this login administers: a session can write any address there. Claimed in the audit before anything leaves this
 *  computer; one at a time per folder. It never deletes a repository. */
export async function makeRemote(db: Db, gh: GhRunner, folder: string, name: string): Promise<MadeRemote> {
  const target = basename(folder);
  const no = (status: 400 | 409 | 502, code: Extract<MadeRemote, { ok: false }>["code"], error: string, url?: string): MadeRemote => {
    audit(db, { kind: "repo.remote", target, result: "refused", detail: error.slice(0, 500) });
    return { ok: false, status, code, error, ...(url ? { url } : {}) };
  };
  const words = (t: string): string => t.trim().replace(/\/\/[^/@\s]*@/g, "//").slice(0, 300);
  const pushFailed = (url: string, why: string): MadeRemote => {
    const say = `The repository was made at ${url} but the first push failed: ${words(why)}. Press again to push.`;
    audit(db, { kind: "repo.remote", target, result: "refused", detail: say.slice(0, 500) });
    return { ok: true, url, pushed: false, say };
  };
  const done = (url: string, result: "made" | "pushed"): MadeRemote => {
    audit(db, { kind: "repo.remote", target, result, detail: url });
    return { ok: true, url, pushed: true, say: `${name} is on the code host now, private. The next change is built as a pull request you can merge. The work that is finished stays as it is.` };
  };
  if (makingRemote.has(folder)) return no(409, "busy", "Loki is already making a repository for this folder. Wait for it to finish.");
  makingRemote.add(folder);
  try {
    const origin = readOriginUrl(folder);
    if (origin) {
      const url = webUrl(origin);
      const heads = await safeGitRun(folder, [...credArgs(origin), "ls-remote", "--heads", "origin"], { allowToken: true, timeoutMs: 180_000 });
      if (heads.exitCode !== 0) return no(502, "host_refused", `This folder names a repository at ${url}, but nothing answered there: ${words(heads.stderr) || "no answer"}. Nothing was pushed.`, url);
      if (heads.stdout.trim() !== "") return no(409, "has_remote", `This folder already has a repository: ${url}.`, url);
      let seen: { isPrivate?: unknown; viewerPermission?: unknown } = {};
      try { seen = JSON.parse((await gh(["repo", "view", url, "--json", "isPrivate,viewerPermission"])).stdout) as typeof seen; } catch { /* no answer is no yes */ }
      if (seen?.isPrivate !== true || seen.viewerPermission !== "ADMIN") return no(409, "host_refused", `This folder names a repository at ${url}, and the code host does not say that it is a private one of this login. Nothing was pushed.`, url);
      audit(db, { kind: "repo.remote", target, result: "intent", detail: url });
      const why = await pushFirst(folder, origin);
      return why === null ? done(url, "pushed") : pushFailed(url, why);
    }
    if (!NEW_APP.test(name)) return no(400, "host_refused", "A repository name uses lowercase letters, digits and hyphens, up to 40 characters.");
    audit(db, { kind: "repo.remote", target, result: "intent", detail: name });
    const out = await gh(["repo", "create", name, "--private", "--source", folder, "--remote", "origin"]);
    const made = readOriginUrl(folder);
    if (made) {
      const why = await pushFirst(folder, made);
      return why === null ? done(webUrl(made), "made") : pushFailed(webUrl(made), why);
    }
    if (/HTTP 401|gh auth login|not logged in|bad credentials/i.test(out.stderr)) return no(409, "no_login", "The code host's tool on this computer is not signed in. A person signs in there once, then press again.");
    if (/already exists/i.test(out.stderr)) return no(409, "name_taken", "A repository with this name is there already. Choose another name.");
    if (/ENOENT|command not found|not found: gh/i.test(out.stderr)) return no(502, "host_refused", ghTrouble(out.stderr, out.code, "this repository"));
    return no(502, "host_refused", words(out.stderr) || "The code host's tool did not make the repository.");
  } finally { makingRemote.delete(folder); }
}
/** Display names only, sorted and de-duplicated, without a checkout a person disconnected, unless runs name no other than its folder. Only the shown list
 *  leaves it out: stop, withdraw and delivery still reach every folder of listedRepos. */
export function repoNames(db: Db, env: NodeJS.ProcessEnv = process.env): string[] {
  const sqlite = (db as unknown as { $client?: import("bun:sqlite").Database }).$client;
  // with the layer off, Add could not end a disconnect, so none is applied
  const off = /^(0|off|false|no)$/i.test((env["LOKI_KNOWLEDGE"] ?? "").trim());
  const store = sqlite && !off ? new KnowledgeStore(sqlite, knowledgeDir(env), ownerOrg(db) ?? "") : null;
  // what cannot be read is not taken as a disconnect: the folder stays listed
  const gone = (dir: string): boolean => { try { return !!store && disconnectedCheckout(store, dir); } catch { return false; } };
  const unnamed = unnamedSources(db);
  return [...new Set(listedRepos(db, env, unnamed).filter((r) => unnamed.has(r.sourceId) || !gone(r.realpath)).map((r) => r.name))].sort();
}

/** GET /v1/repos. `act` is the loopback-only router; `peerIsLoopback` checks the real socket address. */
export type GhRunner = (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
/** gh with a fixed argv and no shell. At the timeout the child gets SIGKILL (a gh that ignores TERM held a pass 40 s), and a backstop two seconds
 *  later answers exit 124 even if the child's close never comes, so no caller waits forever. */
export const ghRunner = (bin = "gh", timeoutMs = 15000): GhRunner => (argv) => new Promise((done) => {
  let settled = false;
  const finish = (r: { code: number; stdout: string; stderr: string }): void => { if (!settled) { settled = true; clearTimeout(backstop); done(r); } };
  const child = execFile(bin, argv, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 32_000_000, shell: false }, (err, stdout, stderr) => {
    if (err) {
      const e = err as { code?: unknown; killed?: boolean; signal?: string | null; message: string };
      // a killed child has no code and no stderr, and Node's own message holds the whole argv (a GraphQL query): never let that reach a page
      if (e.killed || e.signal === "SIGKILL") return finish({ code: 124, stdout: "", stderr: "timed out" });
      const msg = /^Command failed:/.test(e.message) ? "" : e.message;
      return finish({ code: typeof e.code === "number" ? e.code : 1, stdout: String(stdout), stderr: String(stderr || msg) });
    }
    finish({ code: 0, stdout: String(stdout), stderr: String(stderr) });
  });
  const backstop = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } finish({ code: 124, stdout: "", stderr: "gh did not exit" }); }, timeoutMs + 2000);
});
export const defaultGh: GhRunner = ghRunner();
/** gh for a clone: it may take longer than the 15 seconds a listing is given. */
export const cloneGh: GhRunner = ghRunner("gh", 180_000);
const OWNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;

/** owner/name of the repositories Add a repository copied into Loki's apps folder, so Pull request checks can offer one before its first run. */
export function addedRepos(db: Db, env: NodeJS.ProcessEnv = process.env): string[] {
  const apps = realDir(appsDir(env)), host = `${env["GH_HOST"]?.trim() || "github.com"}/`.toLowerCase(), out = new Set<string>();
  if (!apps) return [];
  const listed = new Set(repoNames(db, env));
  for (const r of db.select().from(localRepos).all()) {
    if (!listed.has(r.name) || !r.realpath.startsWith(apps + sep) || !existsSync(r.realpath)) continue;
    try { const k = repoId(r.realpath).key; if (k.toLowerCase().startsWith(host) && OWNER_NAME.test(k.slice(host.length))) out.add(k.slice(host.length)); } catch { /* no origin: nothing to name it by */ }
  }
  return [...out].sort();
}

/** owner/name of a registered repo (by display name), from the origin_repo its runs recorded. Null when the name is not registered or has no known origin. */
export function registeredOwnerName(db: Db, name: string): string | null {
  for (const r of db.select().from(localRepos).where(eq(localRepos.name, name)).all()) {
    const o = db.select({ o: runs.originRepo }).from(runs).where(eq(runs.sourceId, r.sourceId)).all().map((x) => x.o).find((x): x is string => !!x && OWNER_NAME.test(x));
    if (o) return o;
  }
  return null;
}

// PR state for the Spend merge rate and the Delivered merged mark, cached in pr_state. GitHub is read with gh (fixed argv, no shell), one `pr list` per repo;
// another code host is read through its adapter, at the origin of a checkout on this machine.
// The route answers from the cache at once and refreshes stale rows in the background, so a page never waits on GitHub. A failed lookup stores nothing.
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9._-]{1,100})\/pull\/([0-9]{1,7})(?:[/?#].*)?$/;
/** One pull request under every URL variant (/files, ?diff=split, a fragment, owner or name case): its canonical URL (owner and name lower
 *  case) and its key "owner/name#N". Null for anything that is not a GitHub pull request URL. pr_outcomes rows are keyed by the canonical URL. */
export function prKeyOf(url: string | null | undefined): { url: string; key: string; repo: string; number: number } | null {
  const m = url ? PR_URL.exec(url) : null;
  if (!m) return null;
  const repo = `${m[1]}/${m[2]}`.toLowerCase(), number = Number(m[3]);
  return { url: `https://github.com/${repo}/pull/${number}`, key: `${repo}#${number}`, repo, number };
}
export const PR_TTL_MS = { open: 10 * 60_000, closed: 24 * 3_600_000 } as const; // a merged PR never changes back
const PR_RETRY_MS = 60_000, PR_MAX_URLS = 300, PR_LIST_LIMIT = 200, PR_VIEW_MAX = 20;
type PrKind = "merged" | "open" | "closed";
const prKind = (state: unknown, mergedAt: unknown): PrKind | null => {
  const s = String(state ?? "").toUpperCase();
  return s === "MERGED" || (s === "CLOSED" && typeof mergedAt === "string" && mergedAt !== "") ? "merged" : s === "OPEN" ? "open" : s === "CLOSED" ? "closed" : null;
};
const prStale = (kind: string, checkedAt: string, now: number): boolean => kind !== "merged" && now - Date.parse(checkedAt) > PR_TTL_MS[kind === "open" ? "open" : "closed"];

/** Reads the state of `want` (urls the cache lacks or holds stale), one gh call per repo plus a few single reads for PRs older than the list window. Writes only what gh answered. */
async function refreshPrState(db: Db, gh: GhRunner, want: string[], failed: Map<string, number>, now: () => number): Promise<void> {
  const byRepo = new Map<string, Map<number, string>>();
  for (const u of want) { const m = PR_URL.exec(u)!; const repo = `${m[1]}/${m[2]}`; (byRepo.get(repo) ?? byRepo.set(repo, new Map()).get(repo)!).set(Number(m[3]), u); }
  const save = (url: string, kind: PrKind, mergedAt: unknown, draft: unknown): void => {
    const row = { prUrl: url, state: kind, mergedAt: typeof mergedAt === "string" && mergedAt ? mergedAt : null, checkedAt: new Date(now()).toISOString(), draft: typeof draft === "boolean" ? Number(draft) : null };
    db.insert(prState).values(row).onConflictDoUpdate({ target: prState.prUrl, set: row }).run();
    failed.delete(url);
  };
  for (const [repo, nums] of byRepo) {
    const seen = new Set<number>();
    const l = await gh(["pr", "list", "--repo", repo, "--state", "all", "--limit", String(PR_LIST_LIMIT), "--json", "number,state,mergedAt,isDraft"]);
    if (l.code === 0) {
      try {
        const j = JSON.parse(l.stdout) as unknown;
        if (Array.isArray(j)) for (const p of j as Array<{ number?: unknown; state?: unknown; mergedAt?: unknown; isDraft?: unknown }>) {
          const url = typeof p.number === "number" ? nums.get(p.number) : undefined, kind = prKind(p.state, p.mergedAt);
          if (url && kind) { save(url, kind, p.mergedAt, p.isDraft); seen.add(p.number as number); }
        }
      } catch { /* unreadable list: the urls stay unanswered and are retried after the backoff */ }
    }
    let views = 0;
    for (const [n, url] of nums) {
      if (seen.has(n)) continue;
      if (l.code !== 0 || views++ >= PR_VIEW_MAX) { failed.set(url, now()); continue; } // gh that cannot list a repository is not asked once more for each pull request
      const v = await gh(["pr", "view", String(n), "--repo", repo, "--json", "state,mergedAt,isDraft"]);
      let kind: PrKind | null = null, mergedAt: unknown, draft: unknown;
      if (v.code === 0) { try { const j = JSON.parse(v.stdout) as { state?: unknown; mergedAt?: unknown; isDraft?: unknown }; kind = prKind(j.state, j.mergedAt); mergedAt = j.mergedAt; draft = j.isDraft; } catch { kind = null; } }
      if (kind) save(url, kind, mergedAt, draft); else failed.set(url, now());
    }
  }
}

/** refreshPrState for pull requests that are not on github.com. The host is the one of the checkout's origin, so the key goes there only; the address gives
 *  the number, and only when it lies under that origin. One list per checkout gives the open ones, any other gets one mergeState. No host, checkout or key:
 *  nothing is stored and the address waits like a failed gh read. */
async function refreshHostPrState(db: Db, want: { url: string; folder: string }[], failed: Map<string, number>, now: () => number): Promise<void> {
  const byFolder = new Map<string, string[]>();
  for (const w of want) (byFolder.get(w.folder) ?? byFolder.set(w.folder, []).get(w.folder)!).push(w.url);
  const save = (url: string, kind: PrKind, draft: boolean | null): void => {
    const row = { prUrl: url, state: kind, mergedAt: null, checkedAt: new Date(now()).toISOString(), draft: draft === null ? null : Number(draft) };
    db.insert(prState).values(row).onConflictDoUpdate({ target: prState.prUrl, set: row }).run();
    failed.delete(url);
  };
  for (const [folder, urls] of byFolder) {
    const miss = (u: string): void => { failed.set(u, now()); };
    try {
      const origin = readOriginUrl(folder), host = origin ? otherHostFor(origin, process.env) : null;
      const asks = urls.map((url) => ({ url, change: origin ? changeAt(origin, url) : null }));
      for (const a of asks) if (!host || !a.change) miss(a.url);
      const named = asks.filter((a) => a.change);
      if (!origin || !host || named.length === 0) continue;
      const ask = { repoDir: folder, pinnedOrigin: origin, env: process.env };
      const l = await host.listChanges(ask);
      if (!l.ok) { for (const a of named) miss(a.url); continue; }
      const open = new Map(l.value.map((c) => [c.change, c.draft]));
      let views = 0;
      for (const a of named) {
        const draft = open.get(a.change!);
        if (draft !== undefined) { save(a.url, "open", draft); continue; }
        if (views++ >= PR_VIEW_MAX) { miss(a.url); continue; }
        const v = await host.mergeState({ ...ask, change: a.change! });
        const kind = v.ok && ["open", "merged", "closed"].includes(v.value.state) ? v.value.state : null;
        if (kind) save(a.url, kind, null); else miss(a.url);
      }
    } catch { for (const u of urls) miss(u); }
  }
}

// C2 DELIVERY: the pipeline watch for deploys Loki did not perform. Runs after a refresh pass, only when ${LOKI_DATA_DIR:-~/.loki}/delivery.json
// names the Change's repository (no file: no query and no gh call). For at most DELIVERY_PER_PASS merged Changes per pass, in change id order from a keyset cursor,
// that have no terminal observation yet: `gh pr view` for the merge commit and `gh run list --commit` for the configured workflow (two gh calls
// each, so at most 20 per pass, whatever the number of Changes). The result is one deploy.recorded in the change stream change-observed of the
// source "observed-delivery" through ingest(), source observed:github_actions, never signed and never counted. A gh failure or rate limit ends the
// pass, writes nothing, keeps the previous value and prints one stderr line. Passes are at least DELIVERY_RETRY_MS apart.
export const DELIVERY_PER_PASS = 10, DELIVERY_RETRY_MS = 60_000, OBSERVED_SOURCE_ID = "observed-delivery", OBSERVED_RUN = "change-observed";
/** Watch candidates: merged, in a configured repository, and not done. A Change is done once a run of its merge commit was observed succeeded; one
 *  observed failed stays a candidate while its newest observation is younger than failed_recheck_hours (24 by default; 0 never re-checks), so a
 *  workflow re-run that succeeds after a recorded failure is still read. */
export function deliveryWhere(repoNames: string[], recheckFailedHours = 24, now: number = Date.now()): SQL | undefined {
  const cutoff = recheckFailedHours === 0 ? "9999-12-31T23:59:59Z" : new Date(now - recheckFailedHours * 3_600_000).toISOString().replace(/\.\d+Z$/, "Z");
  const st = sql`json_extract(case when json_valid(${events.data}) then ${events.data} end, '$.status')`;
  const terminal = sql`(select json_extract(case when json_valid(${events.data}) then ${events.data} end, '$.change_id') from ${events} where ${events.type} = 'deploy.recorded' and ${events.sourceId} = ${OBSERVED_SOURCE_ID}
    group by json_extract(case when json_valid(${events.data}) then ${events.data} end, '$.change_id') having sum(case when ${st} = 'succeeded' then 1 else 0 end) > 0
    or (sum(case when ${st} = 'failed' then 1 else 0 end) > 0 and max(json_extract(case when json_valid(${events.data}) then ${events.data} end, '$.observed_at')) < ${cutoff}))`;
  const repos = sql.join(repoNames.map((r) => sql`lower(${changes.prUrl}) like ${`https://github.com/${r}/pull/%`}`), sql` or `);
  // an observation made under a run's old change id counts for the Change that run was joined to
  const joined = sql`(select change_id from runs where run_id in ${terminal} and change_id != run_id)`;
  return and(eq(prState.state, "merged"), sql`${changes.changeId} not in ${terminal}`, sql`${changes.changeId} not in ${joined}`, sql`(${repos})`);
}
/** One page of watch candidates after a change id: the changes primary key from the cursor, joined to pr_state by its primary key. */
export const deliveryPage = (db: Db, where: SQL | undefined, after: string) =>
  db.select({ id: changes.changeId, url: changes.prUrl }).from(changes).innerJoin(prState, eq(prState.prUrl, changes.prUrl))
    .where(and(where, gt(changes.changeId, after))).orderBy(asc(changes.changeId)).limit(DELIVERY_PER_PASS);
/** An invalid settings file is reported once per process and problem, not on every pass. */
const settingsWarned = new Set<string>();
/** cursor: a keyset cursor, the last change id the previous pass read. A pass walks the changes primary key from there in change id order (no OFFSET)
 *  and stops at DELIVERY_PER_PASS candidates, so a Change whose run is missing or still running does not hold the others back: every candidate is
 *  read within ceil(candidates / DELIVERY_PER_PASS) passes. It is not "never a scan": rows that are not candidates (not merged, another repository,
 *  already done) are walked over, and when fewer than a page of candidates remain the cursor resets and that pass walks the whole primary key.
 *  Measured at 5000 merged Changes with 4995 done: about 5 ms per page, most of it the done-list subquery over the observed events. The caller
 *  keeps the cursor between passes. */
export async function observeDeploys(db: Db, gh: GhRunner, env: NodeJS.ProcessEnv = process.env, cursor: { after: string } = { after: "" }): Promise<number> {
  const { settings, problem } = loadDeliverySettings(env);
  if (problem) { if (!settingsWarned.has(problem)) { settingsWarned.add(problem); process.stderr.write(`loki-control: delivery settings ignored: ${problem.slice(0, 300)}\n`); } return 0; }
  if (!settings || Object.keys(settings.repos).length === 0) return 0;
  const where = deliveryWhere(Object.keys(settings.repos), settings.failed_recheck_hours);
  const page = () => deliveryPage(db, where, cursor.after).all();
  let rows = page();
  if (rows.length === 0 && cursor.after !== "") { cursor.after = ""; rows = page(); }
  cursor.after = rows.length < DELIVERY_PER_PASS ? "" : rows[rows.length - 1]!.id;
  let written = 0, tried = 0;
  for (const r of rows) {
    const m = r.url ? PR_URL.exec(r.url) : null;
    if (!m) continue;
    const repo = `${m[1]}/${m[2]}`.toLowerCase(), pipe = settings.repos[repo];
    if (!pipe) continue;
    if (tried++ >= DELIVERY_PER_PASS) break;
    const obs = await githubActionsObserver(gh, pipe.workflow).observe({ repo, pr: Number(m[3]) });
    if (!obs.ok) { process.stderr.write(`loki-control: pipeline watch stopped for this pass: ${repo}#${m[3]}: ${obs.reason}; previous values kept\n`); break; }
    const run = obs.value?.run;
    if (!obs.value || !run) continue;
    // the last status stored for this run, not any: a re-run keeps its id and can return to a status recorded before
    const last = db.select({ status: sql<string | null>`json_extract(case when json_valid(${events.data}) then ${events.data} end, '$.status')` }).from(events).where(and(eq(events.sourceId, OBSERVED_SOURCE_ID), eq(events.type, "deploy.recorded"),
      sql`json_extract(case when json_valid(${events.data}) then ${events.data} end, '$.change_id') = ${r.id} and json_extract(case when json_valid(${events.data}) then ${events.data} end, '$.pipeline_run_id') = ${run.id}`)).orderBy(desc(events.seq)).limit(1).get();
    if (last?.status === run.status) continue;
    const seq = (db.select({ m: sql<number | null>`max(${events.seq})` }).from(events).where(and(eq(events.sourceId, OBSERVED_SOURCE_ID), eq(events.runId, OBSERVED_RUN))).get()?.m ?? -1) + 1;
    const ts = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const res = ingest(db, { source: OBSERVED_SOURCE_ID, run_id: OBSERVED_RUN, events: [{ v: 1, seq, ts, run: OBSERVED_RUN, type: "deploy.recorded", stage: null, data: {
      change_id: r.id, environment: pipe.environment, status: run.status, commit: obs.value.mergeCommit, source: OBSERVED_GITHUB, pr: `${repo}#${m[3]}`, pipeline_run_id: run.id, url: run.url, observed_at: ts, started_at: run.startedAt,
    } }] });
    if (res.status === 200 && res.body.accepted > 0) written++;
  }
  return written;
}

/** What the code host said about the pull requests this Hub holds. read() answers from the cache at once and starts one background pass for those never read or too old
 *  (one pass at a time for GitHub and one for the other hosts, PR_TTL_MS apart, a failed one again after a minute); checking says a pass is on its way. GET /v1/work and GET /v1/pr-state share one reader. */
export interface PrReader { /** Pull requests no run names, a goal's own, read with the rest from now on. */ also?: (urls: string[]) => void; read: () => { states: Record<string, { state: PrKind; merged_at: string | null; checked_at: string; draft: boolean | null }>; checking: boolean } }
export function prReader(db: Db, gh: GhRunner = defaultGh, now: () => number = Date.now): PrReader {
  const failed = new Map<string, number>();
  let inflight: Promise<void> | null = null, away: Promise<void> | null = null, observing: Promise<void> | null = null, lastObserve = 0;
  const cursor = { after: "" }, more = new Set<string>();
  return { also: (urls) => { for (const u of urls) if (PR_URL.test(u) && more.size < PR_MAX_URLS) more.add(u); }, read: () => {
    // The pull requests the work list shows: ones never asked about first, then open ones, then the rest, newest first, so a store with more
    // than PR_MAX_URLS pull requests is read in the end and a merged one is not asked about again. One on another host that was never read comes after
    // the open ones: with no key for that host it stays unread, and it must not push the others out of the list.
    const age = sql`max(${runs.startedAt})`, rank = sql`case when max(${prState.state}) is null then (case when ${runs.prUrl} like 'https://github.com/%' then 0 else 2 end) when max(${prState.state}) = 'open' then 1 else 3 end`;
    // An address on another host is listed only when this machine has a checkout of its run's source: that checkout names the host that is asked.
    const listed = db.select({ u: runs.prUrl, folder: sql<string | null>`max(${localRepos.realpath})` }).from(runs).leftJoin(prState, eq(prState.prUrl, runs.prUrl)).leftJoin(localRepos, eq(localRepos.sourceId, runs.sourceId))
      .where(sql`${runs.prUrl} like 'https://github.com/%/pull/%' or (${runs.prUrl} like 'https://%' and ${runs.prUrl} not like 'https://github.com/%' and ${localRepos.realpath} is not null)`)
      .groupBy(runs.prUrl).orderBy(rank, desc(age)).limit(PR_MAX_URLS).all().filter((r) => !r.u!.startsWith("https://github.com/") || PR_URL.test(r.u!));
    const urls = [...new Set([...listed.map((r) => r.u!), ...more])], folders = new Map(listed.filter((r) => !PR_URL.test(r.u!)).map((r) => [r.u!, r.folder!]));
    const cached = new Map(db.select().from(prState).all().map((r) => [r.prUrl, r]));
    const t = now();
    const want = urls.filter((u) => { const r = cached.get(u); return (!r || prStale(r.state, r.checkedAt, t)) && !(failed.has(u) && t - failed.get(u)! < PR_RETRY_MS); });
    const onGh = want.filter((u) => !folders.has(u)), elsewhere = want.flatMap((u) => (folders.has(u) ? [{ url: u, folder: folders.get(u)! }] : []));
    if (onGh.length > 0 && !inflight) inflight = refreshPrState(db, gh, onGh, failed, now).catch(() => { for (const u of onGh) failed.set(u, now()); }).finally(() => { inflight = null; });
    // its own pass: a code host that is slow to answer never holds up what GitHub is asked
    if (elsewhere.length > 0 && !away) away = refreshHostPrState(db, elsewhere, failed, now).finally(() => { away = null; });
    // C2: the pipeline watch rides the same background pass, never this request (a failure is one stderr line inside observeDeploys or here)
    if (!observing && t - lastObserve >= DELIVERY_RETRY_MS && existsSync(deliverySettingsPath())) {
      lastObserve = t;
      observing = (inflight ?? Promise.resolve()).then(() => observeDeploys(db, gh, process.env, cursor)).then(() => undefined, (e) => { try { process.stderr.write(`loki-control: pipeline watch failed: ${String((e as Error)?.message ?? e).slice(0, 200)}\n`); } catch { /* nothing more */ } }).finally(() => { observing = null; });
    }
    const states: ReturnType<PrReader["read"]>["states"] = {};
    for (const u of urls) { const r = cached.get(u); if (r) states[u] = { state: r.state as PrKind, merged_at: r.mergedAt, checked_at: r.checkedAt, draft: r.draft === null ? null : r.draft === 1 }; }
    return { states, checking: inflight !== null || away !== null };
  } };
}
/** Somebody waits for these pull requests: the next read asks GitHub about them again when their answer is older than a minute, not ten. */
export function prSoon(db: Db, urls: readonly string[]): void {
  if (urls.length === 0) return;
  db.update(prState).set({ checkedAt: new Date(0).toISOString() }).where(and(inArray(prState.prUrl, [...urls]), eq(prState.state, "open"), lt(prState.checkedAt, new Date(Date.now() - PR_RETRY_MS).toISOString()))).run();
}
/** GET /v1/pr-state: `{ states: { <pr_url>: { state, merged_at, checked_at, draft } }, checking }` (draft is what GitHub said at checked_at, null when it was not asked). A url with no entry is unknown once checking is false. Loopback only. */
export function mountPrState(act: Hono, peerIsLoopback: (c: Context) => boolean, prs: PrReader): void {
  act.get("/v1/pr-state", (c) => (peerIsLoopback(c) ? c.json(prs.read()) : c.json({ error: "loopback only" }, 403)));
}

// ---- the machine record (loki-ts/src/util/repo_record.ts, plan 2026-12-09 section 5): repositories known by key, and run folders found through it ----

/** A repository the Hub can act on: its record key, its GitHub owner/name (null for a local or non-GitHub key) and its record directory (null when
 *  this machine has no record for it yet, for example a repository known only from runs another machine shipped). */
export interface KnownRepo { key: string; ownerName: string | null; dir: string | null }
const HOST_KEY = /^[a-z0-9_][a-z0-9_.-]{0,99}\/[^/]/;
/** The record directory of a key when record.json is there and names that key; null otherwise (a bad key never throws). */
export function recordOf(key: string): string | null {
  try {
    const dir = recordDir(key);
    const j = JSON.parse(readFileSync(join(dir, "record.json"), "utf8")) as { id?: unknown; display?: unknown };
    return j.id === key ? dir : null;
  } catch { return null; }
}
const recordDisplay = (dir: string): string | null => {
  try { const d = (JSON.parse(readFileSync(join(dir, "record.json"), "utf8")) as { display?: unknown }).display; return typeof d === "string" && OWNER_NAME.test(d) ? d : null; } catch { return null; }
};
/** Resolves what the Hub page sends: "owner/name" (the GitHub name, any case), a record key ("github.com/owner/name", "local/<root>"), or a registered
 *  folder's display name (the older form). Known means a record exists for the key, or a run recorded that origin_repo (compared case-insensitively).
 *  Null for anything else. The record wins for the spelling of owner/name; the path never leaves the server. */
export function resolveRepo(db: Db, repo: string): KnownRepo | null {
  const r = repo.trim();
  if (!r || r.length > 300 || r.includes("\0")) return null;
  let key: string | null = null, given: string | null = null;
  if (OWNER_NAME.test(r) && r.split("/").length === 2) { key = parseRemote(`https://github.com/${r}`)?.key ?? null; given = r; }
  else if (HOST_KEY.test(r) && r.split("/").length >= 2) { key = r === r.toLowerCase() ? r : null; }
  else { const o = registeredOwnerName(db, r); if (o) { key = parseRemote(`https://github.com/${o}`)?.key ?? null; given = o; } }
  if (!key) return null;
  const dir = recordOf(key);
  const segs = key.split("/"), github = segs[0] === "github.com" && segs.length === 3;
  const slug = github ? `${segs[1]}/${segs[2]}` : null;
  const seen = slug ? db.selectDistinct({ o: runs.originRepo }).from(runs).where(sql`lower(${runs.originRepo}) = ${slug}`).all().map((x) => x.o).find((o): o is string => !!o && OWNER_NAME.test(o)) ?? null : null;
  if (!dir && !seen) return null;
  return { key, ownerName: slug ? (dir ? recordDisplay(dir) : null) ?? seen ?? given ?? slug : null, dir };
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const realDir = (p: string): string | null => { try { const r = realpathSync(p); return statSync(r).isDirectory() ? r : null; } catch { return null; } };
/** The folder a run ran in, for stop, retry, resume, steer, ready and publish. local_repos first (filled by local discovery); else the record index:
 *  the run's start line in a record's runs.jsonl (findRun), accepted only when the record is under ~/.loki/repos, the folder exists and is a managed
 *  worktree of that record (under <record>/worktrees/) or a folder registered for this source (the record's checkouts/<source>.json, local_repos or
 *  the projects registry), and sourceId(folder) equals the source asked for. Anything else is null. Never throws. */
export function runFolderOf(db: Db, source: string, run: string): string | null {
  if (!RUN_ID.test(source) || !RUN_ID.test(run) || source.includes("..") || run.includes("..")) return null;
  try {
    const row = db.select({ p: localRepos.realpath }).from(localRepos).where(eq(localRepos.sourceId, source)).get();
    const known = row ? realDir(row.p) : null;
    if (known) return known;
    const hit = findRun(source, run);
    if (!hit) return null;
    const root = realDir(join(process.env.HOME || homedir(), ".loki", "repos")), rec = realDir(hit.dir), folder = realDir(hit.start.path);
    if (!root || !rec || !folder || !rec.startsWith(root + sep)) return null;
    const wt = realDir(join(rec, "worktrees"));
    const managed = !!wt && folder.startsWith(wt + sep);
    let registered = false;
    try { const j = JSON.parse(readFileSync(join(rec, "checkouts", `${source}.json`), "utf8")) as { path?: unknown; source_id?: unknown }; registered = j.source_id === source && typeof j.path === "string" && realDir(j.path) === folder; } catch { /* not registered there */ }
    if (!registered) registered = [...db.select({ p: localRepos.realpath }).from(localRepos).all().map((x) => x.p), ...registryRepos()].some((p) => realDir(p) === folder);
    if (!managed && !registered) return null;
    return shipSourceId(folder) === source ? folder : null;
  } catch { return null; }
}
/** Where what a runner sent is kept (the folder holding seen/). app.ts sets it; until then the home seenHome(null) gives, not imported because artifacts.ts imports this file. */
let sentHome = join(process.env.HOME || homedir(), ".loki", "control");
export function setSentHome(dir: string): void {
  sentHome = dir;
}
/** The folder of the files a runner sent for a run, when it is there and is no link. */
export function sentRun(source: string, run: string): string | null {
  if (!RUN_ID.test(source) || !RUN_ID.test(run) || source.includes("..") || run.includes("..")) return null;
  try {
    const at = join(sentHome, "seen", source, run);
    if (!lstatSync(at).isDirectory()) return null;
    return realpathSync(at) === join(realpathSync(sentHome), "seen", source, run) ? at : null;
  } catch { return null; }
}
/** The base a run's worktree was cut from, for an act on a run whose folder is gone: the record's mirror.git, else a checkout the record registers.
 *  Found from the run's start line under the checks runFolderOf makes (record under ~/.loki/repos). Null when there is none. Never throws. */
export function runBaseOf(db: Db, source: string, run: string): { git: string; record: string; originalDir: string; kind: "mirror" | "checkout"; branch: string | null } | null {
  if (!RUN_ID.test(source) || !RUN_ID.test(run) || source.includes("..") || run.includes("..")) return null;
  try {
    const hit = findRun(source, run);
    if (!hit) return null;
    const root = realDir(join(process.env.HOME || homedir(), ".loki", "repos")), record = realDir(hit.dir);
    if (!root || !record || !record.startsWith(root + sep)) return null;
    const b = hit.start.branch;
    const branch = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/.test(b) && !b.includes("..") ? b : null;
    const mirror = hit.start.kind === "managed" ? realDir(join(record, "mirror.git")) : null;
    if (mirror) return { git: mirror, record, originalDir: hit.start.path, kind: "mirror", branch };
    const checkout = checkoutsOf(record)[0]?.path;
    return checkout ? { git: checkout, record, originalDir: hit.start.path, kind: "checkout", branch } : null;
  } catch { return null; }
}
/** The folders this computer has of a run, the one it ran in first, then the copy its repository's record keeps, then what a runner sent; each with the repository it belongs to
 *  (owner/name in lower case, null when it has no known remote). A folder that is a link is left out. */
export function runDirsOf(db: Db, source: string, run: string): { dir: string; repo: string | null }[] {
  if (!RUN_ID.test(source) || !RUN_ID.test(run) || source.includes("..") || run.includes("..")) return [];
  const folder = runFolderOf(db, source, run), out: { dir: string; repo: string | null }[] = [];
  for (const find of [() => folder && { at: join(folder, ".loki", "runs", run), repo: originSlug(folder) }, () => { const at = keptRun(source, run); return at && { at, repo: resolve(at, "../..").split(sep).slice(-2).join("/") }; }, () => {
    const at = sentRun(source, run);
    return at && { at, repo: db.select({ o: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()?.o ?? null };
  }]) {
    try {
      const hit = find();
      if (!hit) continue;
      const dir = realpathSync(hit.at);
      if (dir === join(realpathSync(join(hit.at, "..")), run)) out.push({ dir, repo: hit.repo?.toLowerCase() ?? null });
    } catch { /* not here: the next place */ }
  }
  return out;
}
/** One file of a run, wherever this computer still has it: the folder the run ran in (runFolderOf), else the copy its repository's record keeps once that folder
 *  is gone. `name` is a fixed name, or one the caller checked against a list. The real path must stay in the run's folder. Null when neither has it. */
export function runFileOf(db: Db, source: string, run: string, name: string): string | null {
  for (const { dir } of runDirsOf(db, source, run)) {
    try {
      const file = realpathSync(join(dir, name));
      if (file.startsWith(dir + sep) && statSync(file).isFile()) return file;
    } catch { /* not here: the next place */ }
  }
  return null;
}

/** HUB-ACTIONS: the one sentence for an action this Hub has no way to reach (code repo_not_local on every action route): neither the run's folder, the
 *  base its worktree was cut from, nor a runner has what the action needs. */
export function notLocalSentence(action: "stop" | "retry" | "resume" | "steer" | "publish" | "ready" | "close", _run?: string): string {
  const what: Record<typeof action, string> = {
    stop: "This run is not running on this computer or on a runner this Hub knows, so there is nothing here to stop.",
    retry: "This Hub no longer knows the repository of this run, so it cannot start it again.",
    resume: "The work of this run is gone from this computer and from its runner, so it cannot go on. Start the issue again.",
    steer: "This run has ended and its work is gone, so a note cannot reach it.",
    publish: "The branch of this run is gone from this computer and was never pushed, so no pull request can be opened.",
    ready: "The branch of this run is gone from this computer, so it cannot be marked ready here.",
    close: "This Hub no longer knows this run, so it cannot close its issue.",
  };
  return what[action];
}
/** The in-flight key of one issue: its repository's record key and the number, whichever route or folder starts it (routes/start.ts). */
export const issueKey = (repoKey: string, n: number): string => `issue:${repoKey}#${n}`;
/** True when a folder is a Loki-managed worktree: under ~/.loki/repos and inside a record's worktrees/ directory. */
export function managedWorktree(folder: string): boolean {
  const root = realDir(join(process.env.HOME || homedir(), ".loki", "repos")), f = realDir(folder);
  return !!root && !!f && f.startsWith(root + sep) && f.slice(root.length + 1).split(sep).includes("worktrees");
}

/** gh's own failure, said in plain words for the page: not installed, not signed in, or the first line of what gh printed. */
export function ghTrouble(stderr: string, code: number, what?: string): string {
  const t = stderr.trim();
  if (/ENOENT|command not found|not found: gh|no such file/i.test(t)) return `Loki needs the GitHub CLI (gh) to ${what ? `read ${what}` : "list issues"}. Install it, then run gh auth login.`;
  if (/SAML|grant your OAuth token access/i.test(t)) return "This GitHub sign-in is not authorized for the organization's single sign-on. Run gh auth refresh, authorize it for the organization on GitHub, then refresh.";
  if (/not accessible by|HTTP 403.*(permission|scope)/i.test(t)) return "This GitHub sign-in may not read this. Its token lacks the permission, or the organization does not allow it.";
  if (/Resource limits for this query|maxBuffer/i.test(t)) return "GitHub says this repository has too much to read in one go. Try again in a moment.";
  if (/HTTP 401|gh auth login|not logged in|authentication|bad credentials|GH_TOKEN/i.test(t)) return "The GitHub CLI (gh) is not signed in, or its sign-in has expired. Run gh auth login, then refresh.";
  if (/HTTP 404|could not resolve to a repository/i.test(t)) return "GitHub did not find this repository, or this sign-in cannot see it. Check gh auth status, then refresh.";
  if (/rate limit|HTTP 403/i.test(t)) return "GitHub refused the request for now (often its rate limit). Try again in a few minutes.";
  if (code === 124 || /timed out|timeout/i.test(t)) return "GitHub took too long to answer. Try again in a moment.";
  return `GitHub could not ${what ? `give ${what}` : "list the issues"}: ${t.split("\n")[0]!.slice(0, 200) || `gh exited with ${code}`}`;
}

/** The folders a person ran Loki in for this repository (the record's checkouts/<id>.json, kind user, the folder still there and still a clone of
 *  this repository, the same checks the start route makes): the id the start route takes, the folder's name (never its path) and when Loki last
 *  saw it. Newest first. */
export const userCheckouts = (dir: string | null): { id: string; name: string; last_seen: string | null }[] => checkoutsOf(dir).map(({ path: _, ...x }) => x);
function checkoutsOf(dir: string | null): { id: string; name: string; last_seen: string | null; path: string }[] {
  if (!dir) return [];
  let key = "";
  try { const id = (JSON.parse(readFileSync(join(dir, "record.json"), "utf8")) as { id?: unknown }).id; key = typeof id === "string" ? id : ""; } catch { return []; }
  const out: ReturnType<typeof checkoutsOf> = [];
  let files: string[] = [];
  try { files = readdirSync(join(dir, "checkouts")).filter((f) => /^[0-9a-f]{16}\.json$/.test(f)); } catch { return []; }
  for (const f of files) {
    try {
      const j = JSON.parse(readFileSync(join(dir, "checkouts", f), "utf8")) as { path?: unknown; source_id?: unknown; kind?: unknown; last_seen?: unknown };
      if (j.kind !== "user" || typeof j.path !== "string" || j.source_id !== f.slice(0, 16)) continue;
      const real = realDir(j.path);
      if (!real || shipSourceId(real) !== j.source_id) continue;
      let k = ""; try { k = repoId(real).key; } catch { k = ""; }
      if (k !== key) continue;
      out.push({ id: j.source_id, name: basename(real), last_seen: typeof j.last_seen === "string" ? j.last_seen : null, path: real });
    } catch { /* unreadable: left out */ }
  }
  return out.sort((a, b) => (b.last_seen ?? "").localeCompare(a.last_seen ?? ""));
}
/** The folder on this machine a start in owner/name runs in: the checkout a person last used Loki in, else a folder this Hub knows whose own origin is that repository.
 *  Never one of Loki's own copies; null when there is none. */
export function startFolder(db: Db, repoDir: string, repo: string): string | null {
  const want = repo.toLowerCase().replace(/\.git$/, ""), name = repo.replace(/\.git$/i, "").split("/").pop() ?? "";
  const is = (dir: string): boolean => { try { return !!realDir(dir) && !managedWorktree(dir) && repoId(dir).key.toLowerCase().endsWith(`/${want}`); } catch { return false; } };
  const used = checkoutsOf(resolveRepo(db, want)?.dir ?? null)[0];
  return used?.path ?? [repoDir, ...repoPathsByName(db, name), ...registryRepos()].find(is) ?? null;
}
/** The folder work a person gave in words is started again in, or null when this machine cannot go on with it: the folder it ran in, or, when it ran in a copy of
 *  Loki's own, the checkout the person last used Loki in. Only the record of the machine it ran on knows its pull request (loki-ts issues_run.ts takeStep). */
export function wordsFolder(db: Db, source: string, run: string, originRepo: string | null): string | null {
  const at = runFolderOf(db, source, run);
  if (at && !managedWorktree(at)) return at;
  const key = originRepo ? parseRemote(`https://github.com/${originRepo}`)?.key ?? null : null, rec = key ? recordOf(key) : null;
  if (!rec || !(at || listRecordRuns(rec).some((x) => x.start.run_id === run && x.start.source_id === source))) return null;
  return checkoutsOf(rec)[0]?.path ?? null;
}

/** GET /v1/repos/issues row. updated_at is gh's updatedAt; leased_by is a live lease from the record (never its folder); last_run from the record's issue file. */
export type IssueRow = { number: number; title: string; url: string; labels: string[]; updated_at: string | null; covered_by_pr: boolean; open_pr: PrCover | null; live: boolean; starting: boolean; leased_by: { run_id: string; host_id: string; expires_at: string } | null; last_run: string | null };
export const ISSUES_LIMIT = 200, PRS_LIMIT = OPEN_PR_LIMIT;
type IssuePr = { headRefName: string; title?: string; body?: string; url?: string; isDraft?: boolean; headRepositoryOwner?: { login?: string } };
async function issuePrList(gh: GhRunner, ownerName: string): Promise<IssuePr[] | null> {
  // The extra row distinguishes exactly 500 from a partial list. A partial read must keep Start off.
  const r = await gh(["pr", "list", "--repo", ownerName, "--state", "open", "--json", "number,headRefName,body,title,url,isDraft,headRepositoryOwner", "--limit", String(PRS_LIMIT + 1)]);
  if (r.code !== 0) return null;
  try {
    const rows = JSON.parse(r.stdout) as IssuePr[];
    return Array.isArray(rows) && rows.length <= PRS_LIMIT && rows.every((p) => p && typeof p.headRefName === "string" && p.headRefName &&
      (p.body == null || typeof p.body === "string") && (p.title == null || typeof p.title === "string")) ? rows : null;
  } catch { return null; }
}
/** The open issue numbers an open Loki pull request already covers (issues_run.ts coveredIssues, the rule `loki issues run` dedupes by), or null when
 *  gh could not list them. */
export async function coveredByPr(gh: GhRunner, ownerName: string): Promise<Set<number> | null> {
  const list = await issuePrList(gh, ownerName);
  return list && coveredIssues(ownerName, list);
}
/** HUB-ACTIONS: what a start of an issue does when an open Loki pull request already covers it, decided by the CLI's own rerun rule
 *  (issues_run.ts openLokiPrGuard): a ready pull request is skipped ("ready"); a draft whose body lists open holds is continued by the start
 *  ("continue", the CLI takes those holds as its task and updates the same pull request); a draft with nothing open is skipped ("nothing_open").
 *  Only a pull request whose head is owned by the repository's owner counts, as in the CLI (a row with no owner field counts, so an older gh never
 *  starts a duplicate). Holds are read from the pull request body, as the CLI does in a fresh managed worktree (no local receipt there). */
export type PrCover = { url: string; draft: boolean; open_holds: number; cover: "ready" | "continue" | "nothing_open" };
export async function openLokiPrs(gh: GhRunner, ownerName: string): Promise<Map<number, PrCover> | null> {
  const list = await issuePrList(gh, ownerName);
  if (!list) return null;
  const owner = ownerName.split("/")[0]!.toLowerCase(), out = new Map<number, PrCover>();
  for (const p of list) {
    const login = p.headRepositoryOwner?.login;
    if (typeof login === "string" && login.toLowerCase() !== owner) continue;
    for (const n of coveredIssues(ownerName, [p])) {
      const draft = p.isDraft === true, holds = draft ? draftHolds("", { runId: null, body: p.body ?? "" }).holds.length : 0;
      const c: PrCover = { url: p.url ?? p.headRefName ?? "", draft, open_holds: holds, cover: !draft ? "ready" : holds > 0 ? "continue" : "nothing_open" };
      const prev = out.get(n);
      if (!prev || (prev.cover === "continue" && c.cover !== "continue")) out.set(n, c); // two pull requests for one issue: the one that blocks wins
    }
  }
  return out;
}
/** The live lease on issue n in a record, as the Hub may show it (no pid, no folder), or null. */
export function liveLease(dir: string | null, n: number): { run_id: string; host_id: string; expires_at: string } | null {
  if (!dir) return null;
  const l = readLease(dir, n);
  return l && l.live ? { run_id: l.lease.run_id, host_id: l.lease.host_id, expires_at: l.lease.expires_at } : null;
}

// ---- GET /v1/verify-pr/checks and /v1/verify-pr/setup (release 11.250.0): the "Loki verify" check of open pull requests, and the file that turns it on.
// Read from GitHub with this machine's gh login; nothing is stored or written. Loopback only, like /v1/pr-state (gh can be spawned). ----
export const CHECKS_PRS = 50, CHECKS_TTL_MS = 60_000, CHECK_SUMMARY_MAX = 20_000;
export const CHECK_KINDS = ["VERIFIED", "TESTED", "FAILED", "NOT_PROVEN", "NO_PROOF", "BLOCKED", "QUEUE", "OTHER_COMMIT"] as const;
const checksQuery = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:$n,orderBy:{field:UPDATED_AT,direction:DESC}){totalCount nodes{number title url isDraft updatedAt author{login} baseRef{target{oid}} headRefOid commits(last:1){nodes{commit{checkSuites(first:5,filterBy:{checkName:"Loki verify"}){nodes{checkRuns(first:10,filterBy:{checkName:"Loki verify"}){nodes{name externalId title summary text conclusion status completedAt permalink}}}}}}}}}}}`;
export interface VerifyCheck { kind: (typeof CHECK_KINDS)[number] | null; conclusion: string | null; title: string; summary: string; url: string | null; completed_at: string | null }
/** receipt: what Loki's own run said about this pull request, from this Hub's store (null when no run of Loki's opened it). current: the receipt covers the pull request's head commit now
 *  (false: someone pushed since; null: the receipt's head is not readable here). */
export interface VerifyReceipt { source_id: string; run_id: string; label: string; verdict: string | null; signed: boolean; at: string | null; head_sha: string | null; current: boolean | null }
export interface VerifyPr { number: number; title: string; url: string; draft: boolean | null; author: string | null; head_sha: string; base_sha?: string; stale?: true; proof_source?: true; updated_at: string | null; check: VerifyCheck | null; receipt?: VerifyReceipt | null }
const str = (x: unknown): string | null => (typeof x === "string" ? x : null);
/** The kind a check run carries in its external_id (`loki-verify/1 <KIND>`), or null for a run from before that form or one this code does not know. */
export const kindOfExternalId = (x: unknown): VerifyCheck["kind"] => {
  const m = typeof x === "string" ? /^loki-verify\/1 ([A-Z_]+)$/.exec(x) : null;
  return m && (CHECK_KINDS as readonly string[]).includes(m[1]!) ? (m[1] as VerifyCheck["kind"]) : null;
};
/** A mismatch marks a check stale. Never forward the raw decision or use it to grant proof access. */
function changedRevisions(text: unknown, head: string, base: string | null): boolean {
  if (typeof text !== "string" || text.length > 4096) return false;
  try {
    const d = JSON.parse(text);
    const differs = (value: unknown, pin: string | null) =>
      typeof value === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value) && value !== pin;
    return d?.version === 1 && (d.outcome === "stale" || differs(d.head, head) || differs(d.base, base) || differs(d.target, base));
  } catch { return false; }
}

/** The rows of one repository from gh's GraphQL answer; one "Loki verify" run of each head commit: the newest with our kind, else the newest. Null when the answer is not the expected shape. */
export function parseChecks(stdout: string, proofSource = false): { prs: VerifyPr[]; truncated: boolean } | null {
  let j: any;
  try { j = JSON.parse(stdout); } catch { return null; }
  const conn = j?.data?.repository?.pullRequests;
  if (!conn || !Array.isArray(conn.nodes)) return null;
  const prs: VerifyPr[] = [];
  for (const n of conn.nodes) {
    if (!n || !Number.isSafeInteger(n.number) || typeof n.title !== "string" || typeof n.url !== "string") continue;
    const runs: any[] = [];
    for (const s of n.commits?.nodes?.[0]?.commit?.checkSuites?.nodes ?? []) for (const r of s?.checkRuns?.nodes ?? []) if (r && r.name === "Loki verify") runs.push(r);
    // Any workflow job can be named "Loki verify", so a run that carries our kind wins over one that does not.
    // Then newest first: a run still going (no completedAt) is the newest of all.
    const ours = (x: any): number => (kindOfExternalId(x.externalId) ? 1 : 0);
    runs.sort((a, b) => ours(b) - ours(a) || (str(b.completedAt) ?? "9").localeCompare(str(a.completedAt) ?? "9"));
    const r = runs[0], head = str(n.headRefOid) ?? "", base = str(n.baseRef?.target?.oid);
    const stale = r && (changedRevisions(r.text, head, base) || ("baseRef" in n && !base && !!r.conclusion));
    prs.push({
      number: n.number, title: n.title, url: n.url, draft: typeof n.isDraft === "boolean" ? n.isDraft : null, author: str(n.author?.login), head_sha: head, updated_at: str(n.updatedAt),
      ...(base ? { base_sha: base } : {}), ...(stale ? { stale: true as const } : {}),
      ...(proofSource && !stale ? { proof_source: true as const } : {}),
      check: r ? { kind: kindOfExternalId(r.externalId), conclusion: str(r.conclusion)?.toLowerCase() ?? null, title: str(r.title) ?? "", summary: (str(r.summary) ?? "").slice(0, CHECK_SUMMARY_MAX), url: str(r.permalink), completed_at: str(r.completedAt) } : null,
    });
  }
  return { prs, truncated: typeof conn.totalCount === "number" && conn.totalCount > prs.length };
}
/** What Loki's own newest finished run said about each pull request, so a pull request Loki opened shows its receipt and never "No check yet". The run is found by the
 *  pull request's address (GitHub ignores case in it); current compares the receipt's head commit with the pull request's own, as far as this machine can read it. */
export function receiptsFor(db: Db, prs: readonly VerifyPr[]): Map<string, VerifyReceipt> {
  const out = new Map<string, VerifyReceipt>();
  if (prs.length === 0) return out;
  const want = new Map(prs.map((p) => [p.url.toLowerCase(), p] as const));
  const rows = db.select().from(runs).where(and(isNotNull(runs.endedAt), sql`lower(${runs.prUrl}) in (${sql.join([...want.keys()].map((u) => sql`${u}`), sql`, `)})`)).orderBy(desc(runs.endedAt), asc(runs.runId)).all();
  for (const r of rows) {
    const key = r.prUrl!.toLowerCase();
    if (out.has(key)) continue;
    const p = parseRun(r), d = displayFor(db, r.sourceId, r.runId, p.effective_verdict ?? null), loc = runDirFor(db, r.sourceId, r.runId);
    const head = loc ? readRunJson(loc.runDir, "receipt.json")?.["head_sha"] : null, sha = typeof head === "string" && /^[0-9a-f]{40}$/.test(head) ? head : null, now = want.get(key)!.head_sha;
    out.set(key, { source_id: r.sourceId, run_id: r.runId, label: d.display_label ?? p.effective_verdict ?? "UNKNOWN", verdict: p.effective_verdict ?? null, signed: p.attested && p.sig_checked, at: r.endedAt, head_sha: sha, current: sha && now ? sha === now : null });
  }
  return out;
}
/** The Hub's own version: what LOKI_VERSION_FILE or the VERSION file of this install says (the version a file written now is pinned to). */
export const hubVersion = (): string => { for (const f of [process.env.LOKI_VERSION_FILE, join(import.meta.dir, "../../../../VERSION")]) { try { if (f) { const v = readFileSync(f, "utf8").trim(); if (v) return v; } } catch { /* next */ } } return "unknown"; };
/** The loki-mode version a workflow file is pinned to: the reusable workflow's tag, or the npm version of the self-contained file. Null when it names none. */
export const pinnedVersion = (file: string): string | null => /loki-verify-pr\.yml@v(\d+\.\d+\.\d+[\w.-]*)/.exec(file)?.[1] ?? /loki-mode@(\d+\.\d+\.\d+[\w.-]*)/.exec(file)?.[1] ?? null;
const CALLER_PATH = ".github/workflows/loki-verify.yml", FIT_FILES_MAX = 20_000;

type VerifyRes = { status: 200 | 502; body: Record<string, unknown> };
const execFileP = (bin: string, args: string[], o: { cwd?: string; timeout: number; maxBuffer: number }): Promise<string> => new Promise((ok, no) => { execFile(bin, args, { ...o, encoding: "utf8", shell: false }, (e, out) => (e ? no(e) : ok(String(out)))); });
const GH_AT_ONCE = 4, MEMO_MAX = 50, FAIL_MS = 5_000, REFRESH_MIN_MS = 2_000;
// The Hub's planted-versions routes run `loki verify-pr --history planted ...` in the repository's clone. plantedCli is an object so a fixture can
// replace run. A status that is not zero keeps stderr too (the command's own words); exit null means no status: not run, signalled, or past the buffer.
const lokiBin = ["../../../bin/loki", "../../../../bin/loki"].map((p) => join(import.meta.dir, p)).find((p) => existsSync(p)) ?? "loki"; // as serve.ts
export const plantedCli = {
  run: (argv: string[], cwd: string): Promise<{ exit: number | null; out: string }> => new Promise((done) => {
    execFile(lokiBin, argv, { cwd, env: { ...childEnv(), GH_HOST: "github.com" }, encoding: "utf8", shell: false, maxBuffer: 64 * 1024 * 1024 }, (e, stdout, stderr) => {
      if (!e) return done({ exit: 0, out: String(stdout) });
      const code: unknown = e.code;
      if (typeof code === "number") return done({ exit: code, out: `${stdout}${stderr}` });
      done({ exit: null, out: code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "The command printed more than the Hub can hold, so no answer is shown." : "The loki command could not be run, or it was stopped before it finished." });
    });
  }),
};
const PLANTED_STATES = new Set(["none", "running", "stopping", "stopped", "done"]);
const PLANTED_KEYS = ["repo", "state", "sentence", "prs", "prs_done", "not_made", "rows", "per_version_s"];
/** A loki from before the planted command answers with a usage text that does not name it. */
const noPlanted = (r: { exit: number | null; out: string }): boolean => r.exit !== 0 && /^Usage:|unknown (command|option)/im.test(r.out) && !/\bplanted\b/.test(r.out);
const UPDATE_LOKI = "This copy of loki cannot plant versions yet. Update Loki on this machine.";
function plantedStatus(r: { exit: number | null; out: string }): Record<string, unknown> | null {
  if (r.exit !== 0) return null;
  try {
    const j: unknown = JSON.parse(r.out);
    if (!j || typeof j !== "object" || Array.isArray(j)) return null;
    const o = j as Record<string, unknown>;
    return PLANTED_KEYS.every((k) => k in o) && typeof o.repo === "string" && typeof o.sentence === "string" && PLANTED_STATES.has(o.state as string) ? o : null;
  } catch { return null; }
}

/** The folder of this machine that is a clone of github.com owner/name, found by its origin (the folder may be named anything). Null without one. */
async function checkoutOf(db: Db, repo: string): Promise<string | null> {
  const want = repo.toLowerCase();
  for (const d of new Set(db.select({ p: localRepos.realpath }).from(localRepos).all().map((r) => r.p))) {
    if (originSlug(d) !== want || !existsSync(d)) continue;
    try {
      const url = (await execFileP("git", ["-C", d, "remote", "get-url", "origin"], { timeout: 5000, maxBuffer: 100_000 })).trim();
      if (/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?github\.com[:/]/i.test(url)) return d;
    } catch { /* not a clone with an origin: next */ }
  }
  return null;
}

// Opt-in, tenant-scoped trust configuration. Read the current check independently of the requested revisions.
export interface PrProofSource {
  /** File-backed startup sources must match the Hub's home tenant. */
  local?: true;
  orgId: string;
  repo: string;
  branch: string;
  root: Record<string, unknown>;
  current(pr: number): Promise<{
    orgId: string; check: string; head: string; base: string;
    bundle: string; sha256: string; resultSha256: string; result?: string;
  } | null>;
}

/** Opt in with LOKI_CONTROL_PR_PROOF_DIR, a private absolute directory.
 * source.json names {orgId, repo, branch, root}. The owner places the exact
 * CLI result and statement in its numeric PR subdirectory. Every lookup
 * checks the current open PR and its latest completed check without caching.
 */
export function localPrProofSource(dir: string, gh: GhRunner = defaultGh): PrProofSource | undefined {
  const owned = (st: ReturnType<typeof lstatSync>) => !!st && st.uid === process.getuid?.() && !(Number(st.mode) & 0o077);
  const directory = (path: string) => {
    const st = lstatSync(path);
    return st.isDirectory() && owned(st) && realpathSync(path) === path;
  };
  const read = (path: string) => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || !owned(st) || st.nlink !== 1 || st.size > (4 << 20)) throw new Error("Invalid proof file");
      const bytes = readFileSync(fd);
      if (bytes.length !== st.size) throw new Error("Changed proof file");
      return bytes.toString("utf8");
    } finally { closeSync(fd); }
  };
  try {
    if (!directory(dir)) return;
    const config = read(join(dir, "source.json"));
    const { orgId, repo, branch, root } = JSON.parse(config);
    if (typeof orgId !== "string" || !orgId || typeof repo !== "string" || !OWNER_NAME.test(repo) ||
        typeof branch !== "string" || !isBranchName(branch) || !root || typeof root !== "object" || Array.isArray(root)) return;
    const [owner, name] = repo.split("/");
    return { orgId, repo, branch, root, local: true, async current(pr) {
      const path = join(dir, String(pr));
      if (!directory(dir) || !directory(path) || read(join(dir, "source.json")) !== config) return null;
      const result = read(join(path, "verify-pr-result.json"));
      const parsed = readResultFile(result);
      if (!parsed || parsed.pr.repo !== repo || parsed.pr.number !== pr || !parsed.head || !parsed.base) return null;
      const expected = checkRunFor(parsed);
      const query = `query($owner:String!,$name:String!,$n:Int!){
        repository(owner:$owner,name:$name){nameWithOwner defaultBranchRef{name}
          pullRequest(number:$n){number state headRefOid baseRefName baseRef{target{oid}}
            commits(last:1){nodes{commit{oid checkSuites(first:100,filterBy:{checkName:"Loki verify"}){
              pageInfo{hasNextPage} nodes{checkRuns(first:100,filterBy:{checkName:"Loki verify"}){
                pageInfo{hasNextPage} nodes{name status conclusion completedAt permalink externalId text}
              }}
            }}}}
          }
        }
      }`;
      const response = await gh(["api", "graphql", "--hostname", "github.com", "--method", "POST",
        "-f", "query=" + query, "-f", "owner=" + owner, "-f", "name=" + name, "-F", "n=" + pr]);
      if (response.code !== 0) return null;
      const data = JSON.parse(response.stdout), project = data.data?.repository, pull = project?.pullRequest;
      const commit = pull?.commits?.nodes?.[0]?.commit, suites = commit?.checkSuites;
      if (data.errors || project?.nameWithOwner !== repo || project.defaultBranchRef?.name !== branch ||
          pull?.number !== pr || pull.state !== "OPEN" || pull.baseRefName !== branch ||
          pull.baseRef?.target?.oid !== parsed.base || pull.headRefOid !== parsed.head || commit?.oid !== parsed.head ||
          pull.commits.nodes.length !== 1 || suites?.pageInfo?.hasNextPage !== false || !Array.isArray(suites.nodes)) return null;
      const checks: { status: string; completedAt: string; externalId: string; conclusion: string; text: string; permalink: string }[] = [];
      for (const suite of suites.nodes) {
        if (suite?.checkRuns?.pageInfo?.hasNextPage !== false || !Array.isArray(suite.checkRuns.nodes)) return null;
        checks.push(...suite.checkRuns.nodes.filter((r: any) => r?.name === "Loki verify"));
      }
      if (!checks.length || checks.some(r => r.status !== "COMPLETED" || !Number.isFinite(Date.parse(r.completedAt)))) return null;
      checks.sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
      const latest = checks[0]!;
      if ((checks[1] && Date.parse(checks[1].completedAt) === Date.parse(latest.completedAt)) ||
          latest.externalId !== expected.external_id || latest.conclusion?.toLowerCase() !== expected.conclusion ||
          latest.text !== expected.output.text || typeof latest.permalink !== "string" ||
          !latest.permalink.startsWith("https://github.com/" + repo + "/")) return null;
      const bundle = prDecision(parsed).outcome === "verified" ? read(join(path, PR_STATEMENT_FILE)) : "";
      const digest = (value: string) => createHash("sha256").update(value).digest("hex");
      return { orgId, check: latest.permalink, head: parsed.head, base: parsed.base,
        result, resultSha256: digest(result), bundle, sha256: digest(bundle) };
    } };
  } catch { return; }
}

/** Only the bounded, anonymous observations from the exact result. Never
 * forward runner names, raw reports or arbitrary properties from the file. */
export function reviewExamples(value: unknown) {
  const data = value as { rows?: unknown; truncated?: unknown } | null;
  if (!Array.isArray(data?.rows) || !data.rows.length || data.rows.length > 64 || typeof data.truncated !== "boolean") return;
  const states = ["pass", "fail", "missing", "skipped", "incomplete", "unknown", "load_error"];
  const rows = [];
  for (const row of data.rows) {
    if (!row || !Number.isSafeInteger(row.check) || row.check < 1 || typeof row.example !== "string" ||
        !/^[a-f0-9]{24}$/.test(row.example) || !states.includes(row.base) || !states.includes(row.head) ||
        !states.includes(row.merge) && row.merge !== "same_as_head" && row.merge !== "not_run") return;
    rows.push({ check: row.check, example: row.example, base: row.base, head: row.head, merge: row.merge });
  }
  return { rows, truncated: data.truncated };
}

export function mountVerifyPr(act: Hono, db: Db, peerIsLoopback: (c: Context) => boolean, ghRaw: GhRunner = defaultGh, now: () => number = Date.now, proofs?: PrProofSource): void {
  const memo = new Map<string, { at: number; res: VerifyRes }>(), flying = new Map<string, Promise<VerifyRes>>(), fitMemo = new Map<string, { at: number; lines: string[] | null }>();
  // at most GH_AT_ONCE gh processes at a time, however many pages ask; --hostname pins every call to the github.com the link and the file name
  let active = 0; const waiting: (() => void)[] = [];
  const gh: GhRunner = async (argv) => {
    if (active >= GH_AT_ONCE) await new Promise<void>((go) => waiting.push(go));
    active++;
    try { return await ghRaw(argv); } finally { active--; waiting.shift()?.(); }
  };
  const repoName = (v: unknown): string | null => { const r = typeof v === "string" ? v.trim() : ""; return OWNER_NAME.test(r) && r.split("/").length === 2 ? r : null; };
  const repoArg = (c: Context): string | null => repoName(c.req.query("repo"));
  const BAD = { error: "give repo as owner/name, for example asklokesh/loki-mode" };
  // Plain GETs, so any web page the person has open could start gh here: a browser that says the request came from another site is refused, and the
  // answers are kept (a failure for a few seconds, an answer for CHECKS_TTL_MS) and shared while one is on its way.
  const refuse = (c: Context): Response | null => {
    if (!peerIsLoopback(c)) return c.json({ error: "loopback only" }, 403);
    const site = (c.req.header("sec-fetch-site") ?? "").toLowerCase();
    if (site === "cross-site" || site === "same-site" || !originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
    return null;
  };
  const read = (key: string, c: Context, make: () => Promise<VerifyRes>): Promise<VerifyRes> => {
    const hit = memo.get(key), age = hit ? now() - hit.at : Infinity;
    if (hit && age < (hit.res.status === 200 ? CHECKS_TTL_MS : FAIL_MS) && !(hit.res.status === 200 && c.req.query("refresh") === "1" && age >= REFRESH_MIN_MS)) return Promise.resolve(hit.res);
    let p = flying.get(key);
    if (!p) {
      p = make().then((res) => {
        for (const [k, v] of memo) if (now() - v.at >= CHECKS_TTL_MS) memo.delete(k);
        while (memo.size >= MEMO_MAX) memo.delete(memo.keys().next().value as string);
        memo.set(key, { at: now(), res });
        return res;
      }).finally(() => { flying.delete(key); });
      flying.set(key, p);
    }
    return p;
  };
  // One-use selection references live only in this Hub. They confer no access
  // without the same owner check and a fresh read of both revisions.
  const handoffs = new Map<string, { id: string; expires: number; pins: string; retried?: boolean; busy?: boolean }>();
  const NO_CLONE = { state: "no_checkout", say: "Add this repository to this machine to plant versions in it." };
  act.get("/v1/verify-pr/planted", async (c) => {
    const no = refuse(c); if (no) return no;
    c.header("Cache-Control", "no-store");
    const repo = repoArg(c);
    if (!repo) return c.json(BAD, 400);
    const actor = currentActor();
    if (actor && actor.kind !== "owner" && actor.repos && !actor.repos.includes(repo.toLowerCase())) return c.json({ error: "Repository access denied." }, 403);
    const dir = await checkoutOf(db, repo);
    if (!dir) return c.json(NO_CLONE);
    const r = await plantedCli.run(["verify-pr", "--history", "planted", "status", repo, "--json"], dir);
    const status = plantedStatus(r);
    if (status) return c.json(status);
    return c.json({ error: noPlanted(r) ? UPDATE_LOKI : r.exit === null ? r.out : "Loki could not report the planted versions of this repository." }, 502);
  });
  // Start and stop. Nothing here posts to a code host; every request that reaches the handler leaves one audit row.
  const plantedPost = (stop: boolean) => async (c: Context): Promise<Response> => {
    let target = "";
    const answer = (status: 200 | 400 | 403 | 502, body: Record<string, unknown>, result: string): Response => {
      audit(db, { kind: "verify.planted", target, result, detail: `${stop ? "stop: " : "start: "}${String(body.said ?? body.say ?? body.error ?? "")}`.slice(0, 500) });
      return c.json(body, status);
    };
    const no = refuse(c);
    if (no) { answer(403, {}, "refused"); return no; }
    if (currentActor()?.kind !== "owner") return answer(403, { error: "A local owner must do this on this machine." }, "refused");
    const body = await c.req.json().catch(() => null) as { repo?: unknown; n?: unknown } | null;
    const repo = repoName(body?.repo), n = stop ? undefined : body?.n;
    if (!repo) return answer(400, BAD, "refused");
    target = repo;
    if (n !== undefined && !(typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 200)) return answer(400, { error: "give n as a whole number from 1 to 200" }, "refused");
    const dir = await checkoutOf(db, repo);
    if (!dir) return answer(200, NO_CLONE, "refused");
    const r = await plantedCli.run(["verify-pr", "--history", "planted", ...(stop ? ["stop"] : n === undefined ? [] : [String(n)]), repo], dir);
    if (noPlanted(r)) return answer(502, { error: UPDATE_LOKI }, "failed");
    if (r.exit === null) return answer(502, { error: r.out }, "failed");
    return answer(200, { ok: r.exit === 0, said: r.out }, r.exit !== 0 ? "refused" : stop ? "stopped" : "started");
  };
  act.post("/v1/verify-pr/planted", plantedPost(false));
  act.post("/v1/verify-pr/planted/stop", plantedPost(true));
  // Match verify-pr's pinned read. The PR's base.sha is not necessarily the live target tip.
  act.get("/v1/verify-pr/preview", async (c) => {
    const no = refuse(c); if (no) return no;
    c.header("Cache-Control", "no-store");
    const repo = repoArg(c), { pr, head, base, preflight } = c.req.query();
    const sha = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{40}$/.test(s) && !/^0+$/.test(s);
    if (!repo || !pr || !/^[1-9]\d{0,15}$/.test(pr) || !Number.isSafeInteger(Number(pr)) ||
        (preflight !== undefined && (preflight !== "1" || !sha(head) || !sha(base))) ||
        ((head !== undefined || base !== undefined) && (!sha(head) || !sha(base)))) {
      return c.json({ error: "Give one pull request number and, when rechecking, both full revisions." }, 400);
    }
    const actor = currentActor();
    if (actor && actor.kind !== "owner" && actor.repos && !actor.repos.includes(repo.toLowerCase())) {
      return c.json({ error: "Repository access denied." }, 403);
    }
    if (preflight && actor?.kind !== "owner") return c.json({ error: "A local owner must check this machine." }, 403);
    const claim = c.req.header("x-loki-verify-handoff"), key = repo.toLowerCase() + "#" + pr;
    const stale = () => c.json({ error: "The local selection expired or changed. Preview the pull request again." }, 409);
    if (claim !== undefined && (!preflight || !/^[a-f0-9]{32}$/.test(claim))) return stale();
    const selected = handoffs.get(key);
    if (claim && (!selected || selected.id !== claim || selected.expires <= now() || selected.busy)) return stale();
    if (claim && selected) selected.busy = true;
    else if (actor?.kind === "owner") handoffs.delete(key);
    const unavailable = () => c.json({ error: "Could not confirm an open pull request against the default branch. Check repository access and refresh." }, 502);
    const readGitHub = (path: string, filter: string) => gh(["api", "--hostname", "github.com", "--method", "GET", path, "--jq", filter]);
    try {
      const r = await readGitHub(`repos/${repo}/pulls/${pr}`,
        "{repo:.base.repo.full_name,number,state,merged,head:.head.sha,source:.head.ref,branch:.base.ref,defaultBranch:.base.repo.default_branch,files:.changed_files}");
      if (r.code !== 0) return unavailable();
      const p = JSON.parse(r.stdout);
      if (p.repo?.toLowerCase() !== repo.toLowerCase() || p.number !== Number(pr) || p.state !== "open" || p.merged !== false ||
          !sha(p.head) || typeof p.source !== "string" || !p.source || typeof p.branch !== "string" ||
          !isBranchName(p.branch) || p.branch !== p.defaultBranch || !Number.isSafeInteger(p.files) || p.files < 0) return unavailable();
      const ref = p.branch.split("/").map(encodeURIComponent).join("/");
      const tip = await readGitHub(`repos/${repo}/git/ref/heads/${ref}`, ".object.sha");
      const target = tip.stdout.trim();
      if (tip.code !== 0 || !sha(target)) return unavailable();
      if (head !== undefined && (head !== p.head || base !== target)) {
        return c.json({ error: "The head or base changed. Preview the pull request again." }, 409);
      }
      const preview = { repo, number: p.number, head: p.head, base: target, branch: p.branch, files: p.files };
      const pins = JSON.stringify([repo, p.number, p.head, target, p.branch, p.source]);
      if (claim && selected?.pins !== pins) return stale();
      if (!preflight) return c.json(preview);
      // Only the owner's explicit recheck probes the local tools. It never
      // starts verification, fetches an image or reads a remote Docker context.
      const { ready, missing_tools, docker_daemon } = await localPreflight(!!Bun.which("git"));
      const tools = { ready, missing_tools, docker_daemon };
      if (claim && selected) {
        if (handoffs.get(key) !== selected || selected.expires <= now()) return stale();
        if (!ready && !selected.retried) {
          selected.retried = true;
          selected.busy = false;
          return c.json({ ...preview, preflight: tools, retry: true });
        }
        if (ready) return c.json({ ...preview, preflight: tools, claimed: true, source: p.source });
      }
      if (!ready) return c.json({ ...preview, preflight: tools });
      const id = randomBytes(16).toString("hex");
      while (handoffs.size >= MEMO_MAX) handoffs.delete(handoffs.keys().next().value!);
      handoffs.set(key, { id, expires: now() + 10 * 60_000, pins });
      return c.json({ ...preview, preflight: tools, handoff: id });
    } catch { return unavailable(); }
    finally {
      if (claim && selected?.busy && handoffs.get(key) === selected) handoffs.delete(key);
    }
  });
  if (proofs) act.get("/v1/verify-pr/proof", async (c) => {
    const no = refuse(c); if (no) return no;
    c.header("Cache-Control", "no-store");
    const missing = () => c.json({ error: "No matching signed statement" }, 404);
    const actor = currentActor(), repo = repoArg(c), { pr, head, base, check } = c.req.query();
    if (!actor || !proofs.orgId || !repo || repo !== proofs.repo || !proofs.branch || !isBranchName(proofs.branch)) return missing();
    if (actor.kind !== "owner" && (actor.orgId !== proofs.orgId || (actor.repos && !actor.repos.includes(repo.toLowerCase())))) return missing();
    if (proofs.local && (actor.kind !== "owner" || ownerOrg(db) !== proofs.orgId || tenantOf(db, repo) !== proofs.orgId)) return missing();
    const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
    if (!pr || !/^[1-9]\d*$/.test(pr) || !Number.isSafeInteger(Number(pr)) || !head || !sha.test(head) || !base || !sha.test(base) || !check) return missing();
    try {
      const ref = await proofs.current(Number(pr));
      if (!ref || ref.orgId !== proofs.orgId || ref.check !== check || ref.head !== head || ref.base !== base) return missing();
      const { bundle, resultSha256 } = ref;
      // The configured source supplies the exact current CLI result. Only its
      // validated routing fields and local owner example states leave the Hub. A positive result also needs
      // the same signed statement as the proof viewer.
      let decision: ReturnType<typeof prDecision> | undefined;
      let examples: ReturnType<typeof reviewExamples>;
      if (c.req.query("decision") === "1") {
        const text = ref.result;
        if (!text || Buffer.byteLength(text) > (4 << 20) || createHash("sha256").update(text).digest("hex") !== resultSha256) return missing();
        const raw = JSON.parse(text), result = readResultFile(text);
        if (raw.decision?.version !== 1 || !result || result.verdict !== raw.verdict ||
            result.pr.repo !== repo || result.pr.number !== Number(pr) || (result.pr.host ?? "github.com") !== "github.com" ||
            (raw.requested !== undefined && (raw.requested?.head !== head || raw.requested?.base !== base))) return missing();
        decision = prDecision(result);
        if (result.head === null && result.base === null) {
          // A rejected pin has no observed commits. Keep the request separate.
          const summary = pinnedSummary(text, exitCodeFor(result), { pr: repo + "#" + pr, head, base, host: "github.com" });
          if (summary?.code !== "verification_stale" || decision.outcome !== "stale") return missing();
          return c.json({ decision, requested: { head, base } });
        }
        if (result.head !== head || result.base !== base || (result.merge && result.merge.target !== base)) return missing();
        if (proofs.local && actor.kind === "owner" && decision.outcome !== "stale" && result.source === "issue")
          examples = reviewExamples(raw.issue_examples);
        if (decision.outcome !== "verified") return c.json({ decision, examples });
        if (decision.target !== base) return missing();
      }
      if (Buffer.byteLength(bundle) > (4 << 20) || createHash("sha256").update(bundle).digest("hex") !== ref.sha256) return missing();
      const verified = await verifyPrStatement(bundle, { repo, branch: proofs.branch, commit: head }, proofs.root);
      if (verified.verdict !== "VERIFIED") return missing();
      const statement = JSON.parse(Buffer.from(JSON.parse(bundle).dsseEnvelope.payload, "base64").toString("utf8"));
      const p = statement.predicate;
      if (p.pull_request.number !== Number(pr) || p.base !== base || !/^[a-f0-9]{64}$/.test(resultSha256) || p.result_sha256 !== resultSha256) return missing();
      return c.json(decision ? { decision, examples } : { statement });
    } catch { return missing(); }
  });
  act.get("/v1/verify-pr/checks", async (c) => {
    const no = refuse(c); if (no) return no;
    const repo = repoArg(c);
    if (!repo) return c.json(BAD, 400);
    const res = await read(`checks:${repo.toLowerCase()}`, c, async () => {
      const [owner, name] = repo.split("/") as [string, string];
      // -f for owner and name: -F would turn a repository named 2048 into a number
      const r = await gh(["api", "graphql", "--hostname", "github.com", "-f", `query=${checksQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `n=${CHECKS_PRS}`]);
      if (r.code !== 0) return { status: 502 as const, body: { error: ghTrouble(r.stderr, r.code, "the pull requests") } };
      const got = parseChecks(r.stdout, proofs?.repo === repo);
      if (!got) return { status: 502 as const, body: { error: "GitHub did not find this repository, or this sign-in cannot see it. Check gh auth status, then refresh." } };
      const receipts = receiptsFor(db, got.prs);
      return { status: 200 as const, body: { repo, read_at: new Date(now()).toISOString(), truncated: got.truncated, prs: got.prs.map((p) => ({ ...p, receipt: receipts.get(p.url.toLowerCase()) ?? null })) } };
    });
    return c.json(res.body, res.status);
  });
  // { repo, default_branch, installed: { version, no_action, runs_on, require_verified, attest } | null, file, file_no_action, link, fit: string[] | null }. installed is read from the default branch;
  // a 404 there is "not set up". fit is what `loki verify-pr init` prints, from the checkout this machine has for the repository (null without one).
  act.get("/v1/verify-pr/setup", async (c) => {
    const no = refuse(c); if (no) return no;
    const repo = repoArg(c);
    if (!repo) return c.json(BAD, 400);
    const res = await read(`setup:${repo.toLowerCase()}`, c, async () => {
      const b = await gh(["api", "--hostname", "github.com", `repos/${repo}`, "--jq", ".default_branch"]);
      const branch = b.stdout.trim();
      if (b.code !== 0) return { status: 502 as const, body: { error: ghTrouble(b.stderr, b.code, "this repository") } };
      if (!branch) return { status: 502 as const, body: { error: "GitHub gave no default branch for this repository. It may be empty." } };
      if (!isBranchName(branch)) return { status: 502 as const, body: { error: "This repository's default branch has a name Loki cannot put in a link. Run loki verify-pr init in a checkout instead." } };
      const f = await gh(["api", "--hostname", "github.com", `repos/${repo}/contents/${CALLER_PATH}?ref=${encodeURIComponent(branch)}`, "--jq", ".content"]);
      let previewPolicy = false;
      let installed: { version: string | null; no_action: boolean; runs_on: string | null; require_verified: boolean; attest: boolean } | null = null;
      if (f.code === 0 && f.stdout.trim()) {
        const old = Buffer.from(f.stdout.replace(/\s/g, ""), "base64").toString("utf8"), kept = keptSettings(old);
        previewPolicy = kept.previewPolicy === true;
        installed = { version: pinnedVersion(old), no_action: !/loki-verify-pr\.yml@/.test(old), runs_on: kept.runsOn ?? null, require_verified: kept.requireVerified, attest: kept.attest };
      }
      else if (f.code !== 0 && !/HTTP 404|Not Found/i.test(f.stderr)) return { status: 502 as const, body: { error: ghTrouble(f.stderr, f.code, "the workflow file") } };
      const version = hubVersion(), requireVerified = installed?.require_verified ?? false, file = initWorkflow(version, { requireVerified, previewPolicy, attest: installed?.attest === true }), noAction = initWorkflow(version, { runsOn: installed?.runs_on ?? "ubuntu-latest", requireVerified });
      let fit: string[] | null = null;
      const dir = await checkoutOf(db, repo);
      if (dir) {
        const kept = fitMemo.get(dir);
        if (kept && now() - kept.at < CHECKS_TTL_MS) fit = kept.lines;
        else {
          try {
            const listed = (await execFileP("git", ["ls-files", "-z"], { cwd: dir, timeout: 10_000, maxBuffer: 64 * 1024 * 1024 })).split("\0").filter((x) => x !== "");
            fit = fitLines(dir, listed.slice(0, FIT_FILES_MAX), listed.length > FIT_FILES_MAX);
          } catch { fit = null; }
          fitMemo.set(dir, { at: now(), lines: fit });
          while (fitMemo.size > MEMO_MAX) fitMemo.delete(fitMemo.keys().next().value as string);
        }
      }
      return { status: 200 as const, body: { repo, default_branch: branch, installed, version, file, file_no_action: noAction, link: newFileLink("github.com", repo, branch, file), fit } };
    });
    return c.json(res.body, res.status);
  });
}

export function mountRepos(act: Hono, db: Db, peerIsLoopback: (c: Context) => boolean, repoDir?: string, gh: GhRunner = defaultGh, inflight: ReadonlySet<string> = new Set(), prs: PrReader = prReader(db, gh), proofs?: PrProofSource): void {
  mountPrState(act, peerIsLoopback, prs);
  mountVerifyPr(act, db, peerIsLoopback, gh, Date.now, proofs);
  // GET /v1/repos/issues?repo=<owner/name | record key | folder name>: { repo, key, issues: IssueRow[], prs_checked, truncated, can_start,
  // cannot_start_why, checkouts }. Open issues, newest gh order, at most ISSUES_LIMIT (truncated: GitHub has more). A repository with no local folder
  // is listed when a record or a shipped run names it, but can_start is false until this machine has its record. prs_checked false: gh could not
  // list the open pull requests, so covered_by_pr is false for every row and the start route refuses until it can. covered_by_pr: a start would
  // skip the issue (its Loki pull request is ready, or a draft with nothing open); open_pr: that pull request and what a start does with it
  // (openLokiPrs: "continue" means a start continues the draft, so the issue stays startable). starting: this Hub is starting
  // a run of the issue now (no lease written yet). checkouts: the folders the start route takes for where "checkout" (name only, never a path).
  act.get("/v1/repos/issues", async (c) => {
    if (!peerIsLoopback(c)) return c.json({ error: "loopback only" }, 403);
    const known = resolveRepo(db, c.req.query("repo") ?? "");
    if (!known) return c.json({ error: "repo is not a repository this machine knows (give owner/name of a repository Loki has run on)" }, 400);
    if (!known.ownerName) return c.json({ error: "issue listing needs a GitHub repository; this one has no GitHub remote" }, 400);
    const r = await gh(["issue", "list", "--repo", known.ownerName, "--state", "open", "--json", "number,title,url,labels,updatedAt", "--limit", String(ISSUES_LIMIT + 1)]);
    if (r.code !== 0) return c.json({ error: ghTrouble(r.stderr, r.code) }, 502);
    let raw: unknown;
    try { raw = JSON.parse(r.stdout); if (!Array.isArray(raw)) throw new Error("not an array"); } catch (e) { return c.json({ error: `gh returned unreadable output: ${(e as Error).message}` }, 502); }
    const covered = await openLokiPrs(gh, known.ownerName);
    const listed = (raw as unknown[]).filter((i): i is { number: number } => !!i && Number.isSafeInteger((i as { number?: unknown }).number) && (i as { number: number }).number > 0);
    const issues: IssueRow[] = (raw as unknown[]).filter((i): i is { number: number; title: string; url: string; labels?: unknown; updatedAt?: unknown } => !!i && Number.isSafeInteger((i as { number?: unknown }).number) && (i as { number: number }).number > 0 && typeof (i as { title?: unknown }).title === "string" && typeof (i as { url?: unknown }).url === "string")
      .slice(0, ISSUES_LIMIT).map((i) => {
        const lease = liveLease(known.dir, i.number);
        return {
          number: i.number, title: i.title, url: i.url,
          labels: Array.isArray(i.labels) ? i.labels.map((l) => (l && typeof (l as { name?: unknown }).name === "string" ? (l as { name: string }).name : null)).filter((x): x is string => x !== null) : [],
          updated_at: typeof i.updatedAt === "string" ? i.updatedAt : null, covered_by_pr: !!covered?.has(i.number) && covered.get(i.number)!.cover !== "continue", open_pr: covered?.get(i.number) ?? null, live: lease !== null, leased_by: lease,
          starting: inflight.has(issueKey(known.key, i.number)),
          last_run: known.dir ? readIssue(known.dir, i.number)?.last_run ?? null : null,
        };
      });
    const why = known.dir ? null : `Loki has not run on ${known.ownerName} on this machine yet, so it has no copy to start from. Run loki start once in a clone of it, then come back.`;
    return c.json({ repo: known.ownerName, key: known.key, issues, prs_checked: covered !== null, truncated: listed.length > ISSUES_LIMIT, can_start: why === null, cannot_start_why: why, checkouts: userCheckouts(known.dir) });
  });
  // default_repo is the folder name of the directory the service was launched from (what a run with no repo chip uses); the path itself is never sent.
  const defaultRepo = repoDir ? basename(resolve(repoDir)) || null : null;
  act.get("/v1/repos", (c) => { if (!peerIsLoopback(c)) return c.json({ error: "loopback only" }, 403); const added = addedRepos(db); return c.json({ repos: repoNames(db), default_repo: defaultRepo, ...(added.length ? { added } : {}) }); });
}

// ---- D3 accuracy ledger: what later happened to each pull request a Change opened (pr_outcomes, migration 0013) ----
// One bounded pass, run from the server's existing 60 s reconcile timer (app.ts), only when LOKI_CP_ACCURACY=1 on a loopback-bound server. Never
// on a request path: GET /v1/stats/outcomes and /v1/stats/accuracy read the table and never call gh. Per pass at most ACC.REPOS_PER_PASS repos; per
// repo one `repo view` (cached a day), one `pr list` (newest ACC.LIST_LIMIT) and two revert searches, each at most once per ACC.REPO_INTERVAL_MS,
// plus at most ACC.VIEWS_PER_PASS `pr view` calls in the whole pass for pull requests older than the list window. A repo with such a backlog stays
// due every pass (views only) until it is drained. A failed call writes nothing (the previous value stays), a failed list spends no views, and
// the pass prints one stderr line. The refresh state (clocks, backlog, backoff) lives in the server process: two server processes on one store
// each run their own pass, so the GitHub calls double; the values stay consistent, because every revert write is guarded in SQL. Text from GitHub is only matched by fixed regexes: no title, body,
// branch or author is stored, printed or passed to a shell (gh runs with a fixed argv and no shell).
// Revert rules: (1) trailer: a commit on the default branch whose message carries
// git's own trailer line "This reverts commit <sha>." for the pull request's merge commit (stricter than detect_revert's --fixed-strings grep,
// which also matched the phrase inside a changelog or a quoted line);
// (2) revert_pr: a MERGED pull request of the same repo whose body says "Reverts owner/name#N" (GitHub's Revert button text; detect_revert has no
// such rule). Where it differs from detect_revert: GitHub search covers the default branch only (detect_revert used `git log --all`), and it
// reads GitHub, not a local clone. "none" is written only for a pull request merged into the default branch whose merge time the scan covered.
export const ACC = { PASS_DEADLINE_MS: 120_000, REPO_INTERVAL_MS: 30 * 60_000, RETRY_MS: 5 * 60_000, REPOS_PER_PASS: 3, VIEWS_PER_PASS: 20, LIST_LIMIT: 500, SEARCH_LIMIT: 100, DEFAULT_TTL_MS: 24 * 3_600_000 } as const;
const SHA40 = /^[0-9a-f]{40}$/;
const ISO = (x: unknown): string | null => (typeof x === "string" && x.length <= 40 && !Number.isNaN(Date.parse(x)) ? new Date(x).toISOString() : null);
const BRANCH = /^[A-Za-z0-9._/-]{1,255}$/;
// git's own line only: "This reverts commit <40-hex>." on a line of its own, or git's form for a merge commit ("This reverts commit <sha>, reversing"
// then "changes made to <sha>." on the next line). A changelog, a quoted line or a sentence that names the sha is not a revert.
const TRAILER = /^This reverts commit ([0-9a-f]{40})(?:\.|, reversing)?[ \t]*\r?$/gm;
/** The jq filter gh applies to the revert pull request list: number, state, creation and merge times, and the body lines that start with
 *  "Reverts " (at most 20, each cut to 200 characters), so no other body text leaves gh. GitHub's Revert button writes "Reverts owner/name#N" as
 *  the first line; revertRefOf then matches each returned line in full. The search sorts by creation (newest first): a revert pull request is
 *  opened after the merge it reverts, so a full page covers every merge at or after the oldest creation time it holds. */
export const REVERT_PR_JQ = '[.[] | {number, state, createdAt, mergedAt, lines: ([(.body // "") | split("\\n")[] | select(startswith("Reverts ")) | .[0:200]] | .[0:20])}]';
/** The pull request a revert line names, when the whole line is "Reverts owner/name#N" (trailing whitespace allowed); else null. */
export const revertRefOf = (line: string): [string, number] | null => {
  const m = /^Reverts ([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#([0-9]{1,7})\s*$/.exec(line);
  return m ? [m[1]!, Number(m[2])] : null;
};
export const REVERT_PR_SEARCH = "Reverts in:body sort:created-desc";

/** Per server process: when each repo's list and revert scan last ran, the repos with pull requests still waiting for a `pr view`, the cached
 *  default branches. Lost on restart, which only makes the next pass scan again. */
export interface AccuracyState { lastList: Map<string, number>; lastRevert: Map<string, number>; backlog: Set<string>; viewFailed: Map<string, number>; defaults: Map<string, { branch: string | null; at: number }>; inflight: boolean;
  /** GitHub rate limit: no call for any repository before rateUntil; rateMs doubles from 60 s to a one-hour cap and a clean pass resets it */
  rateUntil: number; rateMs: number }
export const accuracyState = (): AccuracyState => ({ lastList: new Map(), lastRevert: new Map(), backlog: new Set(), viewFailed: new Map(), defaults: new Map(), inflight: false, rateUntil: 0, rateMs: 0 });
export interface AccuracyPass { repos: number; calls: number; failed: number; reason: string | null; rateLimited: boolean; backoffMs: number }
/** A refusal that means "slow down": gh's message for a 403 or 429, a primary or secondary rate limit, or abuse detection. Read, never printed. */
const RATE_LIMITED = /rate limit|HTTP 403|HTTP 429|abuse detection/i;
export const ACC_RATE = { FIRST_MS: 60_000, MAX_MS: 3_600_000 } as const;
type OutRow = typeof prOutcomes.$inferSelect;
type GhPr = { number?: unknown; state?: unknown; mergedAt?: unknown; mergeCommit?: unknown; headRefOid?: unknown; baseRefName?: unknown };

/** One bounded refresh pass over the pull requests of the Changes (changes.pr_url). Returns what it did; never throws for a gh failure. */
export async function refreshAccuracy(db: Db, gh: GhRunner, st: AccuracyState, now: () => number = Date.now, o: { deadlineMs?: number } = {}): Promise<AccuracyPass> {
  // a deadline for the whole pass, on the real clock: a gh call that never returns ends the pass there instead of holding it (and every later
  // pass, through inflight) forever. Calls after the deadline are not made; the pass reports it.
  const deadline = Date.now() + (o.deadlineMs ?? ACC.PASS_DEADLINE_MS);
  const pass: AccuracyPass = { repos: 0, calls: 0, failed: 0, reason: null, rateLimited: false, backoffMs: 0 };
  if (st.inflight || now() < st.rateUntil) return pass;
  st.inflight = true;
  try {
    const byRepo = new Map<string, Map<number, string>>();
    // every pull request a Change's runs ever opened (runs.pr_url of rows with a change id), and the changes row's own for a Change whose runs are gone
    const urls = [...db.selectDistinct({ u: runs.prUrl }).from(runs).where(and(isNotNull(runs.prUrl), isNotNull(runs.changeId))).all(), ...db.selectDistinct({ u: changes.prUrl }).from(changes).where(isNotNull(changes.prUrl)).all()];
    for (const { u } of urls) {
      const k = prKeyOf(u);
      if (!k) continue;
      (byRepo.get(k.repo) ?? byRepo.set(k.repo, new Map()).get(k.repo)!).set(k.number, k.url);
    }
    const t0 = now(), since = (m: Map<string, number>, r: string): number => t0 - (m.get(r) ?? -Infinity);
    const last = (r: string): number => Math.min(st.lastList.get(r) ?? -Infinity, st.lastRevert.get(r) ?? -Infinity);
    const due = [...byRepo.keys()].filter((r) => st.backlog.has(r) || since(st.lastList, r) >= ACC.REPO_INTERVAL_MS || since(st.lastRevert, r) >= ACC.REPO_INTERVAL_MS)
      .sort((a, b) => last(a) - last(b) || a.localeCompare(b)).slice(0, ACC.REPOS_PER_PASS);
    let views = 0;
    const call = async (argv: string[]): Promise<{ ok: boolean; stdout: string }> => {
      if (pass.rateLimited) return { ok: false, stdout: "" };
      const left = deadline - Date.now();
      if (left <= 0) { pass.failed++; pass.reason ??= "pass deadline reached"; return { ok: false, stdout: "" }; }
      pass.calls++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const r = await Promise.race([gh(argv), new Promise<{ code: number; stdout: string; stderr: string } & { deadline: true }>((res) => { timer = setTimeout(() => res({ code: 124, stdout: "", stderr: "", deadline: true }), left); })]).finally(() => clearTimeout(timer));
      if ("deadline" in r) { pass.failed++; pass.reason ??= "pass deadline reached"; return { ok: false, stdout: "" }; }
      // the exit code and our own fixed argv words only: gh's stderr can carry GitHub text and never reaches the log
      if (r.code !== 0) { pass.failed++; pass.reason ??= `gh ${argv[0]} ${argv[1]} exited ${r.code}`; if (RATE_LIMITED.test(r.stderr)) pass.rateLimited = true; }
      return { ok: r.code === 0, stdout: r.stdout };
    };
    const json = (s: string): unknown => { try { return JSON.parse(s) as unknown; } catch { pass.failed++; pass.reason ??= "gh returned unreadable JSON"; return undefined; } };
    for (const repo of due) {
      if (pass.rateLimited) break;
      pass.repos++;
      const clocks = { list: st.lastList.get(repo), revert: st.lastRevert.get(repo) };
      const failedBefore = pass.failed, nums = byRepo.get(repo)!, t = now(), stamp = new Date(t).toISOString();
      const rows = new Map(db.select().from(prOutcomes).where(eq(prOutcomes.repo, repo)).all().map((r) => [r.prUrl, r]));
      // the default branch, cached for a day; unknown leaves base_default null, so no "none" can be written for this repo
      let dflt = st.defaults.get(repo);
      if (!dflt || t - dflt.at > ACC.DEFAULT_TTL_MS) {
        const v = await call(["repo", "view", repo, "--json", "defaultBranchRef"]);
        const name = v.ok ? (json(v.stdout) as { defaultBranchRef?: { name?: unknown } } | undefined)?.defaultBranchRef?.name : undefined;
        if (typeof name === "string" && BRANCH.test(name)) { dflt = { branch: name, at: t }; st.defaults.set(repo, dflt); } else dflt = undefined;
      }
      const saveState = (url: string, p: GhPr): boolean => {
        const kind = prKind(p.state, p.mergedAt);
        if (!kind) return false;
        const merge = (p.mergeCommit as { oid?: unknown } | null | undefined)?.oid, head = p.headRefOid, base = p.baseRefName;
        const row = {
          prUrl: url, repo, state: kind, mergedAt: kind === "merged" ? ISO(p.mergedAt) : null,
          mergeSha: typeof merge === "string" && SHA40.test(merge) ? merge : null, headSha: typeof head === "string" && SHA40.test(head) ? head : null,
          baseDefault: kind === "merged" && dflt?.branch && typeof base === "string" ? Number(base === dflt.branch) : null, checkedAt: stamp,
        };
        db.insert(prOutcomes).values(row).onConflictDoUpdate({ target: prOutcomes.prUrl, set: row }).run();
        rows.set(url, { ...(rows.get(url) ?? { revert: null, revertRule: null, revertRef: null, revertAt: null, observedAt: null, revertCheckedAt: null, revertMisses: 0, withdrawnAt: null, withdrawnRule: null, withdrawnRef: null, override: null, overrideBy: null, overrideAt: null, overrideReason: null }), ...row });
        return true;
      };
      const needsState = (url: string): boolean => {
        const r = rows.get(url);
        if (!r || !r.state) return true;
        if (r.state === "merged") return !r.mergeSha || (r.baseDefault === null && !!dflt?.branch);
        return prStale(r.state, r.checkedAt, t);
      };
      const want = [...nums].filter(([, u]) => needsState(u)), wanted = new Set(want.map(([n]) => n));
      st.backlog.delete(repo);
      if (want.length > 0) {
        const seen = new Set<number>();
        let listOk = true;
        if (t - (st.lastList.get(repo) ?? -Infinity) >= ACC.REPO_INTERVAL_MS) {
          const l = await call(["pr", "list", "--repo", repo, "--state", "all", "--limit", String(ACC.LIST_LIMIT), "--json", "number,state,mergedAt,mergeCommit,headRefOid,baseRefName"]);
          const list = l.ok ? json(l.stdout) : undefined;
          listOk = Array.isArray(list);
          if (Array.isArray(list)) for (const p of list as GhPr[]) {
            const n = typeof p.number === "number" ? p.number : -1, url = nums.get(n);
            if (url && wanted.has(n) && saveState(url, p)) seen.add(n);
          }
          st.lastList.set(repo, listOk ? t : t - ACC.REPO_INTERVAL_MS + ACC.RETRY_MS);
        }
        for (const [n, url] of want) {
          // a pull request whose view failed waits a full interval before it is viewed again, so it never spends the budget every pass
          if (seen.has(n) || t - (st.viewFailed.get(url) ?? -Infinity) < ACC.REPO_INTERVAL_MS) continue;
          if (!listOk || views >= ACC.VIEWS_PER_PASS) { if (listOk) st.backlog.add(repo); continue; }
          views++;
          const v = await call(["pr", "view", String(n), "--repo", repo, "--json", "state,mergedAt,mergeCommit,headRefOid,baseRefName"]);
          const p = v.ok ? json(v.stdout) : undefined;
          if (p && typeof p === "object" && saveState(url, p as GhPr)) st.viewFailed.delete(url);
          else st.viewFailed.set(url, t);
        }
      } else st.lastList.set(repo, t);
      // revert scan: only when this repo has a merged pull request whose merge commit is known
      const mine = new Set(nums.values()), merged = [...rows.values()].filter((r) => r.state === "merged" && !!r.mergeSha && mine.has(r.prUrl));
      if (merged.length > 0 && t - (st.lastRevert.get(repo) ?? -Infinity) >= ACC.REPO_INTERVAL_MS) {
        const failedScan = pass.failed;
        const c = await call(["search", "commits", "This reverts commit", "--repo", repo, "--sort", "committer-date", "--order", "desc", "--limit", String(ACC.SEARCH_LIMIT), "--json", "sha,commit,repository"]);
        const p = await call(["pr", "list", "--repo", repo, "--state", "merged", "--search", REVERT_PR_SEARCH, "--limit", String(ACC.SEARCH_LIMIT), "--json", "number,state,createdAt,mergedAt,body", "--jq", REVERT_PR_JQ]);
        const commits = c.ok ? json(c.stdout) : undefined, prs = p.ok ? json(p.stdout) : undefined;
        if (Array.isArray(commits) && Array.isArray(prs)) {
          const trailers = new Map<string, Array<{ ref: string; at: string | null }>>();
          let oldestC: string | null = null, oldestP: string | null = null;
          // the query is scoped with --repo, but each result is checked again: a commit of another repository (search commits gives
          // repository.fullName) and a revert pull request that is not MERGED (pr list gives state) are dropped. pr list has no base
          // repository field; it lists only the --repo repository's pull requests.
          for (const x of commits as Array<{ sha?: unknown; repository?: { fullName?: unknown }; commit?: { message?: unknown; committer?: { date?: unknown } } }>) {
            const at = ISO(x?.commit?.committer?.date);
            if (at && (!oldestC || at < oldestC)) oldestC = at;
            if (typeof x?.repository?.fullName !== "string" || x.repository.fullName.toLowerCase() !== repo) continue;
            if (typeof x?.sha !== "string" || !SHA40.test(x.sha) || typeof x.commit?.message !== "string") continue;
            for (const m of x.commit.message.slice(0, 20_000).matchAll(TRAILER)) trailers.set(m[1]!, [...(trailers.get(m[1]!) ?? []), { ref: x.sha, at }]);
          }
          const revertPrs = new Map<number, Array<{ ref: string; at: string | null; number: number }>>();
          for (const x of prs as Array<{ number?: unknown; state?: unknown; createdAt?: unknown; mergedAt?: unknown; lines?: unknown }>) {
            const at = ISO(x?.mergedAt), created = ISO(x?.createdAt);
            if (!created) oldestP = "9999";
            else if (!oldestP || created < oldestP) oldestP = created;
            if (!Number.isInteger(x?.number) || x.state !== "MERGED" || !Array.isArray(x.lines)) continue;
            for (const line of x.lines as unknown[]) {
              const ref = typeof line === "string" ? revertRefOf(line.slice(0, 200)) : null;
              if (!ref || ref[0].toLowerCase() !== repo) continue;
              const target = ref[1];
              revertPrs.set(target, [...(revertPrs.get(target) ?? []), { ref: String(x.number), at, number: x.number as number }]);
            }
          }
          // a full page means the search may have stopped before older reverts: only merges at or after the oldest hit it returned (commit time,
          // pull request creation time) are covered; a hit with no readable time covers nothing
          const cutC = commits.length >= ACC.SEARCH_LIMIT ? oldestC ?? "9999" : null, cutP = prs.length >= ACC.SEARCH_LIMIT ? oldestP ?? "9999" : null;
          const cut = [cutC, cutP].filter((x): x is string => x !== null).sort().pop() ?? null;
          const numOf = new Map([...nums].map(([n, u]) => [u, n]));
          for (const r of merged) {
            // a revert counts only when it came after the merge: the reverting commit's committer date, or the reverting pull request's merge time,
            // is later than this pull request's merge; a revert pull request must be merged and must not be this pull request itself. Only the
            // merge commit is matched: the head commit is not (a re-landed branch or a second pull request with the same head names it too)
            const self = numOf.get(r.prUrl) ?? -1, after = (at: string | null): boolean => !!at && !!r.mergedAt && at > r.mergedAt;
            const tr = (trailers.get(r.mergeSha!) ?? []).filter((h) => after(h.at)).sort((a, b) => a.at!.localeCompare(b.at!))[0];
            const rp = (revertPrs.get(self) ?? []).filter((h) => h.number !== self && after(h.at)).sort((a, b) => a.at!.localeCompare(b.at!))[0];
            const hit = tr ? { rule: "trailer", ...tr } : rp ? { rule: "revert_pr", ...rp } : null;
            // re-derived on every scan: a recorded revert whose evidence is still there is confirmed; one that two consecutive complete scans
            // covering its time no longer find is withdrawn (recorded, never silent). A failed scan never reaches this loop, so it changes nothing.
            const coversRevert = r.revert === "reverted" && (cut === null || (!!r.revertAt && r.revertAt >= cut));
            if (hit && r.revert === "reverted") {
              db.update(prOutcomes).set({ revertMisses: 0, revertCheckedAt: stamp, checkedAt: stamp }).where(and(eq(prOutcomes.prUrl, r.prUrl), eq(prOutcomes.revert, "reverted"))).run();
            } else if (hit) {
              db.update(prOutcomes).set({ revert: "reverted", revertRule: hit.rule, revertRef: hit.ref, revertAt: hit.at, observedAt: stamp, revertCheckedAt: stamp, revertMisses: 0, checkedAt: stamp })
                .where(and(eq(prOutcomes.prUrl, r.prUrl), sql`coalesce(${prOutcomes.revert}, '') <> 'reverted'`)).run();
            } else if (coversRevert && r.revertMisses + 1 < 2) {
              db.update(prOutcomes).set({ revertMisses: r.revertMisses + 1, checkedAt: stamp }).where(and(eq(prOutcomes.prUrl, r.prUrl), eq(prOutcomes.revert, "reverted"), eq(prOutcomes.revertMisses, r.revertMisses))).run();
            } else if (coversRevert) {
              const none = r.baseDefault === 1 && (cut === null || (r.mergedAt !== null && r.mergedAt >= cut));
              db.update(prOutcomes).set({ revert: none ? "none" : null, withdrawnAt: stamp, withdrawnRule: r.revertRule, withdrawnRef: r.revertRef, revertRule: null, revertRef: null, revertAt: null, revertMisses: 0, observedAt: stamp, revertCheckedAt: none ? stamp : null, checkedAt: stamp })
                .where(and(eq(prOutcomes.prUrl, r.prUrl), eq(prOutcomes.revert, "reverted"), eq(prOutcomes.revertMisses, r.revertMisses))).run();
            } else if (r.baseDefault === 1 && (cut === null || (r.mergedAt !== null && r.mergedAt >= cut))) {
              db.update(prOutcomes).set({ revert: "none", revertRule: null, revertRef: null, revertAt: null, observedAt: sql`case when ${prOutcomes.revert} = 'none' then ${prOutcomes.observedAt} else ${stamp} end`, revertCheckedAt: stamp, checkedAt: stamp })
                .where(and(eq(prOutcomes.prUrl, r.prUrl), sql`coalesce(${prOutcomes.revert}, '') <> 'reverted'`)).run();
            }
          }
        }
        st.lastRevert.set(repo, pass.failed > failedScan ? t - ACC.REPO_INTERVAL_MS + ACC.RETRY_MS : t);
      } else if (merged.length === 0) st.lastRevert.set(repo, t);
      // the default-branch read and the revert scan failing are tried again after RETRY_MS, not after the full interval
      if (pass.failed > failedBefore && !dflt) st.lastList.set(repo, Math.min(st.lastList.get(repo) ?? t, t - ACC.REPO_INTERVAL_MS + ACC.RETRY_MS));
      // a repo cut short by a rate limit keeps its clocks, so it is due again as soon as the backoff ends
      if (pass.rateLimited) {
        if (clocks.list === undefined) st.lastList.delete(repo); else st.lastList.set(repo, clocks.list);
        if (clocks.revert === undefined) st.lastRevert.delete(repo); else st.lastRevert.set(repo, clocks.revert);
      }
    }
    // one backoff for every repository: 60 s, doubling to one hour; a pass that made calls and met no rate limit resets it
    if (pass.rateLimited) {
      st.rateMs = Math.min(ACC_RATE.MAX_MS, st.rateMs ? st.rateMs * 2 : ACC_RATE.FIRST_MS);
      st.rateUntil = now() + st.rateMs;
      pass.backoffMs = st.rateMs;
    } else if (pass.calls > 0) { st.rateMs = 0; st.rateUntil = 0; }
  } finally { st.inflight = false; }
  return pass;
}

/** The timer body app.ts calls: one pass, and one stderr line when GitHub failed or the pass threw. Never throws, never rejects. */
export function accuracyTick(db: Db, gh: GhRunner, st: AccuracyState, now: () => number = Date.now, o: { deadlineMs?: number } = {}): Promise<AccuracyPass | null> {
  const line = (s: string): void => { try { process.stderr.write(`loki-control: accuracy ledger refresh: ${s}\n`); } catch { /* nothing more */ } };
  return refreshAccuracy(db, gh, st, now, o).then((p) => {
    if (p.failed > 0) line(`${p.failed} of ${p.calls} GitHub call(s) failed${p.rateLimited ? `, GitHub asked to slow down: no call for any repository for ${p.backoffMs / 1000} s` : ""}, previous values kept (${p.reason ?? "no detail"})`);
    return p;
  }, (err: unknown) => { line(`skipped, previous values kept (${err instanceof Error ? err.message : String(err)})`); return null; });
}
