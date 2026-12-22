// The default code host: plain git with no forge. New file: no module owned a remote with no pull request service behind it. It owns nothing by format and is
// what code_hosts.ts answers when no other host owns the remote. It can push a branch to the pinned origin and nothing else: every forge call says, in one
// plain sentence, that this host has no such thing. In the same file a stand-in forge for the checks (a bare repository and one JSON file); it is a test
// double, not a part, and has no result file.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOST_CALLS, originRefusal, signedBy, unsupported } from "./adapter.ts";
import type { AdapterResult, HostAsk, HostCall, HostCan, OpenPrInput, SourceControlAdapter } from "./adapter.ts";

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
