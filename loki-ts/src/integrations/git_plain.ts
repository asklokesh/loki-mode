// The default code host: plain git with no forge. New file: no module owned a remote with no pull request service behind it. It owns nothing by format and is
// what code_hosts.ts answers when no other host owns the remote. It can push a branch to the pinned origin and nothing else: every forge call says, in one
// plain sentence, that this host has no such thing. In the same file the kit the REST code hosts share (restHost) and a stand-in forge for the checks (a bare
// repository and one JSON file); the forge is a test double, not a part, and has no result file.
import { spawnSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOST_CALLS, HOST_CALL_WORDS, httpFailure, originRefusal, secureUrl, signedBy, unsupported } from "./adapter.ts";
import type { AdapterResult, BranchRules, ClosedRow, FindingRow, HostAsk, HostCall, HostCan, Listed, OpenPrInput, PlacedFindings, SourceControlAdapter } from "./adapter.ts";
import { remoteAddress } from "./host_names.ts";
import type { WriterScope, WorkspaceApprovalMember } from "../plan/record.ts";
import { approvedSlugOnHost } from "../util/code_host.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import type { PullAsk, PullFacts, PullReads } from "./pull_reader.ts";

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
  branchRules: "Plain git has no branch rules to read.",
  armMerge: "Plain git has no merge to arm.",
  disarmMerge: "Plain git has no merge to disarm.",
};

/** What a host with no list of an owner's repositories says to a person who asked for one. Plain git has no listRepositories, so the registry asks for this sentence. */
export const NO_LIST = "This host gives no list of repositories. Give a folder that holds the checkouts, or a file with one address per line.";

/** Branch names no run pushes to, whatever the host says its default is. */
const MAIN_NAMES = new Set(["main", "master", "head"]);

/** git push of one branch to the pinned origin. Never prompts, never forces, never pushes main or master, never follows a redirect; the output is not kept (it
 *  can name the remote with credentials). A session can write the repository's own git settings (url.insteadOf, a proxy, a hook), so git never pushes from
 *  there: the branch is first copied, with an empty environment and no key, into a new repository that holds none of them, and the push starts from that one. `key`: a token for the pinned origin only, handed to git by a one-shot credential helper bound to that address, which reads it from the child's environment, so it
 *  is in no URL, no argument and no file. */
function pushBranch(a: { repoDir: string; branch: string; pinnedOrigin: string; env?: NodeJS.ProcessEnv }, key?: { user: string; token: string }): AdapterResult {
  const refused = originRefusal(a.repoDir, a.pinnedOrigin);
  if (refused) return { ok: false, reason: refused, retryable: false };
  if (!BRANCH.test(a.branch) || MAIN_NAMES.has(a.branch.toLowerCase())) return { ok: false, reason: "the branch name is not one Loki will push", retryable: false };
  const env: NodeJS.ProcessEnv = { ...(a.env ?? process.env), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/.test(k)) delete env[k];
  const via: string[] = [];
  if (key) {
    env["LOKI_PUSH_TOKEN"] = key.token;
    // The helper answers for the pinned address and no other, and for a web address none of the person's own git settings are read: whoever can write them (a session
    // runs as the same user) could send the branch, and the key, somewhere else. A proxy or a certificate then comes from the environment or the machine's git settings.
    const at = remoteAddress(a.pinnedOrigin);
    if (!at) return { ok: false, reason: "the pinned origin is not an address Loki can read, so no key was sent", retryable: false };
    if (at.web) env["GIT_CONFIG_GLOBAL"] = "/dev/null";
    via.push("-c", "credential.helper=", "-c", `credential.${at.scheme}://${at.host}.helper=!f() { test "$1" = get && { echo username=${key.user}; echo "password=$LOKI_PUSH_TOKEN"; }; }; f`, "-c", "http.followRedirects=false");
  }
  const clean = mkdtempSync(join(tmpdir(), "loki-push-")), ref = `refs/heads/${a.branch}:refs/heads/${a.branch}`;
  const bare: NodeJS.ProcessEnv = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: "/dev/null", TMPDIR: tmpdir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" };
  const git = (args: string[], e: NodeJS.ProcessEnv): boolean => spawnSync("git", [`--git-dir=${clean}`, "-c", "core.hooksPath=/dev/null", ...args], { cwd: a.repoDir, env: e, stdio: ["ignore", "ignore", "ignore"] }).status === 0;
  try {
    if (!git(["init", "-q", "--bare", "--template="], bare)) return { ok: false, reason: "a clean copy of the branch could not be made, so nothing was pushed", retryable: true };
    // A partial clone does not hold every object it names, so the clean copy first asks the pinned origin for what is already there.
    const partial = spawnSync("git", ["-C", a.repoDir, "config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"], { env: bare, encoding: "utf8" }).status === 0;
    if (partial) for (const [k, v] of [["core.repositoryformatversion", "1"], ["extensions.partialclone", "loki-base"], ["remote.loki-base.url", a.pinnedOrigin], ["remote.loki-base.promisor", "true"], ["remote.loki-base.partialclonefilter", "blob:none"]] as const) git(["config", k, v], bare);
    if (partial) git([...via, "fetch", "-q", "--no-tags", "--filter=blob:none", "loki-base", "+refs/heads/*:refs/remotes/loki-base/*"], env);
    // The process that reads the session's repository gets neither key nor settings; only for a partial clone does the clean side keep the key, to ask the origin for a base it lacks.
    const reader = `/usr/bin/env -i PATH='${bare["PATH"]!.replace(/'/g, "'\\''")}' GIT_NO_LAZY_FETCH=1 git upload-pack`;
    const copied = partial ? git([...via, "fetch", "-q", "--no-tags", "--update-shallow", "--upload-pack", reader, a.repoDir, `+${ref}`], env) : git(["fetch", "-q", "--no-tags", "--update-shallow", a.repoDir, `+${ref}`], bare);
    if (!copied) return { ok: false, reason: "a clean copy of the branch could not be made, so nothing was pushed", retryable: true };
    return git([...via, "push", "-q", "--no-verify", a.pinnedOrigin, ref], env) ? { ok: true, value: undefined } : { ok: false, reason: "git push to the pinned origin was refused or did not answer", retryable: true };
  } finally { rmSync(clean, { recursive: true, force: true }); }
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
    branchRules: () => no("branchRules"),
    armMerge: () => no("armMerge"),
    disarmMerge: () => no("disarmMerge"),
  };
}

