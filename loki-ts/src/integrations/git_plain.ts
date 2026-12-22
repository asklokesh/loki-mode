// The default code host: plain git with no forge. New file: no module owned a remote with no pull request service behind it. It owns nothing by format and is
// what code_hosts.ts answers when no other host owns the remote. It can push a branch to the pinned origin and nothing else: every forge call says, in one
// plain sentence, that this host has no such thing. In the same file a stand-in forge for the checks (a bare repository and one JSON file); it is a test
// double, not a part, and has no result file.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOST_CALLS, originRefusal, signedBy, unsupported } from "./adapter.ts";
import type { AdapterResult, HostAsk, HostCall, HostCan, Listed, OpenPrInput, SourceControlAdapter } from "./adapter.ts";

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const NO_FORGE: Record<Exclude<HostCall, "openOrUpdatePr">, string> = {
  readIssue: "Plain git has no issues, so there is nothing to read.",
  updatePr: "Plain git has no pull requests, so there is nothing to update.",
  comment: "Plain git has nowhere to post a comment.",
  setStatus: "Plain git has no commit statuses to set.",
  checks: "Plain git runs no checks of its own to read.",
  reviews: "Plain git has no reviews to read.",
  mergeState: "Plain git cannot say whether a change was merged.",
  listChanges: "Plain git has no list of open changes.",
  event: "Plain git sends no events to Loki.",
};

/** What a host with no list of an owner's repositories says to a person who asked for one. Plain git has no listRepositories, so the registry asks for this sentence. */
export const NO_LIST = "This host gives no list of repositories. Give a folder that holds the checkouts, or a file with one address per line.";

