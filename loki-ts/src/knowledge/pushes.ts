// The index service (#1027): a push event says which commit a connected repository is at now, and only that repository is read again, and in it only what
// changed (code_index.ts index). New file: knowledge.ts reads a source when a person asks for it; nothing owned events, their order, or the clones the
// service keeps for itself. One row per repository (knowledge_pushes, migration 0028): the newest push replaces an older one nobody has read yet.
//
// A push nobody told Loki about is found by asking (whereNow): every LOOK_EVERY_MS the reader compares what it read with where the branch is on its host, or,
// for a checkout a person works in, with the commit that checkout was pulled to. What moved is written down as a push like any other.
//
// Between the push and the end of the read, everything known about that repository is old, so knowledge.ts serves none of it as current (unread below).
// Several processes may read at once, each its own repository: a row is taken in one transaction, and one whose reader died is taken again.
import type { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { credArgs, envCredential, tokenVars, ghHost, GITHUB } from "../util/code_host.ts";
import { parseRemote } from "../util/repo_record.ts";
import type { KnowledgeStore, SourceRow } from "./store.ts";

/** A read that has said nothing for this long lost its process. */
const TAKEN_TOO_LONG_MS = 45 * 60_000;
const RETRY_AFTER_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 20 * 60_000;
const ASK_TIMEOUT_MS = 30_000;
/** How long what was read of a repository counts as looked at. */
export const LOOK_EVERY_MS = 15 * 60_000;

export interface Push {
  /** owner/repo, as the code host names it. */
  repo: string;
  /** The branch, without refs/heads/; null when the sender did not say. */
  branch: string | null;
  default_branch: string | null;
  commit: string;
}
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Reads a push: Loki's own form {repo, commit, branch, default_branch}, or a code host's push payload as it was sent. A sentence when it is neither. */
export function readPush(body: unknown): Push | string {
  const b = obj(body);
  const host = obj(b.repository);
  const repo = text(b.repo) ?? text(host.full_name);
  const commit = text(b.commit) ?? text(b.after);
  const ref = text(b.branch) ?? text(b.ref);
  if (repo === null || !/^[\w.-]+(\/[\w.-]+){1,3}$/.test(repo)) return "repo must be the repository as its host names it (owner/repo)";
  if (commit === null || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) return "commit must be the full id of the commit that was pushed";
  if (/^0+$/.test(commit)) return "a branch was deleted, so there is nothing to read";
  if (ref !== null && ref.startsWith("refs/") && !ref.startsWith("refs/heads/")) return "only a branch is read, not a tag";
  return { repo, commit, branch: ref?.replace(/^refs\/heads\//, "") ?? null, default_branch: text(b.default_branch) ?? text(host.default_branch) };
}

export interface PushRow {
  tenant: string;
  source_id: string;
  commit_sha: string;
  received_at: string;
  state: "waiting" | "indexing" | "done" | "failed";
  started_at: string | null;
  indexed_at: string | null;
  note: string | null;
}

/** Writes down a push for a repository of this tenant. `ignored` says in plain words why there is nothing to read. */
export function recordPush(store: KnowledgeStore, p: Push): { source: SourceRow; state: PushRow["state"] } | { ignored: string } {
  const source = store.sources().find((s) => s.kind === "code" && s.name.toLowerCase() === p.repo.toLowerCase());
  if (!source) return { ignored: "no connected repository has this name" };
  const wanted = text(source.config.branch) ?? p.default_branch;
  if (p.branch !== null && wanted !== null && p.branch !== wanted) return { ignored: `only pushes to ${wanted} are read` };
  return { source, state: recordMove(store, source, p.commit) };
}
/** Writes down that a repository is at this commit now, whoever said so. A row that is being read stays taken, so that no second process moves the same
 *  clone meanwhile: the reader's settle hands the newer commit on (and a reader that died is taken over as before). */
export function recordMove(store: KnowledgeStore, source: SourceRow, commit: string): PushRow["state"] {
  const state = source.commit_sha === commit ? "done" : "waiting";
  const at = store.now().toISOString();
  store.db.query(`insert into knowledge_pushes (tenant, source_id, commit_sha, received_at, state, started_at, indexed_at, note) values (?, ?, ?, ?, ?, null, ?, null)
    on conflict (tenant, source_id) do update set commit_sha = excluded.commit_sha, received_at = excluded.received_at, state = case when knowledge_pushes.state = 'indexing' then 'indexing' else excluded.state end,
      started_at = case when knowledge_pushes.state = 'indexing' then knowledge_pushes.started_at else null end, indexed_at = excluded.indexed_at, note = null`)
    .run(store.tenant, source.id, commit, at, state, state === "done" ? at : null);
  return state;
}

/** The repositories of a tenant whose newest push has not been read, by source id. */
export function unread(store: KnowledgeStore): Map<string, PushRow> {
  const rows = store.db.query("select * from knowledge_pushes where tenant = ? and state != 'done'").all(store.tenant) as PushRow[];
  return new Map(rows.map((r) => [r.source_id, r]));
}
export const pushesOf = (store: KnowledgeStore): PushRow[] => store.db.query("select * from knowledge_pushes where tenant = ? order by received_at desc").all(store.tenant) as PushRow[];

const TAKEABLE = "(state = 'waiting' or (state = 'indexing' and started_at < ?) or (state = 'failed' and started_at < ?))";
const limits = (now: Date): [string, string] => [new Date(now.getTime() - TAKEN_TOO_LONG_MS).toISOString(), new Date(now.getTime() - RETRY_AFTER_MS).toISOString()];
export const anyWaiting = (db: Database, now = new Date()): boolean => db.query(`select 1 x from knowledge_pushes where ${TAKEABLE} limit 1`).get(...limits(now)) !== null;
/** Takes the push that waited longest, of any tenant, for this process to read. */
export function takeNext(db: Database, now = new Date()): PushRow | null {
  let got: PushRow | null = null;
  db.transaction(() => {
    got = db.query(`select * from knowledge_pushes where ${TAKEABLE} order by received_at limit 1`).get(...limits(now)) as PushRow | null;
    if (!got) return;
    got.state = "indexing";
    got.started_at = now.toISOString(); // settle knows its own take by this
    db.query("update knowledge_pushes set state = 'indexing', started_at = ? where tenant = ? and source_id = ?").run(got.started_at, got.tenant, got.source_id);
  }).immediate();
  return got;
}
/** Writes how a read ended, unless a newer push came while it ran: that one still waits. */
export function settle(db: Database, row: PushRow, how: { ok: true } | { ok: false; note: string }, now = new Date()): boolean {
  const ended = db.query("update knowledge_pushes set state = ?, indexed_at = ?, note = ? where tenant = ? and source_id = ? and commit_sha = ? and state = 'indexing' returning 1 x")
    .all(how.ok ? "done" : "failed", how.ok ? now.toISOString() : null, how.ok ? null : how.note.slice(0, 500), row.tenant, row.source_id, row.commit_sha).length > 0;
  if (!ended) db.query("update knowledge_pushes set state = 'waiting', started_at = null where tenant = ? and source_id = ? and state = 'indexing' and started_at = ?").run(row.tenant, row.source_id, row.started_at);
  return ended;
}

/** A person read the repository again themselves, and this push is in what they read. */
export function markRead(store: KnowledgeStore, row: PushRow): void {
  store.db.query("update knowledge_pushes set state = 'done', indexed_at = ?, note = null where tenant = ? and source_id = ? and commit_sha = ?").run(store.now().toISOString(), row.tenant, row.source_id, row.commit_sha);
}

// ---- the clones the service keeps for itself ----
/** An address git can clone, rather than a folder a person works in. */
export const isAddress = (place: string): boolean => /^(https:\/\/|ssh:\/\/|git@[\w.-]+:|file:\/\/)/.test(place);
export const isKept = (s: SourceRow): boolean => s.config.kept === true;

function git(args: readonly string[], url: string, env: NodeJS.ProcessEnv, timeout = GIT_TIMEOUT_MS): string {
  const cred = envCredential(env);
  const token = tokenVars(ghHost(env) ?? GITHUB, env).some((n) => (env[n] ?? "") !== "");
  const auth = [...credArgs(url, env), ...(token && url.startsWith("https://") ? ["-c", `${cred.key}=${cred.value}`] : [])];
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...auth, ...args], { encoding: "utf8", env: { ...env, GIT_TERMINAL_PROMPT: "0" }, timeout, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
}
const reason = (e: unknown): string => String((e as { stderr?: unknown }).stderr ?? (e as Error).message).trim().split("\n").at(-1)!.replace(/(:\/\/)[^/@\s]*@/g, "$1").slice(0, 300);

/** The parts of the folder a kept clone lies in (host, then the owner and name); a folder on this machine that holds owner/repo is kept under "local". The first
 *  part is the host: the name a repository gets is the rest (keptName). */
export function keptParts(address: string): string[] {
  const id = parseRemote(address);
  return id ? [id.host, ...id.segments] : ["local", ...address.replace(/\/+$/, "").replace(/\.git$/, "").split("/").slice(-2)];
}
/** The name a repository gets when it is connected from an address Loki keeps a clone of. */
export const keptName = (address: string): string => keptParts(address).slice(1).join("/");
/** Where the service keeps the clone of an address: one folder per tenant. */
export const keptFolder = (dir: string, tenant: string, address: string): string => join(dir, "checkouts", tenant || "local", ...keptParts(address));

/** Clones a repository into the service's own folder, one per tenant. Nobody works in it, so it can be moved to each new commit. */
export function keepClone(dir: string, tenant: string, url: string, env: NodeJS.ProcessEnv): { location: string; name: string; branch: string } {
  if (/^https?:\/\/[^/]*@/.test(url)) throw new Error("the address must not carry a user name or a token; sign git or gh in instead");
  const parts = keptParts(url);
  const location = keptFolder(dir, tenant, url);
  if (!existsSync(join(location, ".git"))) {
    mkdirSync(dirname(location), { recursive: true, mode: 0o700 });
    try {
      git(["clone", "-q", "--", url, location], url, env);
    } catch (e) {
      rmSync(location, { recursive: true, force: true });
      throw new Error(`could not clone the repository (git said: ${reason(e)})`);
    }
  }
  const head = git(["-C", location, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], url, env);
  return { location: realpathSync(location), name: parts.slice(1).join("/"), branch: head.replace(/^origin\//, "") };
}
/** Moves a kept clone to what its branch is on the host now. */
export function moveClone(source: SourceRow, env: NodeJS.ProcessEnv): string {
  const at = ["-C", source.location];
  try {
    const url = git([...at, "config", "--get", "remote.origin.url"], "", env);
    const branch = String(source.config.branch);
    git([...at, "fetch", "-q", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], url, env);
    git([...at, "checkout", "-q", "--force", "--detach", `refs/remotes/origin/${branch}`], url, env);
    git([...at, "clean", "-ffdq", "-e", "/.loki/"], url, env); // a run may be working from this copy: its records stay
    return git([...at, "rev-parse", "HEAD"], url, env);
  } catch (e) {
    throw new Error(`could not read ${source.name} from its host (git said: ${reason(e)})`);
  }
}
/** Nobody at that address answered at all, which says the same of every other repository there. */
export class HostSilent extends Error {}
const SILENT = /could not resolve host|failed to connect|couldn't connect|connection (refused|timed out|reset)|operation timed out|network is unreachable|no route to host|ETIMEDOUT/i;
/** The commit a repository is at now, asked without reading it: a kept clone's branch on its host, or the commit a person's checkout is at. Null for a
 *  checkout with edits in it, or on a line of work that does not hold what was read: a rule's check run there would say nothing about the repository, so it
 *  is read again when the person asks. */
export function whereNow(source: SourceRow, env: NodeJS.ProcessEnv): string | null {
  const at = ["-C", source.location];
  try {
    if (!isKept(source)) {
      const head = git([...at, "rev-parse", "HEAD"], "", env, ASK_TIMEOUT_MS);
      if (head === source.commit_sha) return head;
      const edited = git([...at, "status", "--porcelain", "--untracked-files=no"], "", { ...env, GIT_OPTIONAL_LOCKS: "0" }, ASK_TIMEOUT_MS) !== "";
      return !edited && holdsCommit(source, source.commit_sha!, env) ? head : null;
    }
    const url = git([...at, "config", "--get", "remote.origin.url"], "", env, ASK_TIMEOUT_MS);
    const ref = `refs/heads/${String(source.config.branch)}`;
    const said = git(["ls-remote", "--", url, ref], url, env, ASK_TIMEOUT_MS).split("\n").map((l) => l.split("\t")).find(([, name]) => name === ref)?.[0];
    if (said) return said;
  } catch (e) {
    const said = `could not ask whether ${source.name} has moved (git said: ${reason(e)})`;
    const all = `${String((e as { stderr?: unknown }).stderr ?? "")} ${(e as Error).message} ${(e as { code?: string }).code ?? ""}`;
    throw SILENT.test(all) ? new HostSilent(said) : new Error(said);
  }
  throw new Error(`${source.name} has no branch ${String(source.config.branch)} on its host any more`);
}
/** The place a kept clone comes from, so one host that does not answer is asked once and not once for each of its repositories. */
export function hostOf(source: SourceRow, env: NodeJS.ProcessEnv): string {
  try {
    const url = git(["-C", source.location, "config", "--get", "remote.origin.url"], "", env, ASK_TIMEOUT_MS);
    return parseRemote(url)?.host ?? url;
  } catch {
    return source.location;
  }
}
/** The repositories, of any organisation, that nobody has looked at for LOOK_EVERY_MS, the longest ago first. */
export function dueForLook(db: Database, now = new Date()): { tenant: string; id: string }[] {
  const before = new Date(now.getTime() - LOOK_EVERY_MS).toISOString();
  return db.query("select tenant, id from knowledge_sources where kind = 'code' and commit_sha is not null and (synced_at is null or synced_at < ?) order by synced_at").all(before) as { tenant: string; id: string }[];
}
/** Whether a checkout already holds this commit: a person pulled it before the event was read. */
export function holdsCommit(source: SourceRow, commit: string, env: NodeJS.ProcessEnv): boolean {
  try {
    git(["-C", source.location, "merge-base", "--is-ancestor", commit, "HEAD"], "", env);
    return true;
  } catch {
    return false;
  }
}