// ---- the kit two REST code hosts share (gitlab.ts, forgejo.ts) ----
// New: both hosts answer the same ten calls over their own REST API at the address of the remote, so the guards live here once: the pinned origin, the key read
// from one named value and sent only to that origin over https (or to a loopback stand-in), no redirect followed, an answer cut in the middle read as unsure, a
// marker that posts once, and the push by plain git. A host file supplies only the shape of its own answers.
type Wired = { ok: true; json: unknown } | { ok: false; reason: string; retryable: boolean; unsure?: true; auth?: boolean; status?: number };
/** top: a read under the host's address itself, for what belongs to no one repository. */
export interface Wire { top(path: string): Promise<Wired>; get(path: string): Promise<Wired>; send(method: "POST" | "PUT" | "PATCH", path: string, body: unknown): Promise<Wired>; readonly base: string; readonly slug: string }
export interface RestChange { id: string; head: string | null }
/** A thread on a change. by: the account that wrote the note; the host's own notices are left out. */
export interface RestThread { id: string; resolved: boolean; notes: { body: string; by: string }[] }
/** The calls a host with line threads answers; restHost holds the rules over them. */
export interface RestThreads {
  /** The account the key belongs to. */
  me(w: Wire): Promise<AdapterResult<string>>;
  list(w: Wire, id: string): Promise<AdapterResult<RestThread[]>>;
  /** Read what placing on this head needs, once; the answer opens one thread at a line. */
  placer(w: Wire, id: string, head: string): Promise<AdapterResult<(row: FindingRow) => Promise<AdapterResult>>>;
  reply(w: Wire, id: string, thread: string, body: string): Promise<AdapterResult>;
  resolve(w: Wire, id: string, thread: string): Promise<AdapterResult>;
}
export interface RestDialect {
  /** What verify-pr reads about one change (pull_reader.ts), and the ref that holds its head. */
  /** Left out: verify-pr cannot read this host's changes, or the host keeps no ref for a change's head. */
  pull?(w: Wire, id: string): Promise<AdapterResult<PullFacts>>;
  headRef?(id: number): string;
  /** Left out: this host cannot resolve a thread, so restHost offers no placeFindings and findings stay in the pull request text. */
  threads?: RestThreads;
  system: string; title: string; tokenName: string; pushUser: string; draftPrefix: string; slugOk: RegExp;
  /** The web address of the host's own service, for a remote it owns by its format. */
  ownsHost(host: string): boolean;
  headers(token: string): Record<string, string>;
  /** The API path of one repository. */
  root(slug: string): string;
  changeUrl(base: string, slug: string, id: string): string;
  probe(base: string, f: typeof fetch): Promise<boolean>;
  defaultBranch(w: Wire): Promise<AdapterResult<string>>;
  find(w: Wire, branch: string): Promise<AdapterResult<RestChange | null>>;
  create(w: Wire, a: { branch: string; base: string; title: string; body: string }): Promise<AdapterResult<RestChange>>;
  /** Replace the body; title when given; ready: take the draft form off the title. */
  refresh(w: Wire, id: string, a: { title?: string; body: string; ready: boolean }): Promise<AdapterResult>;
  comments(w: Wire, id: string): Promise<AdapterResult<string[]>>;
  post(w: Wire, id: string, body: string): Promise<AdapterResult>;
  status(w: Wire, sha: string, state: "success" | "failure", description: string): Promise<AdapterResult>;
  /** ignore: as SourceControlAdapter.checks. Those statuses are Loki's own answers and never count as the change's checks. */
  checks(w: Wire, id: string, ignore?: readonly string[]): Promise<AdapterResult<{ state: "green" | "pending" | "red" | "none" }>>;
  reviews(w: Wire, id: string): Promise<AdapterResult<{ by: string; state: "approved" | "changes" | "comment"; body: string; id?: string; writes?: boolean }[]>>;
  merge(w: Wire, id: string): Promise<AdapterResult<{ state: "open" | "merged" | "closed"; head: string | null; merge_commit?: string | null; merged_by?: string | null; base?: string | null }>>;
  list(w: Wire, prefix: string | undefined): Promise<AdapterResult<{ change: string; title: string; head: string; draft: boolean; fork?: boolean }[]>>;
  issue(w: Wire, n: number): Promise<AdapterResult<{ title: string; body: string; state: string }>>;
  /** Whether the host's own proof of the sender holds. */
  proven(headers: Record<string, string>, body: string, secret: string): boolean;
  /** The kind of event and the change number, from a body already proven. */
  read(headers: Record<string, string>, body: string): { kind: string; change: string | null };
}

/** Text from a host, cut to a length; anything that is not text is empty. */
export const hostText = (v: unknown, n: number): string => (typeof v === "string" ? v.slice(0, n) : "");
/** Two secrets equal, compared in constant time. */
export function sameSecret(a: string, b: string): boolean { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }
export const lowered = (h: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v)]));

/** The base address and repository path of a remote: https or http with the host's own port, or ssh and scp forms answered over https on the same host. */
export function remoteParts(remote: string): { base: string; slug: string } | null {
  const a = remoteAddress(remote);
  return a ? { base: `${a.scheme}://${a.host}`, slug: a.path } : null;
}

const CHANGE = /^\d{1,9}$/;
const MARKER = /^[A-Za-z0-9_.:-]{1,100}$/;
const fail = (reason: string, retryable = false): { ok: false; reason: string; retryable: boolean } => ({ ok: false, reason, retryable });

/** Open findings at their lines, then the threads of the closed ones. A mark already on the change is not posted again. A reply or a resolve goes only to a thread
 *  whose first note carries Loki's mark and was posted by the account of the key; one somebody else wrote in gets one reply and stays open. A reply already there with
 *  the thread still open and nobody else in it gets the resolve alone. */
async function restFindings(t: RestThreads, w: Wire, change: string, head: string, rows: readonly FindingRow[], closed: readonly ClosedRow[] | undefined, leave: readonly string[] = []): Promise<AdapterResult<PlacedFindings>> {
  const placed: string[] = [], settled: string[] = [], skipped: { id: string; why: string }[] = [];
  if (!rows.length && !closed) return { ok: true, value: { placed, settled, skipped } };
  const seen = await t.list(w, change);
  if (!seen.ok) {
    if (rows.length) return fail(`the threads of this change could not be read (${seen.reason}), so no finding was placed`, seen.retryable);
    return { ok: true, value: { placed, settled, skipped: (closed ?? []).map((c) => ({ id: c.id, why: seen.reason })) } };
  }
  let put: Awaited<ReturnType<RestThreads["placer"]>> | null = null;
  for (const row of rows) {
    if (!MARKER.test(`finding-${row.id}`)) { skipped.push({ id: row.id, why: "its id is not in a form Loki will send" }); continue; }
    const tag = `<!-- loki-finding:${row.id} -->`;
    if (seen.value.some((th) => th.notes.some((n) => n.body.includes(tag)))) { placed.push(row.id); continue; }
    put ??= await t.placer(w, change, head);
    if (!put.ok) { skipped.push({ id: row.id, why: put.reason }); continue; }
    const r = await put.value({ ...row, text: `${tag}\n${row.text}` });
    if (r.ok) placed.push(row.id); else skipped.push({ id: row.id, why: r.reason });
  }
  // open threads of a finding that is not open now, and that has a closing text to post or already holds one
  const open = new Set([...rows.map((r) => r.id), ...leave]), left = !closed ? [] : seen.value.flatMap((th) => {
    const id = /^<!-- loki-finding:([A-Za-z0-9_.:-]{1,100}) -->/.exec(th.notes[0]?.body ?? "")?.[1];
    if (th.resolved || !id || open.has(id)) return [];
    const c = closed.find((x) => x.id === id);
    return c || th.notes.some((n) => n.body.startsWith(`<!-- loki-closed:${id} -->`)) ? [{ th, id, c }] : [];
  });
  if (!left.length) return { ok: true, value: { placed, settled, skipped } };
  const me = await t.me(w);
  if (!me.ok) return { ok: true, value: { placed, settled, skipped: [...skipped, ...left.map((x) => ({ id: x.id, why: me.reason }))] } };
  const ours = (n: RestThread["notes"][number] | undefined, mark: string): boolean => n !== undefined && n.by === me.value && n.body.startsWith(mark);
  for (const { th, id, c } of left) {
    if (!ours(th.notes[0], `<!-- loki-finding:${id} -->`)) continue;
    const reply = `<!-- loki-closed:${id} -->`, answered = th.notes.some((n) => ours(n, reply)), others = th.notes.some((n) => !ours(n, "<!-- loki"));
    if (!answered) {
      if (!c) continue;
      const sent = await t.reply(w, change, th.id, `${reply}\n${c.text}`);
      if (!sent.ok) { skipped.push({ id, why: sent.reason }); continue; }
    }
    if (others) continue; // somebody else wrote here: it stays open
    const done = await t.resolve(w, change, th.id);
    if (done.ok) settled.push(id); else skipped.push({ id, why: done.reason });
  }
  return { ok: true, value: { placed, settled, skipped } };
}