/** git push of one branch to the pinned origin. Never prompts; the output is not kept (it can name the remote with credentials). */
function pushBranch(a: { repoDir: string; branch: string; pinnedOrigin: string; env?: NodeJS.ProcessEnv }): AdapterResult {
  const refused = originRefusal(a.repoDir, a.pinnedOrigin);
  if (refused) return { ok: false, reason: refused, retryable: false };
  if (!BRANCH.test(a.branch)) return { ok: false, reason: "the branch name is not one Loki will push", retryable: false };
  const env = { ...(a.env ?? process.env), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  const r = spawnSync("git", ["-C", a.repoDir, "push", "--no-verify", a.pinnedOrigin, `refs/heads/${a.branch}:refs/heads/${a.branch}`], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return r.status === 0 ? { ok: true, value: undefined } : { ok: false, reason: "git push to the pinned origin was refused or did not answer", retryable: true };
}

/** Plain git. can() names every call it lacks; openOrUpdatePr pushes and answers local true with no url. */
export function plainGit(): SourceControlAdapter {
  const no = async (call: Exclude<HostCall, "openOrUpdatePr">): Promise<{ ok: false; reason: string; retryable: false; unsupported: true }> => unsupported(NO_FORGE[call]);
  return {
    system: "git",
    standIn: false,
    owns: () => false,
    async can(): Promise<HostCan> {
      return Object.fromEntries(HOST_CALLS.map((c) => [c, c === "openOrUpdatePr" ? "Plain git can push the branch but has no pull request to open: the work is pushed and nothing more." : NO_FORGE[c]])) as HostCan;
    },
    readIssue: () => no("readIssue"),
    async openOrUpdatePr(a: OpenPrInput) {
      const p = pushBranch(a);
      return p.ok ? { ok: true as const, value: { url: "", existing: null, local: true } } : p;
    },
    updatePr: () => no("updatePr"),
    comment: () => no("comment"),
    setStatus: () => no("setStatus"),
    checks: () => no("checks"),
    reviews: () => no("reviews"),
    mergeState: () => no("mergeState"),
    listChanges: () => no("listChanges"),
    event: () => no("event"),
  };
}

// ---- the stand-in forge (checks only) ----
interface Change { id: string; branch: string; title: string; draft: boolean; state: "open" | "merged" | "closed"; head: string | null }
interface ForgeFile {
  next: number; changes: Change[]; comments: { change: string; marker: string; body: string }[];
  statuses: { sha: string; state: string; description: string }[]; reviews: { change: string; by: string; state: "approved" | "changes" | "comment"; body: string }[];
  issues: { number: number; title: string; body: string; state: string }[]; checks: Record<string, "green" | "pending" | "red" | "none">;
}
export interface StandInForge { adapter: SourceControlAdapter; bare: string; file: string; read(): ForgeFile; write(f: ForgeFile): void }

/** A bare repository plus one JSON file in `dir`: changes, comments, statuses and reviews. Its remote is the bare repository's path. */
export function standInForge(dir: string): StandInForge {
  mkdirSync(dir, { recursive: true });
  const bare = join(dir, "remote.git"), file = join(dir, "forge.json");
  if (!existsSync(bare)) spawnSync("git", ["init", "--bare", "--quiet", bare], { stdio: "ignore" });
  const blank: ForgeFile = { next: 1, changes: [], comments: [], statuses: [], reviews: [], issues: [], checks: {} };
  const read = (): ForgeFile => { try { return { ...blank, ...(JSON.parse(readFileSync(file, "utf8")) as ForgeFile) }; } catch { return { ...blank }; } };
  const write = (f: ForgeFile): void => { const tmp = `${file}.tmp`; writeFileSync(tmp, JSON.stringify(f, null, 2)); renameSync(tmp, file); };
  const tip = (branch: string): string | null => { const r = spawnSync("git", ["--git-dir", bare, "rev-parse", "-q", "--verify", `refs/heads/${branch}`], { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : null; };
  const find = (f: ForgeFile, id: string): Change | undefined => f.changes.find((c) => c.id === id);
  const bad = (a: HostAsk): string | null => originRefusal(a.repoDir, a.pinnedOrigin) ?? (a.pinnedOrigin === bare ? null : "this stand-in forge only answers for its own bare repository");
  const gone = (): AdapterResult<never> => ({ ok: false, reason: "no such change on this host", retryable: false });
  const adapter: SourceControlAdapter = {
    system: "stand-in",
    standIn: true,
    owns: (remote) => remote === bare,
    async can(): Promise<HostCan> { return Object.fromEntries(HOST_CALLS.map((c) => [c, true])) as HostCan; },
    async readIssue(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      const i = read().issues.find((n) => n.number === a.number);
      return i ? { ok: true, value: { title: i.title, body: i.body, state: i.state, url: null } } : { ok: false, reason: "no such issue on this host", retryable: false };
    },
    async openOrUpdatePr(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      const p = pushBranch(a); if (!p.ok) return p;
      const f = read(), have = f.changes.find((c) => c.branch === a.branch && c.state === "open");
      if (have) { have.head = tip(a.branch); write(f); return { ok: true, value: { url: `stand-in://${have.id}`, existing: true, local: false } }; }
      const c: Change = { id: String(f.next++), branch: a.branch, title: a.title, draft: a.draft, state: "open", head: tip(a.branch) };
      f.changes.push(c); write(f);
      return { ok: true, value: { url: `stand-in://${c.id}`, existing: false, local: false } };
    },
    async updatePr(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      const f = read(), c = find(f, a.url.replace(/^stand-in:\/\//, ""));
      if (!c) return gone();
      if (a.title) c.title = a.title;
      if (!a.keepDraft) c.draft = false;
      write(f); return { ok: true, value: undefined };
    },
    async comment(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      const f = read();
      if (!find(f, a.change)) return gone();
      if (f.comments.some((c) => c.change === a.change && c.marker === a.marker)) return { ok: true, value: { posted: false } };
      f.comments.push({ change: a.change, marker: a.marker, body: a.body }); write(f);
      return { ok: true, value: { posted: true } };
    },
    async setStatus(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      if (!/^[0-9a-f]{40}$/.test(a.sha)) return { ok: false, reason: "the head is not a full commit id", retryable: false };
      const f = read(); f.statuses = f.statuses.filter((s) => s.sha !== a.sha);
      f.statuses.push({ sha: a.sha, state: a.state, description: a.description }); write(f);
      return { ok: true, value: undefined };
    },
    async checks(a) { const x = bad(a); if (x) return { ok: false, reason: x, retryable: false }; const f = read(); return find(f, a.change) ? { ok: true, value: { state: f.checks[a.change] ?? "none" } } : gone(); },
    async reviews(a) { const x = bad(a); if (x) return { ok: false, reason: x, retryable: false }; const f = read(); return find(f, a.change) ? { ok: true, value: f.reviews.filter((r) => r.change === a.change).map(({ by, state, body }) => ({ by, state, body })) } : gone(); },
    async mergeState(a) { const x = bad(a); if (x) return { ok: false, reason: x, retryable: false }; const c = find(read(), a.change); return c ? { ok: true, value: { state: c.state, head: c.head } } : gone(); },
    async listChanges(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      return { ok: true, value: read().changes.filter((c) => c.state === "open" && (!a.branchPrefix || c.branch.startsWith(a.branchPrefix))).map((c) => ({ change: c.id, url: `stand-in://${c.id}`, title: c.title, head: c.branch, draft: c.draft })) };
    },
    async event(a) {
      if (!signedBy(a.headers, a.body, a.secret)) return { ok: true, value: null };
      try {
        const j = JSON.parse(a.body) as { kind?: unknown; change?: unknown };
        return { ok: true, value: { kind: typeof j.kind === "string" ? j.kind.slice(0, 40) : "change", change: typeof j.change === "string" && /^\d{1,9}$/.test(j.change) ? j.change : null } };
      } catch { return { ok: true, value: null }; }
    },
  };
  return { adapter, bare, file, read, write };
}

// ---- the stand-in company (a host that lists an owner's repositories) ----
export interface CompanyRepo { name: string; archived?: boolean; fork?: boolean; empty?: boolean; size_kb?: number }
export interface StandInCompany {
  /** Plain git in every call but one: listRepositories reads company.json. It owns https://<host>/. */
  adapter: SourceControlAdapter;
  host: string; owner: string;
  /** The owner's address, https://<host>/<owner>: what a person gives to loki knowledge add. */
  address: string;
  dir: string; file: string;
  /** Add one repository to the company: its bare repository now, and its row in company.json. */
  add(r: string | CompanyRepo): void;
}
const STAND_IN_HOST = "standin.test";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** Bare repositories under `dir/<owner>/<name>.git` (one commit each, an empty one with none) and one JSON file with what a host would say about each: archived,
 *  fork, empty and size. A test double for the list call, with no network: the address of a repository is a file:// address of its bare repository. */
export function standInCompany(dir: string, repos: readonly (string | CompanyRepo)[], o: { owner?: string; host?: string } = {}): StandInCompany {
  const owner = o.owner ?? "acme", host = o.host ?? STAND_IN_HOST;
  if (!NAME.test(owner)) throw new Error("the stand-in owner is not a plain name");
  mkdirSync(join(dir, owner), { recursive: true });
  const file = join(dir, "company.json"), seed = join(dir, ".seed");
  const state = (): { owner: string; repos: Required<CompanyRepo>[] } => { try { return JSON.parse(readFileSync(file, "utf8")) as ReturnType<typeof state>; } catch { return { owner, repos: [] }; } };
  const save = (f: ReturnType<typeof state>): void => { const tmp = `${file}.tmp`; writeFileSync(tmp, JSON.stringify(f, null, 2)); renameSync(tmp, file); };
  const g = (args: string[], cwd?: string): void => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed while making the stand-in company`);
  };
  const makeSeed = (): void => {
    if (existsSync(join(seed, ".git"))) return;
    mkdirSync(seed, { recursive: true });
    g(["init", "--quiet", "-b", "main"], seed);
    writeFileSync(join(seed, "README.md"), "a stand-in repository\n");
    g(["add", "README.md"], seed); g(["commit", "--quiet", "-m", "one"], seed);
  };
  const add = (r: string | CompanyRepo): void => {
    const c = typeof r === "string" ? { name: r } : r;
    if (!NAME.test(c.name)) throw new Error("the stand-in repository name is not a plain name");
    const f = state();
    if (f.repos.some((x) => x.name === c.name)) return;
    const bare = join(dir, owner, `${c.name}.git`);
    rmSync(bare, { recursive: true, force: true });
    if (c.empty === true) g(["init", "--bare", "--quiet", "-b", "main", bare]);
    else { makeSeed(); g(["clone", "--bare", "--quiet", seed, bare]); }
    f.repos.push({ name: c.name, archived: c.archived === true, fork: c.fork === true, empty: c.empty === true, size_kb: c.size_kb ?? 100 });
    save(f);
  };
  if (!existsSync(file)) save({ owner, repos: [] });
  for (const r of repos) add(r);
  const base = plainGit();
  const adapter: SourceControlAdapter = {
    ...base,
    system: "stand-in-company",
    standIn: true,
    owns: (remote) => remote.startsWith(`https://${host}/`),
    async listRepositories(a): Promise<AdapterResult<Listed[]>> {
      if (a.host.toLowerCase() !== host) return { ok: false, reason: "this stand-in company does not answer for that host", retryable: false };
      const f = state();
      if (a.owner !== f.owner) return { ok: false, reason: `this host has no owner named ${a.owner} that this sign-in can see`, retryable: false };
      return { ok: true, value: f.repos.map((x) => ({ name: `${f.owner}/${x.name}`, address: `file://${dir}/${f.owner}/${x.name}.git`, folder: null, archived: x.archived, fork: x.fork, empty: x.empty, size_kb: x.size_kb })) };
    },
  };
  return { adapter, host, owner, address: `https://${host}/${owner}`, dir, file, add };
}