export function restHost(d: RestDialect, o: { fetchImpl?: typeof fetch } = {}): SourceControlAdapter & PullReads {
  /** The calls no REST host answers yet, each with the sentence a person is given. */
  const notYet: Partial<Record<HostCall, string>> = {
    branchRules: `Loki cannot read branch rules on ${d.title} yet, so a person merges there.`,
    armMerge: `Loki cannot arm a merge on ${d.title} yet, so a person merges there.`,
    disarmMerge: `Loki cannot arm a merge on ${d.title} yet, so there is none to disarm.`,
  };
  const f: typeof fetch = o.fetchImpl ?? (((u: string | URL | Request, i?: RequestInit) => fetch(u, i)) as typeof fetch);
  const target = (a: { repoDir: string; pinnedOrigin: string; env?: NodeJS.ProcessEnv }): { w: Wire; token: string } | { err: string } => {
    const refused = originRefusal(a.repoDir, a.pinnedOrigin);
    return refused ? { err: refused } : wireFor(a.pinnedOrigin, a.env);
  };
  /** The address is the pin: the key goes to it over https and nowhere else. */
  const wireFor = (origin: string, env?: NodeJS.ProcessEnv): { w: Wire; token: string } | { err: string } => {
    const p = remoteParts(origin);
    if (!p || !d.slugOk.test(p.slug)) return { err: `the pinned origin is not a ${d.title} repository address Loki can read` };
    const token = ((env ?? process.env)[d.tokenName] ?? "").trim();
    if (!token) return { err: `${d.tokenName} is not set, so ${d.title} cannot be asked` };
    if (!secureUrl(p.base)) return { err: `the address of this ${d.title} server is not https, so no key was sent` };
    const root = d.root(p.slug);
    const call = async (method: string, path: string, body?: unknown, under = root): Promise<Wired> => {
      let res: Response;
      try {
        res = await f(`${p.base}${under}${path}`, { method, redirect: "manual", headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...d.headers(token) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      } catch (e) { return { ok: false, reason: `the call to ${d.title} failed (${(e as Error)?.name ?? "Error"})`, retryable: true, unsure: true }; }
      if (res.status >= 300 && res.status < 400 || res.type === "opaqueredirect") return { ok: false, reason: `${d.title} answered with a redirect, which Loki does not follow, so nothing was sent there`, retryable: false };
      if (res.status === 401) return { ok: false, reason: `${d.title} refused the key in ${d.tokenName}`, retryable: false, auth: true, status: 401 };
      if (res.status === 403) return { ok: false, reason: `${d.title} does not let the key in ${d.tokenName} do this`, retryable: false, auth: true, status: 403 };
      if (!res.ok) return httpFailure(`the call to ${d.title}`, res.status);
      let text: string;
      try { text = await res.text(); } catch { return { ok: false, reason: `the answer from ${d.title} was cut off, so it is not known whether the call took effect`, retryable: true, unsure: true }; }
      if (text.trim() === "") return { ok: true, json: null };
      try { return { ok: true, json: JSON.parse(text) as unknown }; } catch { return { ok: false, reason: `the answer from ${d.title} could not be read`, retryable: true, unsure: true }; }
    };
    return { token, w: { base: p.base, slug: p.slug, top: (path) => call("GET", path, undefined, ""), get: (path) => call("GET", path), send: (m, path, body) => call(m, path, body) } };
  };
  const changeId = (v: string): string | null => (CHANGE.test(v) ? v : null);
  const bad = (what: string): { ok: false; reason: string; retryable: boolean } => fail(`${what} is not in a form Loki will send`);
  const keyed = async (a: { repoDir: string; pinnedOrigin: string; env?: NodeJS.ProcessEnv }): Promise<{ w: Wire; token: string } | { ok: false; reason: string; retryable: boolean }> => { const t = target(a); return "err" in t ? fail(t.err) : t; };
  /** Reads for verify-pr, which has no checkout of the repository: no write goes this way. */
  const reading = async <T>(a: PullAsk, run: (w: Wire, id: string) => Promise<AdapterResult<T>>): Promise<AdapterResult<T>> => {
    const t = wireFor(a.remote, a.env), id = changeId(a.change);
    if ("err" in t) return fail(t.err);
    return id === null ? bad("the change number") : run(t.w, id);
  };
  return {
    pullAccess: { user: d.pushUser, ...(d.headRef ? { headRef: d.headRef } : {}) },
    ...(d.pull ? { readPull: (a: PullAsk) => reading(a, (w, id) => d.pull!(w, id)) } : {}),
    pullComments: (a) => reading(a, (w, id) => d.comments(w, id)),
    system: d.system,
    title: d.title,
    standIn: false,
    secretNames: [d.tokenName],
    owns: (remote) => { const p = remoteParts(remote); return p !== null && d.ownsHost(p.base.replace(/^https?:\/\//, "")); },
    probe: (base, fetchImpl) => d.probe(base.replace(/\/+$/, ""), fetchImpl ?? f).catch(() => false),
    async signedIn(a) {
      const t = await keyed(a); if (!("w" in t)) return t;
      const r = await t.w.get(""); if (r.ok) return { ok: true, value: undefined };
      return r.status === 404 ? fail(`${d.title} shows no repository ${t.w.slug} to the key in ${d.tokenName}`) : r;
    },
    async can(remote, env = process.env): Promise<HostCan> {
      const p = remoteParts(remote), ready = p !== null && d.slugOk.test(p.slug) && ((env[d.tokenName] ?? "").trim() !== "");
      const no = p === null || !d.slugOk.test(p.slug) ? `This is not a ${d.title} repository address Loki can read.` : undefined;
      return Object.fromEntries(HOST_CALLS.map((c) => [c, notYet[c] ?? (c === "event" || ready ? true : (no ?? `Set ${d.tokenName} to a key for ${d.title} and Loki can ${HOST_CALL_WORDS[c]} there.`))])) as HostCan;
    },
    async readIssue(a) {
      const t = await keyed(a); if (!("w" in t)) return t;
      if (!Number.isInteger(a.number) || a.number < 1) return fail("the issue number is not a positive whole number");
      const r = await d.issue(t.w, a.number); if (!r.ok) return r;
      return { ok: true, value: { title: hostText(r.value.title, 500), body: hostText(r.value.body, 200_000), state: hostText(r.value.state, 20).toLowerCase(), url: null } };
    },
    async openOrUpdatePr(a) {
      const t = await keyed(a); if (!("w" in t)) return t;
      const main = await d.defaultBranch(t.w); if (!main.ok) return main; // read before the push: the default branch is never pushed to
      if (main.value.toLowerCase() === a.branch.toLowerCase()) return fail(`${a.branch} is the default branch of this repository, and Loki never pushes to it`);
      const p = pushBranch(a, { user: d.pushUser, token: t.token }); if (!p.ok) return p;
      const have = await d.find(t.w, a.branch); if (!have.ok) return have;
      if (have.value) return { ok: true, value: { url: d.changeUrl(t.w.base, t.w.slug, have.value.id), existing: true, local: false } };
      let body = ""; try { body = readFileSync(a.bodyFile, "utf8"); } catch { return fail("the pull request body file could not be read"); }
      const made = await d.create(t.w, { branch: a.branch, base: a.base ?? main.value, title: a.draft ? `${d.draftPrefix}${a.title}` : a.title, body });
      return made.ok ? { ok: true, value: { url: d.changeUrl(t.w.base, t.w.slug, made.value.id), existing: false, local: false } } : made;
    },
    async updatePr(a) {
      const t = await keyed(a); if (!("w" in t)) return t;
      const id = /(\d{1,9})\/?$/.exec(a.url)?.[1]; if (!id) return bad("the change address");
      let body = ""; try { body = readFileSync(a.bodyFile, "utf8"); } catch { return fail("the pull request body file could not be read"); }
      return d.refresh(t.w, id, { ...(a.title ? { title: a.keepDraft ? `${d.draftPrefix}${a.title}` : a.title } : {}), body, ready: a.keepDraft !== true });
    },
    async comment(a) {
      const t = await keyed(a); if (!("w" in t)) return t;
      const id = changeId(a.change); if (!id || !MARKER.test(a.marker)) return bad("the change number or the marker");
      const tag = `<!-- loki:${a.marker} -->`, seen = await d.comments(t.w, id); if (!seen.ok) return seen;
      if (seen.value.some((b) => b.includes(tag))) return { ok: true, value: { posted: false } };
      const r = await d.post(t.w, id, `${tag}\n${a.body}`);
      return r.ok ? { ok: true, value: { posted: true } } : r;
    },
    ...(d.threads ? { async placeFindings(a: Parameters<NonNullable<SourceControlAdapter["placeFindings"]>>[0]) {
      const t = await keyed(a); if (!("w" in t)) return t;
      const id = changeId(a.change);
      if (!id || !/^[0-9a-f]{40}$/.test(a.head)) return bad("the change number or the head");
      return restFindings(d.threads!, t.w, id, a.head, a.rows, a.closed, a.leave);
    } } : {}),
    async setStatus(a) {
      if (!/^[0-9a-f]{40}$/.test(a.sha)) return fail("the head is not a full commit id");
      if (a.context !== undefined && a.context !== "loki/receipt") return unsupported(`Loki posts only its receipt status on ${d.title} yet.`);
      const t = await keyed(a); if (!("w" in t)) return t;
      return d.status(t.w, a.sha, a.state, hostText(a.description, 140));
    },
    async checks(a) { const t = await keyed(a); if (!("w" in t)) return t; const id = changeId(a.change); return id ? d.checks(t.w, id, a.ignore) : bad("the change number"); },
    async reviews(a) {
      const t = await keyed(a); if (!("w" in t)) return t; const id = changeId(a.change); if (!id) return bad("the change number");
      const r = await d.reviews(t.w, id);
      return r.ok ? { ok: true, value: r.value.map((v) => ({ by: hostText(v.by, 100), state: v.state, body: hostText(v.body, 20_000), ...(v.id ? { id: hostText(v.id, 100) } : {}), ...(v.writes === true ? { writes: true } : {}) })) } : r;
    },
    async mergeState(a) {
      const t = await keyed(a);
      if (!("w" in t)) return t;
      const id = changeId(a.change);
      if (!id) return bad("the change number");
      const r = await d.merge(t.w, id);
      if (!r.ok) return r;
      // these are the server's own words: a commit, a name or a branch of the wrong shape reads as not given
      const { state, head, merge_commit: made, merged_by: by, base } = r.value;
      return { ok: true, value: { state, head, merge_commit: typeof made === "string" && /^[0-9a-f]{40}$/.test(made) ? made : null, merged_by: hostText(by, 100) || null, base: typeof base === "string" && BRANCH.test(base) ? base : null } };
    },
    async listChanges(a) {
      const t = await keyed(a); if (!("w" in t)) return t;
      const r = await d.list(t.w, a.branchPrefix); if (!r.ok) return r;
      return { ok: true, value: r.value.filter((x) => !a.branchPrefix || x.head.startsWith(a.branchPrefix)).map((x) => ({ change: x.change, url: d.changeUrl(t.w.base, t.w.slug, x.change), title: hostText(x.title, 500), head: x.head, draft: x.draft, ...(x.fork ? { fork: true } : {}) })) };
    },
    async event(a) {
      const h = lowered(a.headers);
      if (!a.secret || !d.proven(h, a.body, a.secret)) return { ok: true, value: null };
      try { JSON.parse(a.body); } catch { return { ok: true, value: null }; }
      const r = d.read(h, a.body);
      return { ok: true, value: { kind: r.kind.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) || "unknown", change: r.change && CHANGE.test(r.change) ? r.change : null } };
    },
    branchRules: async () => unsupported(notYet.branchRules!),
    armMerge: async () => unsupported(notYet.armMerge!),
    disarmMerge: async () => unsupported(notYet.disarmMerge!),
  };
}

// ---- the stand-in forge (checks only) ----
export const STAND_IN_APP_ID = 314159;
interface Change { id: string; branch: string; base: string; title: string; draft: boolean; state: "open" | "merged" | "closed"; head: string | null; armed: string | null; arm?: { branch: string; base: string; commit: string; rules: string }; merge_commit: string | null; merged_by: string | null }
interface ForgeFile {
  next: number; changes: Change[]; comments: { change: string; marker: string; body: string; /** the mark of the comment this one answers */ to?: string; resolved?: boolean }[];
  statuses: { sha: string; context: string; state: string; description: string; integration_id?: number }[]; reviews: { change: string; by: string; state: "approved" | "changes" | "comment"; body: string; id?: string; writes?: boolean }[];
  issues: { number: number; title: string; body: string; state: string }[]; checks: Record<string, "green" | "pending" | "red" | "none">;
  rules: Record<string, BranchRules>;
  arm: "ok" | "refuse" | "slow" | "cut";
}
export interface StandInForge {
  adapter: SourceControlAdapter; bare: string; file: string; read(): ForgeFile; write(f: ForgeFile): void;
  /** The host's own turn: merge every armed change whose rules are met on the head it was armed with, and return their ids. */
  settle(): string[];
  /** A person merges the change. False when there is nothing open to merge. */
  mergeBy(change: string, person: string): boolean;
}

// Keep the last ref update private. Neither reopening a forge nor calling the
// ordinary settle method supplies authority for a workspace pull request.
type LocalEntry = import("../ship/deliver_local.ts").LocalRehearsalEntry;
type Update = (change: string, head: string, base: string, current: () => boolean) => boolean;
const workspaceUpdates = new WeakMap<StandInForge, Update>();
export async function settleRehearsalPull(home: string, ask: { program: string; composite_sha256: string },
    queue: readonly LocalEntry[], expected: LocalEntry["pin"], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<{ ok: boolean; why?: string }> {
  const entries = queue.map(e => ({ ...e, pin: { ...e.pin } }));
  const pin = { ...expected }, request = { ...ask };
  const entry = entries.find(e => e.pin.name === pin.name);
  const update = entry && workspaceUpdates.get(entry.forge);
  if (!update) return { ok: false, why: "No local forge owns this workspace change." };
  const { withRehearsalMerge } = await import("../ship/deliver_local.ts");
  return withRehearsalMerge(home, request, entries, pin, env, (head, base, current) =>
    update(pin.change, head, base, () => !signal?.aborted && current()));
}

/** A bare repository plus one JSON file in `dir`: changes, comments, statuses and reviews. Its remote is the bare repository's path. */
export function standInForge(dir: string, existingOnly = false): StandInForge {
  if (!existingOnly) mkdirSync(dir, { recursive: true });
  const bare = join(dir, "remote.git"), file = join(dir, "forge.json");
  if (existingOnly && (!existsSync(bare) || !existsSync(file))) throw new Error("The local host is unavailable.");
  if (!existingOnly && !existsSync(bare)) spawnSync("git", ["init", "--bare", "--quiet", bare], { stdio: "ignore" });
  const blank: ForgeFile = { next: 1, changes: [], comments: [], statuses: [], reviews: [], issues: [], checks: {}, rules: {}, arm: "ok" };
  const read = (): ForgeFile => { try { return { ...blank, ...(JSON.parse(readFileSync(file, "utf8")) as ForgeFile) }; } catch { return { ...blank }; } };
  const write = (f: ForgeFile): void => { const tmp = `${file}.tmp`; writeFileSync(tmp, JSON.stringify(f, null, 2)); renameSync(tmp, file); };
  const tip = (branch: string): string | null => { const r = spawnSync("git", ["--git-dir", bare, "rev-parse", "-q", "--verify", `refs/heads/${branch}`], { encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : null; };
  const find = (f: ForgeFile, id: string): Change | undefined => f.changes.find((c) => c.id === id);
  const bad = (a: HostAsk): string | null => {
    const refused = originRefusal(a.repoDir, a.pinnedOrigin);
    if (refused || a.pinnedOrigin === bare) return refused;
    // A local scorecard needs an owner and repository. Only recognize a test alias resolved by this checkout to this exact bare path.
    if (/^https:\/\/standin\.test\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(a.pinnedOrigin)) {
      const at = spawnSync("git", ["-C", a.repoDir, "remote", "get-url", "origin"], { encoding: "utf8" });
      if (at.status === 0 && at.stdout.trim() === bare) return null;
    }
    return "this stand-in forge only answers for its own bare repository";
  };
  const gone = (): AdapterResult<never> => ({ ok: false, reason: "no such change on this host", retryable: false });
  const disarm = (c: Change): void => { c.armed = null; delete c.arm; };
  /** A push invalidates checks and approvals. A new base, draft or new rule invalidates an arm, even if the head is unchanged. */
  const current = (): ForgeFile => {
    const f = read();
    let changed = false;
    for (const c of f.changes) {
      if (c.state !== "open") continue;
      const head = tip(c.branch);
      if (head !== c.head) {
        c.head = head;
        delete f.checks[c.id];
        f.reviews = f.reviews.filter((r) => r.change !== c.id || r.state !== "approved");
        changed = true;
      }
      if (c.armed && (head !== c.armed || c.draft || c.arm?.branch !== c.branch || c.arm.base !== c.base || c.arm.commit !== tip(c.base) || c.arm.rules !== JSON.stringify(f.rules[c.base]))) {
        disarm(c);
        changed = true;
      }
    }
    if (changed && existingOnly) throw new Error("The local pull request changed.");
    if (changed) write(f);
    return f;
  };
  const forgeGit = (args: string[], input?: string): string | null => {
    const r = spawnSync("git", ["--git-dir", bare, "-c", "user.name=forge", "-c", "user.email=forge@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", input });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  /** A merge commit of the change's head into its base, made in the bare repository. No base branch or a conflict: nothing is merged. */
  const merge = (c: Change, by: string | null, group?: { change: string; head: string; base: string; current: () => boolean }): boolean => {
    if (c.branch.startsWith("loki/prog-") !== !!group) return false;
    if (group && (by !== null || c.id !== group.change || c.head !== group.head || c.arm?.commit !== group.base)) return false;
    if (!BRANCH.test(c.branch) || !BRANCH.test(c.base) || c.branch === c.base) return false;
    const head = tip(c.branch), base = tip(c.base);
    if (!head || !base) return false;
    if (by === null && (head !== c.armed || base !== c.arm?.commit || c.base !== c.arm.base || forgeGit(["merge-base", "--is-ancestor", base, head]) === null)) return false;
    const tree = forgeGit(["merge-tree", "--write-tree", base, head]);
    const made = tree ? forgeGit(["commit-tree", tree.split("\n")[0]!, "-p", base, "-p", head, "-m", `Merge change ${c.id}`]) : null;
    // Verify both tips in the same transaction that advances the target, including when another armed change just merged.
    if (!made || (group && !group.current()) || forgeGit(["update-ref", "--stdin"], `verify refs/heads/${c.branch} ${head}\nupdate refs/heads/${c.base} ${made} ${base}\n`) === null) return false;
    disarm(c);
    Object.assign(c, { state: "merged", head, armed: null, merge_commit: made, merged_by: by });
    return true;
  };
  const settle = (group?: Parameters<typeof merge>[2]): string[] => {
    const f = current(), done: string[] = [];
    for (const c of f.changes) {
      if (c.state !== "open" || !c.armed || f.checks[c.id] !== "green") continue;
      const rules = f.rules[c.base];
      if (!rules?.auto_merge || !rules.pull_request || c.draft) continue;
      const met = rules.required_statuses.every((n) => f.statuses.some((s) => s.sha === c.armed && s.context.toLowerCase() === n.toLowerCase() && s.state === "success" &&
        (rules.status_sources ?? []).every((pin) => pin.context.toLowerCase() !== n.toLowerCase() || (pin.integration_id !== null && pin.integration_id === s.integration_id))));
      const last = new Map<string, string>();
      for (const r of f.reviews) if (r.change === c.id && r.state !== "comment") last.set(r.by, r.state);
      if (met && ![...last.values()].includes("changes") && last.size >= rules.required_reviews && merge(c, null, group)) done.push(c.id);
    }
    if (done.length) write(f);
    return done;
  };
  const mergeBy = (change: string, person: string): boolean => {
    const f = read(), c = find(f, change);
    if (!c || c.state !== "open" || !merge(c, person)) return false;
    write(f);
    return true;
  };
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
      if (a.pinnedOrigin !== bare) return { ok: false, reason: "a stand-in push requires its bare path", retryable: false };
      const p = pushBranch(a); if (!p.ok) return p;
      const f = current(), have = f.changes.find((c) => c.branch === a.branch && c.state === "open");
      if (have) return { ok: true, value: { url: `stand-in://${have.id}`, existing: true, local: false } };
      const main = forgeGit(["symbolic-ref", "--short", "HEAD"]);
      const base = a.base ?? (main && tip(main) ? main : "main");
      const c: Change = { id: String(f.next++), branch: a.branch, base, title: a.title, draft: a.draft, state: "open", head: tip(a.branch), armed: null, merge_commit: null, merged_by: null };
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
    async placeFindings(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      const f = read();
      if (!find(f, a.change)) return gone();
      for (const row of a.rows) {
        const marker = `finding-${row.id}`;
        if (!f.comments.some((c) => c.change === a.change && c.marker === marker)) f.comments.push({ change: a.change, marker, body: `${row.path}:${row.line}\n${row.text}` });
      }
      write(f);
      const settled: string[] = [];
      for (const c of a.closed ?? []) {
        const mark = `finding-${c.id}`, reply = `closed-${c.id}`, th = f.comments.find((x) => x.change === a.change && x.marker === mark);
        const said = f.comments.filter((x) => x.change === a.change && x.to === mark);
        if (!th || th.resolved || said.some((x) => x.marker === reply)) continue;
        f.comments.push({ change: a.change, marker: reply, to: mark, body: c.text });
        if (!said.length) { th.resolved = true; settled.push(c.id); } // somebody else wrote here: it stays open
      }
      write(f);
      return { ok: true, value: { placed: a.rows.map((row) => row.id), settled, skipped: [] } };
    },
    async setStatus(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      if (!/^[0-9a-f]{40}$/.test(a.sha)) return { ok: false, reason: "the head is not a full commit id", retryable: false };
      const context = a.context ?? "loki/receipt";
      const f = read(); f.statuses = f.statuses.filter((s) => s.sha !== a.sha || s.context.toLowerCase() !== context.toLowerCase());
      f.statuses.push({ sha: a.sha, context, state: a.state, description: a.description, integration_id: STAND_IN_APP_ID }); write(f);
      return { ok: true, value: undefined };
    },
    async checks(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      const f = current(), change = find(f, a.change);
      if (!change) return gone();
      const state = f.checks[a.change] ?? "none";
      const visible = f.statuses.filter(s => s.sha === change.head && !a.ignore?.includes(s.context));
      const red = visible.filter(s => s.state !== "success" && s.state !== "pending").map(s => s.context);
      const running = visible.filter(s => s.state === "pending").map(s => s.context);
      // A successful status can never supply the repository's missing CI run.
      if (!red.length && !running.length) return { ok: true, value: { state } };
      if (state === "red") red.push("repository checks");
      if (state === "pending") running.push("repository checks");
      return { ok: true, value: { state: red.length ? "red" : "pending", red, running } };
    },
    async reviews(a) { const x = bad(a); if (x) return { ok: false, reason: x, retryable: false }; const f = current(); return find(f, a.change) ? { ok: true, value: f.reviews.filter((r) => r.change === a.change).map(({ by, state, body, id, writes }) => ({ by, state, body, id, writes })) } : gone(); },
    async mergeState(a) { const x = bad(a); if (x) return { ok: false, reason: x, retryable: false }; const c = find(current(), a.change); return c ? { ok: true, value: { state: c.state, head: c.head, base: c.base, draft: c.draft, fork: false, merge_commit: c.merge_commit ?? null, merged_by: c.merged_by ?? null, armed: !!c.armed } } : gone(); },
    async branchRules(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      const r = read().rules[a.branch] ?? { required_statuses: [], pull_request: false, required_reviews: 0, auto_merge: true };
      return { ok: true, value: { ...r, branch: a.branch } };
    },
    async armMerge(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      if (read().arm === "slow") await new Promise((res) => setTimeout(res, 200));
      const f = current(), c = find(f, a.change);
      if (!c) return gone();
      if (f.arm === "refuse") return { ok: false, reason: "the host refused to arm this merge", retryable: false };
      if (c.state !== "open") return { ok: false, reason: "this change is not open", retryable: false };
      const rules = f.rules[c.base], base = tip(c.base);
      if (c.draft || !rules?.auto_merge || !rules.pull_request || !base) return { ok: false, reason: "this change has no eligible pull request rule or target", retryable: false };
      if (a.head !== c.head || forgeGit(["merge-base", "--is-ancestor", base, a.head]) === null) return { ok: false, reason: "the head or base moved since it was read, so nothing was armed", retryable: false };
      c.arm = { branch: c.branch, base: c.base, commit: base, rules: JSON.stringify(rules) };
      c.armed = a.head; write(f);
      // cut: the host armed it and the answer was lost, so a caller has to look.
      return f.arm === "cut" ? { ok: false, reason: "the answer from the host was cut off, so it is not known whether the call took effect", retryable: true, unsure: true } : { ok: true, value: { armed: true } };
    },
    async disarmMerge(a) {
      const x = bad(a); if (x) return { ok: false, reason: x, retryable: false };
      const f = read(), c = find(f, a.change);
      if (!c) return gone();
      disarm(c); write(f);
      return { ok: true, value: { armed: false } };
    },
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
  const forge = { adapter, bare, file, read, write, settle: () => settle(), mergeBy };
  workspaceUpdates.set(forge, (change, head, base, current) => settle({ change, head, base, current })[0] === change);
  return forge;
}

/** A fixture-owned local forge can advance a protected ref to the exact
 * verified queue commit. The pins and resulting receipt are one Git ref transaction. */
export interface ProtectedLocalGroup {
  base: string;
  head: string;
  members: readonly string[];
  entry: string;
  approval: string;
  proof: string;
}

export function settleProtectedLocalGroup(dir: string, group: ProtectedLocalGroup): "merged" | "observed" | "held" {
  const commit = (sha: string) => /^[a-f0-9]{40}$/.test(sha) && !/^0+$/.test(sha);
  if (!group.members.length || group.members.length > 100 ||
      ![group.base, group.head, group.entry, group.approval, group.proof, ...group.members].every(commit) ||
      group.base === group.head || new Set(group.members).size !== group.members.length) return "held";
  const forge = standInForge(dir, true);
  const git = (args: string[], input?: string, exact = false) => {
    const result = spawnSync("git", ["--git-dir", forge.bare, ...args], { encoding: "utf8", input, env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file",
    } });
    return result.status === 0 ? exact ? result.stdout : result.stdout.trim() : null;
  };
  try {
    const approved = JSON.parse(git(["cat-file", "blob", group.approval]) ?? "");
    const raw = git(["cat-file", "blob", group.proof], undefined, true);
    const proof = JSON.parse(raw ?? "");
    const entry = JSON.parse(git(["cat-file", "blob", group.entry]) ?? "");
    const verified = proof.rebuilt?.evidence;
    const hash = raw === null ? "" : createHash("sha256").update(raw).digest("hex");
    if (approved?.action !== "advance_verified_local_group" || approved.base !== group.base ||
        approved.head !== group.head || approved.entry !== group.entry ||
        approved.group_receipt_sha256 !== hash || entry.group_receipt_sha256 !== hash ||
        entry.base !== group.base || entry.group !== group.head ||
        !/^[0-9a-f]{64}$/.test(approved.request_sha256 ?? "") ||
        proof.schema !== "loki.enterprise-group/1" || proof.rebuilt?.exit !== 0 ||
        proof.repo !== approved.repo || proof.host !== approved.host || proof.base !== group.base ||
        verified?.repo !== proof.repo || verified.host !== proof.host || verified.head !== group.head || verified.base !== group.base ||
        !Array.isArray(verified.members) || !verified.members.every((m: { evidence_sha256?: string }) => /^[0-9a-f]{64}$/.test(m.evidence_sha256 ?? "")) ||
        ![approved.members, entry.members, verified.members.map((m: { head: string }) => m.head)]
          .every(members => JSON.stringify(members) === JSON.stringify(group.members))) return "held";
  } catch { return "held"; }
  if (git(["rev-parse", "--is-bare-repository"]) !== "true" || git(["remote"]) !== "") return "held";
  let head = group.head;
  for (const member of [...group.members].reverse()) {
    const parents = git(["show", "-s", "--format=%P", head])?.split(" ");
    if (parents?.length !== 2 || parents[1] !== member) return "held";
    head = parents[0]!;
  }
  if (head !== group.base) return "held";
  const target = "refs/heads/rehearsal/main", scope = "refs/loki/rehearsal";
  const verify = [`verify ${scope}/combined ${group.head}`, `verify ${scope}/entry ${group.entry}`,
    `verify ${scope}/approval ${group.approval}`, `verify ${scope}/proof ${group.proof}`, ...group.members.map((head, i) => `verify ${scope}/member-${i + 1} ${head}`)];
  const transact = (commands: readonly string[]) => git(["update-ref", "--stdin"], [...verify, ...commands, ""].join("\n")) !== null;
  if (transact([`update ${target} ${group.head} ${group.base}`, `create ${scope}/merged ${group.head}`])) return "merged";
  return transact([`verify ${target} ${group.head}`, `verify ${scope}/merged ${group.head}`]) ? "observed" : "held";
}

type ProtectedWriterPins = {
  assignment_sha256: string;
  writer_terminal_sha256: string;
  composite_sha256: string;
  approval_sha256: string;
} & WriterScope;
export type ProtectedWriterGroup = ProtectedWriterPins & {
  members: readonly (WorkspaceApprovalMember & { dir: string; head: string })[];
};
export type ProtectedWriterReceipt = ProtectedWriterPins & {
  schema: "loki.protected-writers/1";
  members: (WorkspaceApprovalMember & { head: string; tree: string; archive_sha256: string })[];
};

/** One private bare repository per assignment. These are local fast-forwards,
 * never PRs or writes to the original repositories. The caller owns the root
 * and authenticates the exact checkouts, signed terminal output and decision.
 * An interrupted initialization stays held. Only a complete native receipt
 * permits readback, including after an uncertain update-ref reply. */
export function protectedWriterGroup(root: string, pin: ProtectedWriterGroup, mode: "inspect" | "advance" | "read",
    current: () => boolean): { receipt: ProtectedWriterReceipt; receipt_sha256: string; archives: Buffer[]; current(): boolean } | null {
  const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
  const cap = 8 * 1024 * 1024;
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" };
  const git = (dir: string, args: string[], input?: Buffer | string, maxBuffer = 64 * 1024) => {
    const p = safeGitSpawn(dir, ["-c", "core.autocrlf=false", "-c", "tar.umask=0002", ...args],
      { env, input, maxBuffer, timeout: 15000 });
    if (p.error || p.status !== 0 || p.stdout.length > maxBuffer) throw new Error("Unconfirmed local Git evidence");
    return p.stdout;
  };
  const archive = (dir: string, head: string) => git(dir, ["archive", "--format=tar", head], undefined, cap);
  const authorize = () => { if (current() !== true) throw new Error("Local writer authority changed"); };
  const privateDir = (path: string) => {
    const st = lstatSync(path);
    return st.isDirectory() && realpathSync(path) === path && (st.mode & 0o777) === 0o700 && st.uid === process.getuid?.();
  };
  const read = (path: string, limit: number) => {
    const st = lstatSync(path);
    if (!st.isFile() || st.nlink !== 1 || st.size > limit || realpathSync(path) !== path) throw new Error("Unexpected writer file");
    return readFileSync(path);
  };
  try {
    // Loaded when a group is read and not with this module: plan/record.ts reaches other_hosts.ts, which builds the host adapters from this
    // module's users while they are still loading, so a top import left the four adapters unable to load first.
    const { singleWriterDigest, workspaceWriterDigest } = require("../plan/record.ts") as typeof import("../plan/record.ts");
    if (!["inspect", "advance", "read"].includes(mode)) return null;
    const { assignment_sha256, writer_terminal_sha256, composite_sha256, approval_sha256 } = pin;
    const scopePins: WriterScope = pin.scope_kind === "paired_receiver"
      ? { scope_kind: pin.scope_kind, single_sha256: pin.single_sha256, receiver_sha256: pin.receiver_sha256 }
      : pin.scope_kind === "single_repository"
      ? { scope_kind: "single_repository" as const, single_sha256: pin.single_sha256 }
      : { workspace_sha256: pin.workspace_sha256, heads_sha256: pin.heads_sha256 };
    // Keep the existing writer receipt byte order. A single checkout must
    // never be inferred from a truncated roster or a partial workspace pin.
    const pins: ProtectedWriterPins = { assignment_sha256, ...scopePins, writer_terminal_sha256, composite_sha256, approval_sha256 };
    const sameKeys = (value: object, expected: object) => Object.keys(value).length === Object.keys(expected).length &&
      Object.keys(expected).every(k => Object.prototype.hasOwnProperty.call(value, k));
    if (!sameKeys(pin, { ...pins, members: pin.members }) ||
        !Object.entries(pins).every(([k, v]) => k === "scope_kind" || (typeof v === "string" && /^(?!0+$)[a-f0-9]{64}$/.test(v))) ||
        !Array.isArray(pin.members) || pin.members.length > 8) return null;
    const members: ProtectedWriterGroup["members"] = pin.members.map(({ alias, host, repo, base_ref, base_sha, start_sha, head, dir }) =>
      ({ alias, host, repo, base_ref, base_sha, start_sha, head, dir }));
    if (members.some((m, i) => !sameKeys(pin.members[i]!, m)) || new Set(members.map(m => m.dir)).size !== members.length) return null;
    if (pins.scope_kind === "single_repository" || pins.scope_kind === "paired_receiver") {
      if (members.length !== 1 || members[0]?.alias !== ".") return null;
      const { dir, ...single } = members[0];
      if (singleWriterDigest(single) !== pins.single_sha256) return null;
    } else if (workspaceWriterDigest(members.map(({ head, dir, ...approved }) => approved)) !== pins.workspace_sha256 ||
        sha(JSON.stringify(["loki.goal.writer-heads/1", members.map(m => [m.alias, m.repo, m.head])])) !== pins.heads_sha256) return null;
    authorize();
    const archives: Buffer[] = [];
    const receipt: ProtectedWriterReceipt = { schema: "loki.protected-writers/1", ...pins, members: [] };
    let total = 0;
    for (const { dir, ...m } of members) {
      if (typeof m.head !== "string" || !/^[a-f0-9]{40}$/.test(m.head) || m.head === m.base_sha ||
          m.base_sha.length !== 40 || realpathSync(dir) !== dir || !lstatSync(join(dir, ".git")).isDirectory() ||
          existsSync(join(dir, ".git/info/grafts")) ||
          approvedSlugOnHost(git(dir, ["config", "--local", "--get-all", "remote.origin.url"]).toString().trim(),
            { GH_HOST: m.host }) !== m.repo) return null;
      const [base, head, tree] = git(dir, ["rev-parse", m.base_ref, m.head + "^{commit}", m.head + "^{tree}"]).toString().trim().split("\n");
      if (base !== m.base_sha || head !== m.head || !tree || !/^[a-f0-9]{40}$/.test(tree)) return null;
      git(dir, ["merge-base", "--is-ancestor", base, head]);
      const bytes = archive(dir, head);
      if (!bytes.length || (total += bytes.length) > 4 * cap) return null;
      archives.push(bytes);
      receipt.members.push({ ...m, tree, archive_sha256: sha(bytes) });
    }
    const raw = JSON.stringify(receipt), receipt_sha256 = sha(raw);
    authorize();
    if (mode === "inspect") return { receipt, receipt_sha256, archives, current: () => false };
    if (!privateDir(root)) return null;
    const bare = join(root, assignment_sha256 + ".git"), scope = "refs/loki/rehearsal";
    const ref = (i: number) => "refs/heads/rehearsal/writer-" + i;
    const file = (i: number) => join(bare, "writer-" + i + ".tar");
    const config = "[core]\n\tbare = true\n\trepositoryformatversion = 0\n";
    const fresh = mode === "advance" && !existsSync(bare);
    if (fresh) {
      authorize();
      mkdirSync(bare, { mode: 0o700 });
      mkdirSync(join(bare, "objects"), { mode: 0o700 });
      mkdirSync(join(bare, "objects/pack"), { mode: 0o700 });
      mkdirSync(join(bare, "refs"), { mode: 0o700 });
      writeFileSync(join(bare, "HEAD"), "ref: " + ref(0) + "\n", { flag: "wx", mode: 0o600 });
      writeFileSync(join(bare, "config"), config, { flag: "wx", mode: 0o600 });
    }
    const intact = () => privateDir(root) && privateDir(bare) &&
      ["objects", "objects/pack", "refs"].every(name => privateDir(join(bare, name))) &&
      read(join(bare, "config"), 256).toString() === config && read(join(bare, "HEAD"), 256).toString() === "ref: " + ref(0) + "\n" &&
      !["commondir", "packed-refs", "objects/info/alternates", "info/grafts", "shallow"].some(name => existsSync(join(bare, name)));
    if (!intact()) return null;
    const blob = git(bare, ["hash-object", "--stdin"], raw).toString().trim();
    if (!/^[a-f0-9]{40}$/.test(blob)) return null;
    const bases: string[] = [], advances: string[] = [];
    for (const [i, { dir, base_sha, head }] of members.entries()) {
      if (fresh) {
        // Copy objects, never config, hooks, worktrees, remotes or temporary alternates.
        const pack = git(dir, ["pack-objects", "--stdout", "--revs", "--threads=1"], head + "\n", 8 * cap);
        authorize();
        git(bare, ["index-pack", "--strict", "--stdin"], pack);
        authorize();
        writeFileSync(file(i), archives[i]!, { mode: 0o600, flag: "wx" });
      }
      git(bare, ["merge-base", "--is-ancestor", base_sha, head]);
      if (git(bare, ["rev-parse", head + "^{tree}"]).toString().trim() !== receipt.members[i]!.tree ||
          !archive(bare, head).equals(archives[i]!) || !read(file(i), cap).equals(archives[i]!)) return null;
      bases.push(`create ${ref(i)} ${base_sha}`, `create ${scope}/candidate-${i} ${head}`);
      advances.push(`verify ${scope}/candidate-${i} ${head}`, `update ${ref(i)} ${head} ${base_sha}`);
    }
    if (fresh) {
      authorize();
      if (git(bare, ["hash-object", "-w", "--stdin"], raw).toString().trim() !== blob) return null;
      const transact = (commands: string[]) => {
        authorize();
        if (!intact()) throw new Error("Writer forge changed");
        git(bare, ["update-ref", "--no-deref", "--stdin"], commands.join("\n") + "\n");
      };
      transact([...bases, `create ${scope}/approved ${blob}`]);
      transact([...advances, `verify ${scope}/approved ${blob}`, `create ${scope}/merged ${blob}`]);
    }
    if (git(bare, ["cat-file", "blob", blob]).toString() !== raw) return null;
    const object = join(bare, "objects", blob.slice(0, 2), blob.slice(2));
    const objectHash = sha(read(object, 65536));
    const sameRef = (name: string, value: string) => read(join(bare, name), 64).toString() === value + "\n";
    const stillCurrent = () => {
      try {
        return current() === true && intact() && JSON.stringify(receipt) === raw &&
          sameRef(scope + "/approved", blob) && sameRef(scope + "/merged", blob) && sha(read(object, 65536)) === objectHash &&
          members.every((m, i) => sameRef(ref(i), m.head) && sameRef(scope + "/candidate-" + i, m.head) &&
            sha(read(file(i), cap)) === receipt.members[i]!.archive_sha256 && sha(archives[i]!) === receipt.members[i]!.archive_sha256);
      } catch { return false; }
    };
    if (!stillCurrent()) return null;
    return { receipt, receipt_sha256, archives, current: stillCurrent };
  } catch { return null; }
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
