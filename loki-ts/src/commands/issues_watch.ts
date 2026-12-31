// `loki issues watch owner/repo`: the always-on form of mass pickup (deploy once, always running).
// One loop, nothing else: keep a service-owned checkout of the repository current, run `loki issues run owner/repo --label L --yes` in it (the same
// command a person runs: it lists the labelled open issues, goes on in the open Loki pull request of any that has one, and works the rest, one pull request each),
// sleep, repeat. After each pickup pass it runs `loki address <ref> --post` for every open Loki pull request whose state changed, each in a fresh clone
// (the follow-up pass; `--no-follow-up` turns it off). A container whose command is `issues watch owner/repo` is the whole deployment (docker/Dockerfile's entrypoint is `loki`).
// (New file: issues_run.ts owns one pickup pass; this owns the service lifecycle around it: the checkout, the interval, shutdown.)
// Safe by default: the checkout lives in a directory this command created and marked, and only a marked directory is ever reset; credentials come from
// the environment (GH_TOKEN, ANTHROPIC_API_KEY or a Claude sign-in) and are never placed in a command line; a failed pass is logged and the loop goes on.
import { usdText } from "../measures/compute.ts";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { lokiYamlTexts, yamlKey } from "../util/yaml_key.ts";
import { SAFE_BUN_FLAGS } from "../runner/worker_proc.ts";
import { credArgs } from "../util/code_host.ts";
import { safeGit, treeSnapshot } from "../util/safe_git.ts"; import { rawHostId } from "../util/outbox.ts"; import { processStartTime } from "../util/run_pid.ts";
import { addressRoot, followPr, isLokiPrBranch, type GhClient, seenFileIn, watchDir } from "../util/pr_lessons.ts";
import { holderLive, listRuns, recordDir, repoId, withMirrorLock } from "../util/repo_record.ts";
import { readEvents } from "../engine10/events.ts"; import { EXIT } from "../engine10/output.ts";
import { workRefOfRun } from "../util/work_record.ts";
import { deliverState } from "../ship/merge_policy.ts";
import { PR_LABELS } from "../engine10/stages/pr.ts";
import { classifyReceiptComment } from "../util/receipt_record.ts";

const USAGE = "usage: loki issues watch owner/repo [--label L] [--interval SECONDS] [--parallel K] [--limit N] [--dir DIR] [--draft] [--no-follow-up] [--once]\n";
const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, MARK = ".loki-watch-owned";
interface WatchArgs { slug: string; label: string; intervalS: number; parallel: number | null; limit: number | null; dir: string; draft: boolean; once: boolean; followUp: boolean }

/** Parsed arguments, or the reason they are refused. Defaults: label "loki", every 300 seconds, checkouts under LOKI_WATCH_DIR or ~/.loki/watch. */
export function parseWatchArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): WatchArgs | string {
  const a: WatchArgs = { slug: "", label: env["LOKI_WATCH_LABEL"] || "loki", intervalS: 300, parallel: null, limit: null, dir: watchDir(env), draft: false, once: false, followUp: true };
  const int = (v: string | undefined, min: number, max: number): number | null => { const n = Number(v); return v !== undefined && Number.isInteger(n) && n >= min && n <= max ? n : null; };
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!, val = (): string | undefined => args[++i];
    if (t === "--once") a.once = true;
    else if (t === "--draft") a.draft = true;
    else if (t === "--label") { const v = val(); if (!v || v.startsWith("-") || v.length > 100) return "--label needs a label name"; a.label = v; }
    else if (t === "--dir") { const v = val(); if (!v || v.startsWith("-")) return "--dir needs a directory"; a.dir = resolve(v); }
    else if (t === "--interval") { const n = int(val(), 30, 86400); if (n === null) return "--interval is a whole number of seconds, 30 to 86400"; a.intervalS = n; }
    else if (t === "--parallel") { const n = int(val(), 1, 16); if (n === null) return "--parallel is a whole number, 1 to 16"; a.parallel = n; }
    else if (t === "--limit") { const n = int(val(), 1, 1000); if (n === null) return "--limit is a whole number, 1 to 1000"; a.limit = n; }
    else if (t === "--no-follow-up") a.followUp = false;
    else if (t.startsWith("-")) return `unknown option ${t}`;
    else if (!a.slug && SLUG_RE.test(t)) a.slug = t;
    else return `not an owner/repo: ${t}`;
  }
  return a.slug ? a : "an owner/repo is required";
}

type Sh = (cmd: string, argv: string[], cwd?: string) => { code: number; out: string };
/** What a tool answered: its stdout, and only when it failed also its stderr, which says why. A hint or a notice a tool prints on stderr is never part of a value. */
export const answered = (r: { status: number | null; stdout?: string | null; stderr?: string | null }): { code: number; out: string } => ({ code: r.status ?? 1, out: (r.status === 0 ? r.stdout ?? "" : `${r.stdout ?? ""}${r.stderr ?? ""}`).trim() });
const sh: Sh = (cmd, argv, cwd) => answered(spawnSync(cmd, argv, { cwd, encoding: "utf8", timeout: 600_000, stdio: ["ignore", "pipe", "pipe"] }));

/** Makes the service's own checkout current: clones it once (marking the directory), then on every pass fetches and puts the default branch exactly at
 *  the remote's. A directory without this command's mark is never reset. Returns the checkout path, or the reason it could not be prepared. */
function prepareCheckout(a: Pick<WatchArgs, "slug" | "dir">, run: Sh = sh): { ok: true; dir: string } | { ok: false; error: string } {
  const dir = join(a.dir, a.slug.replace("/", "__"));
  if (!existsSync(dir)) {
    mkdirSync(a.dir, { recursive: true, mode: 0o700 });
    const c = run("gh", ["repo", "clone", a.slug, dir]); if (c.code !== 0) return { ok: false, error: `could not clone ${a.slug}: ${c.out.slice(-300)}` };
    writeFileSync(join(dir, ".git", MARK), `${a.slug}\n`, { mode: 0o600 });
  }
  let owner = ""; try { owner = readFileSync(join(dir, ".git", MARK), "utf8").trim(); } catch { /* not ours */ }
  if (owner !== a.slug) return { ok: false, error: `${dir} was not created by loki issues watch for ${a.slug}; it is left alone. Pass --dir with an empty directory` };
  const f = run("git", ["-C", dir, "fetch", "--prune", "origin"]); if (f.code !== 0) return { ok: false, error: `git fetch failed: ${f.out.slice(-300)}` };
  const head = run("git", ["-C", dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]), branch = head.code === 0 && head.out.startsWith("origin/") ? head.out.slice("origin/".length) : "main";
  const co = run("git", ["-C", dir, "checkout", "-q", "-B", branch, `origin/${branch}`]); if (co.code !== 0) return { ok: false, error: `could not check out ${branch}: ${co.out.slice(-300)}` };
  run("git", ["-C", dir, "reset", "-q", "--hard", `origin/${branch}`]);
  return { ok: true, dir };
}

/** git with no terminal prompt (a credential that is missing fails, never waits) and, for github.com over https, gh's helper added AFTER the
 *  user's own helpers on the command line only (`gh auth git-credential`, what `gh repo clone` itself uses): nothing is written to any config
 *  file and no URL ever carries a credential. */
export const gitSh: Sh = (cmd, argv, cwd) =>
  answered(spawnSync(cmd, argv, { cwd, encoding: "utf8", timeout: 600_000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }));
export { credArgs };
const MIRROR_REFSPEC = "+refs/heads/*:refs/remotes/origin/*";

/** origin's default branch as this base sees it after a fetch: `remote set-head --auto` asks the remote, else the existing origin/HEAD, else main or
 *  master when exactly that remote branch exists. null: origin names no default branch this base can see. */
export function originDefault(gitDir: string, run: Sh = gitSh): { branch: string; sha: string } | null {
  run("git", ["-C", gitDir, "remote", "set-head", "origin", "--auto"]);
  const h = run("git", ["-C", gitDir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  const cands = h.code === 0 && h.out.startsWith("origin/") ? [h.out.slice("origin/".length)] : ["main", "master"];
  for (const b of cands) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/.test(b) || b.includes("..")) continue;
    const r = run("git", ["-C", gitDir, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}^{commit}`]);
    if (r.code === 0 && /^[0-9a-f]{40,64}$/.test(r.out)) return { branch: b, sha: r.out };
  }
  return null;
}

/** Plan 2026-12-09 section 5: the repository's Loki-owned bare base <record>/mirror.git, the base of every run started outside a checkout of its
 *  repository (it replaces prepareCheckout there; prepareCheckout stays the `issues watch` service checkout, and ~/.loki/checkouts is only read).
 *  Created once: `git init --bare` into a temp name, origin added with the heads-to-remotes refspec (NEVER --mirror: a mirror fetch maps refs/*
 *  with prune and would delete the loki/<run id> branches the worktrees use), .loki/ excluded for every worktree, then renamed into place. Fetched
 *  (with --prune, which with this refspec only ever prunes refs/remotes/origin/*) on every call. All of it under <record>/mirror.lock. */
export function ensureMirror(record: string, url: string, run: Sh = gitSh): { ok: true; mirror: string; branch: string; sha: string } | { ok: false; error: string } {
  const mirror = join(record, "mirror.git");
  return withMirrorLock(record, () => {
    if (!existsSync(mirror)) {
      const tmp = join(record, `mirror.git.tmp-${process.pid}-${randomBytes(3).toString("hex")}`);
      const steps: string[][] = [["init", "-q", "--bare", tmp], ["-C", tmp, "remote", "add", "origin", url], ["-C", tmp, "config", "remote.origin.fetch", MIRROR_REFSPEC]];
      for (const st of steps) { const r = run("git", st); if (r.code !== 0) { rmSync(tmp, { recursive: true, force: true }); return { ok: false as const, error: `could not create ${mirror}: ${r.out.slice(-300)}` }; } }
      try { mkdirSync(join(tmp, "info"), { recursive: true }); writeFileSync(join(tmp, "info", "exclude"), ".loki/\n", { flag: "a" }); renameSync(tmp, mirror); } catch (e) {
        rmSync(tmp, { recursive: true, force: true }); return { ok: false as const, error: `could not create ${mirror}: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    const spec = run("git", ["-C", mirror, "config", "--get-all", "remote.origin.fetch"]);
    if (spec.out.trim() !== MIRROR_REFSPEC) return { ok: false as const, error: `${mirror} does not fetch with ${MIRROR_REFSPEC} (it has ${JSON.stringify(spec.out.trim())}); Loki leaves it alone` };
    const f = run("git", [...credArgs(url), "-C", mirror, "fetch", "-q", "--prune", "origin"]);
    if (f.code !== 0) return { ok: false as const, error: `git fetch failed: ${f.out.slice(-300)}` };
    const d = originDefault(mirror, run);
    return d ? { ok: true as const, mirror, ...d } : { ok: false as const, error: `origin of ${mirror} names no default branch` };
  });
}

/** How many passes may try one issue before it is held back (LOKI_WATCH_ATTEMPTS, default 2). The pass goes on in an open Loki pull request
 *  unless nothing moved there since the last try; this stops the other case, an issue whose runs end with no pull request, from being rerun every interval. */
export const maxAttempts = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number(env["LOKI_WATCH_ATTEMPTS"]); return Number.isInteger(n) && n >= 1 && n <= 20 ? n : 2; };
const ledgerFile = (a: Pick<WatchArgs, "slug" | "dir">): string => join(a.dir, `${a.slug.replace("/", "__")}.attempts.json`);
function readAttempts(a: Pick<WatchArgs, "slug" | "dir">): Record<string, number> {
  try { const j = JSON.parse(readFileSync(ledgerFile(a), "utf8")) as unknown; return j && typeof j === "object" ? Object.fromEntries(Object.entries(j as Record<string, unknown>).filter(([k, v]) => /^\d+$/.test(k) && Number.isInteger(v)).map(([k, v]) => [k, v as number])) : {}; } catch { return {}; }
}
/** The open issues carrying the label right now (numbers only), or null when gh could not list them. */
export function labelled(a: Pick<WatchArgs, "slug" | "label">, run: Sh = sh): number[] | null {
  const r = run("gh", ["issue", "list", "--repo", a.slug, "--label", a.label, "--state", "open", "--json", "number", "--limit", "200"]); if (r.code !== 0) return null;
  try { const j = JSON.parse(r.out) as unknown; return Array.isArray(j) ? j.map((x) => (x as { number?: unknown }).number).filter((n): n is number => Number.isInteger(n)) : null; } catch { return null; }
}
/** The pass command: the same `loki issues run` a person types, non-interactive. */
export function passArgv(a: WatchArgs): string[] {
  return ["issues", "run", a.slug, "--label", a.label, "--yes", ...(a.parallel !== null ? ["--parallel", String(a.parallel)] : []), ...(a.limit !== null ? ["--limit", String(a.limit)] : []), ...(a.draft ? ["--draft"] : [])];
}

/** FOLLOW-UP: the label PR Steward puts on a pull request it watches. Loki steps aside there: two agents never push to one branch. */
export const STEWARD_LABEL = "claude-pr-steward-watching";
/** The label a person puts on a pull request to work on it themselves. Loki only reads this one: it never adds, removes or creates it. */
export const HANDS_OFF_LABEL = "loki-hands-off";
/** Every label Loki steps aside for. With more than one on a pull request, the first here is the one named. */
export const STEP_ASIDE = [STEWARD_LABEL, HANDS_OFF_LABEL] as const;
interface Aside { number: number; label: (typeof STEP_ASIDE)[number] }
const handsOffLine = (n: number): string => `#${n} carries the label ${HANDS_OFF_LABEL}: a person is working on it, Loki starts nothing there. Remove the label to give it back.`;
/** The line for a pull request a step-aside label is on, for what starts work there outside the watches; null when none is. */
export function asideLine(number: number, labels: readonly { name?: unknown }[] | null | undefined): string | null {
  const label = STEP_ASIDE.find((x) => labels?.some((l) => l?.name === x));
  return !label ? null : label === HANDS_OFF_LABEL ? handsOffLine(number) : `#${number} carries the label ${label}; PR Steward owns the fixes there, Loki steps aside`;
}
/** asideLine of the labels GitHub has on the pull request now, or why they could not be read. */
export function asideNow(slug: string, number: number, env: NodeJS.ProcessEnv): { line: string | null } | { why: string } {
  const r = answered(spawnSync("gh", ["pr", "view", String(number), "--repo", slug, "--json", "labels"], { env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] }));
  if (r.code !== 0) return { why: r.out.slice(-200) || `gh exit ${r.code}` };
  try { return { line: asideLine(number, (JSON.parse(r.out) as { labels?: { name?: unknown }[] }).labels) }; } catch { return { why: "gh printed no JSON" }; }
}
interface FollowPr { number: number; head: string; oid: string; print: string; base?: string /* the branch it goes into, as gh gave it */; unstamped?: string[] /* green labels on a head with no successful loki/receipt status */ }
/** The open Loki pull requests of the repository (head branch loki/<run id>, not from a fork), split into the ones to answer and the ones a
 *  step-aside label sets aside. `print` changes when the head, the conversation, the mergeable state or any check changes. Null when gh could not list them. */
export function followUpTargets(a: Pick<WatchArgs, "slug">, run: Sh = sh): { work: FollowPr[]; aside: Aside[] } | null {
  const r = run("gh", ["pr", "list", "--repo", a.slug, "--state", "open", "--limit", "100", "--json", FOLLOW_FIELDS]);
  if (r.code !== 0) return null;
  let rows: unknown; try { rows = JSON.parse(r.out); } catch { return null; }
  return Array.isArray(rows) ? followUpRows(rows) : null;
}
const FOLLOW_FIELDS = "number,headRefName,baseRefName,headRefOid,labels,isCrossRepository,updatedAt,mergeable,statusCheckRollup";
/** followUpTargets' split of pull request rows (gh's JSON), shared with the one-PR watch, which reads its row with gh pr view. */
function followUpRows(rows: readonly unknown[]): { work: FollowPr[]; aside: Aside[] } {
  const work: FollowPr[] = [], aside: Aside[] = [];
  for (const x of rows as Record<string, unknown>[]) {
    const n = x["number"], head = String(x["headRefName"] ?? ""), oid = String(x["headRefOid"] ?? "");
    if (!Number.isInteger(n) || x["isCrossRepository"] === true || !isLokiPrBranch(head) || !/^[0-9a-f]{40}$/.test(oid)) continue; // loki/e10-<run>, or a claim branch loki/issue-<n> (ADR-0007)
    const labels = Array.isArray(x["labels"]) ? (x["labels"] as { name?: unknown }[]).map((l) => String(l?.name ?? "")) : [];
    const label = STEP_ASIDE.find((l) => labels.includes(l));
    if (label) { aside.push({ number: n as number, label }); continue; }
    const checks = Array.isArray(x["statusCheckRollup"]) ? (x["statusCheckRollup"] as Record<string, unknown>[]).map((c) => `${String(c["name"] ?? c["context"] ?? "")}=${String(c["conclusion"] ?? c["state"] ?? c["status"] ?? "")}`).sort().join(";") : "";
    const stamped = Array.isArray(x["statusCheckRollup"]) && (x["statusCheckRollup"] as Record<string, unknown>[]).some((c) => c["context"] === "loki/receipt" && c["state"] === "SUCCESS");
    const green = stamped ? [] : labels.filter((l) => l === PR_LABELS.safe.name || l === "loki: safe to merge");
    work.push({ number: n as number, head, oid, ...(green.length ? { unstamped: green } : {}), ...(typeof x["baseRefName"] === "string" ? { base: x["baseRefName"] } : {}), print: createHash("sha256").update(`${oid}|${String(x["updatedAt"] ?? "")}|${String(x["mergeable"] ?? "")}|${checks}`).digest("hex") });
  }
  return { work, aside };
}
/** A green label speaks for the commit the receipt sealed. It is taken off, and only it, when the pull request's receipt comments name other commits than its head
 *  (this run's one Wall commit on the sealed one aside). With no receipt comment to read, nothing is known about the head and the label stays. */
export function dropStaleGreen(slug: string, p: FollowPr, say: (s: string) => void, run: Sh = sh): void {
  if (!p.unstamped) return;
  const c = run("gh", ["api", `repos/${slug}/issues/${p.number}/comments?per_page=100`, "--paginate", "--jq", '.[] | select(.body | contains("<!-- loki-receipt -->")) | .body | @json']);
  if (c.code !== 0) return;
  const receipts = c.out.split("\n").filter(Boolean).flatMap((l) => { try { const k = classifyReceiptComment(String(JSON.parse(l)), new Map()); return k.head ? [k] : []; } catch { return []; } });
  if (!receipts.length || receipts.some((k) => k.head === p.oid)) return;
  const at = run("gh", ["api", `repos/${slug}/commits/${p.oid}`]);
  if (at.code !== 0) return;
  try {
    const j = JSON.parse(at.out) as { commit?: { message?: unknown }; parents?: { sha?: unknown }[] }, said = String(j.commit?.message ?? "").split("\n");
    if (j.parents?.length === 1 && receipts.some((k) => k.head === j.parents![0]!.sha && said.includes(`Loki-Wall-Publish: ${k.runId}`))) return;
  } catch { return; }
  const r = run("gh", ["pr", "edit", String(p.number), "--repo", slug, ...p.unstamped.flatMap((l) => ["--remove-label", l.includes(",") ? `"${l}"` : l])]); // gh reads the value as a comma list
  say(r.code === 0 ? `#${p.number}: its head ${p.oid.slice(0, 12)} is not the commit its receipt is for, so the label "${p.unstamped.join('", "')}" was removed` : `#${p.number}: its head ${p.oid.slice(0, 12)} is not the commit its receipt is for, and its label could not be removed: ${r.out.slice(-200)}`);
}
/** STACK-BASE: a stacked pull request whose parent has merged goes into what the parent went into. GitHub does that itself only when the parent's branch is deleted. Only for a
 *  pull request whose body still holds Loki's own result mark and the base Loki opened it on, with that base unchanged; one whose base was ever changed, or whose
 *  branch was ever force-pushed, is a person's now. It changes the base and nothing else: no branch is pushed. Anything gh does not answer leaves it as it is. */
export function retargetStacked(slug: string, work: readonly FollowPr[], say: (s: string) => void, run: Sh = sh): void {
  const ask = (argv: string[]): unknown => { const r = run("gh", argv); if (r.code !== 0) return null; try { return JSON.parse(r.out); } catch { return null; } };
  for (const p of work) {
    if (!p.base?.startsWith("loki/")) continue;
    const to = landedIn(slug, p.base, ask);
    if (to === null) continue;
    const events = run("gh", ["api", "--paginate", `repos/${slug}/issues/${p.number}/timeline?per_page=100`, "--jq", ".[].event"]);
    if (events.code !== 0 || /^(?:base_ref_changed|automatic_base_change_succeeded|head_ref_force_pushed)$/m.test(events.out)) continue;
    const now = ask(["pr", "view", String(p.number), "--repo", slug, "--json", "state,baseRefName,body"]) as { state?: unknown; baseRefName?: unknown; body?: unknown } | null; // read last: GitHub or a person may have changed it since the list
    const body = String(now?.body ?? "");
    if (now?.state !== "OPEN" || now.baseRefName !== p.base || !/^<!-- loki-result e10-/m.test(body) || !body.includes(`\nStacked on \`${p.base}\`: `)) continue; // run_outputs.ts stackSection writes the line
    const r = run("gh", ["pr", "edit", String(p.number), "--repo", slug, "--base", to]);
    say(r.code === 0 ? `#${p.number} now goes into ${to}: ${p.base}, which it was stacked on, has merged` : `#${p.number} still goes into ${p.base}, which has merged: gh could not change its base to ${to}: ${r.out.slice(-200)}`);
  }
}
/** The branch outside loki/* that the work of a loki/* branch has reached. Null while a pull request on the way is not merged, so a base is changed once, never step by step. */
function landedIn(slug: string, from: string, ask: (argv: string[]) => unknown): string | null {
  const seen = new Set<string>();
  let at = from;
  while (at.startsWith("loki/")) {
    if (seen.has(at)) return null;
    seen.add(at);
    const rows = ask(["pr", "list", "--repo", slug, "--head", at, "--state", "all", "--limit", "20", "--json", "state,headRefName,baseRefName,isCrossRepository"]);
    const own = (Array.isArray(rows) ? rows as Record<string, unknown>[] : []).filter((x) => x["headRefName"] === at && x["isCrossRepository"] === false);
    const into = [...new Set(own.map((x) => String(x["baseRefName"] ?? "")))];
    if (into.length !== 1 || !into[0] || own.some((x) => x["state"] !== "MERGED")) return null;
    at = into[0];
  }
  return at;
}
/** The address command for one pull request: the same `loki address` a person types, posting unless `post` is false, with the list of comments already judged to ask for
 *  nothing kept outside the clone. */
export function addressArgv(a: Pick<WatchArgs, "slug">, n: number, seenFile: string, post = true, update = false): string[] { return ["address", `${a.slug}#${n}`, ...(post ? ["--post"] : []), ...(update ? ["--update"] : []), "--seen", seenFile]; }
/** The exit code `loki address` gives when nothing failed but a comment could not be judged this time (commands/verify_pr.ts runAddress). */
export const ADDRESS_AGAIN = 75;
/** Keep first, delete after: the address replies, every run directory and a bundle of every run branch with commits past the pull request head are
 *  copied beside the clones before a clone goes. True only when every piece was kept. A second try for one clone writes the same files again (the clone name
 *  is random). whole: not everything in the clone was pushed, so what it holds beyond the pull request head is kept as changes.patch too. */
async function keepAddressRecord(clone: string, startOid: string, side: string, whole = false): Promise<boolean> {
  let ok = true;
  try {
    mkdirSync(side, { recursive: true, mode: 0o700 });
    if (existsSync(join(clone, ".loki", "address"))) cpSync(join(clone, ".loki", "address"), join(side, "address"), { recursive: true, force: true });
    const runs = join(clone, ".loki", "runs");
    for (const d of existsSync(runs) ? readdirSync(runs, { withFileTypes: true }) : []) {
      if (!d.isDirectory() || !/^e10-[A-Za-z0-9-]+$/.test(d.name)) continue;
      cpSync(join(runs, d.name), join(side, "runs", d.name), { recursive: true, force: true });
      try { if (safeGit(clone, ["rev-list", "--count", `${startOid}..refs/heads/loki/${d.name}`]).trim() !== "0") safeGit(clone, ["bundle", "create", join(side, "runs", d.name, "branch.bundle"), `${startOid}..refs/heads/loki/${d.name}`]); } catch { /* no such branch, or nothing past the head: nothing to bundle */ }
    }
    if (whole) {
      const tree = treeSnapshot(clone);
      if (!tree) return false;
      (await import("./issues_run.ts")).keepPatch(clone, startOid, tree, join(side, "changes.patch"));
    }
  } catch { ok = false; }
  return ok;
}
/** Who works in a clone and the head it began at, beside the clone: the next pass tells a clone in use from one whose process died. */
type CloneMark = { host: string; pid: number; start: string; at: number; oid: string };
const markOf = (clone: string): string => `${clone}.json`;
const readMark = (clone: string): CloneMark | null => { try { return JSON.parse(readFileSync(markOf(clone), "utf8")) as CloneMark; } catch { return null; } };
/** A clone and the worktrees of its runs go, once what they hold is kept. False: something could not be kept, or a check still runs there; the next pass tries again. */
async function endClone(clone: string, oid: string, whole: boolean): Promise<boolean> {
  const side = join(dirname(clone), "kept", basename(clone));
  const left = (await import("./issues_run.ts")).endRunsOf(clone, oid, side);
  if (existsSync(join(clone, ".git")) && !(await keepAddressRecord(clone, oid, side, whole))) return false;
  if (left > 0) return false;
  rmSync(clone, { recursive: true, force: true }); rmSync(markOf(clone), { force: true });
  return true;
}
/** Ends the clones under `root` (of one pull request, or all) that nobody works in any more. Returns how many are still worked in. */
export async function endLeftClones(root: string, number?: number): Promise<number> {
  let live = 0;
  for (const d of existsSync(root) ? readdirSync(root) : []) {
    const n = /^pr-(\d+)-[0-9a-f]{8}$/.exec(d)?.[1], clone = join(root, d);
    if (n === undefined || (number !== undefined && Number(n) !== number)) continue;
    const m = readMark(clone);
    if (m && holderLive(m.host, m.pid, m.start, Date.now() - m.at > 86_400_000)) { live++; continue; }
    if (!m) try { if (Date.now() - statSync(clone).mtimeMs < 86_400_000) continue; } catch { continue; } // no mark: an older Loki, or a pass, may still work in it, so it waits a day
    let oid = m?.oid ?? "HEAD"; if (!m) try { oid = safeGit(clone, ["rev-parse", "@{upstream}"]).trim(); } catch { /* its own HEAD, then */ }
    try { await endClone(clone, oid, true); } catch { /* the next pass tries again */ }
  }
  return live;
}

/** Whenever the watch looks at a pull request, what became of it goes into the work record of the issue it answers (state, head, outcome, what is open on
 *  it), so a merged or closed pull request is known to the next start and the record never stays at "opened". Only for a pull request a run on this
 *  machine opened; anything else is left alone. Never throws. */
export async function noteFate(slug: string, number: number, env: NodeJS.ProcessEnv = process.env, gh?: GhClient): Promise<void> {
  try {
    const dir = recordDir(`github.com/${slug.toLowerCase()}`, env), url = `https://github.com/${slug}/pull/${number}`.toLowerCase();
    const run = existsSync(join(dir, "record.json")) ? listRuns(dir).findLast((p) => p.end?.pr_url?.toLowerCase() === url) : undefined;
    const id = run?.start.run_id, folder = id ? [join(dir, "runs", id), join(run!.start.path, ".loki", "runs", id)].find((d) => existsSync(join(d, "events.jsonl"))) : undefined;
    const ref = folder ? workRefOfRun(readEvents(join(folder, "events.jsonl"))) : null;
    if (ref) await followPr(dir, ref, gh);
  } catch { /* the watch goes on without it */ }
}

/** The service lists open pull requests only, so one that merged or closed simply leaves the list. Each number the service had answered that is no longer
 *  open is looked at once more and forgotten, so the work record learns how it ended. Returns those numbers. */
export async function noteEnded(slug: string, answered: Map<number, string>, open: readonly number[], note: typeof noteFate = noteFate): Promise<number[]> {
  const gone = [...answered.keys()].filter((n) => !open.includes(n));
  for (const n of gone) { await note(slug, n); answered.delete(n); }
  return gone;
}

/** FOLLOW-UP pass: one `loki address` per pull request in `work` whose state changed since it was last answered, each in a fresh clone at the
 *  pull request head (never the user's checkout). Shared by the repository service (`loki issues watch`, posting) and the one-PR watch
 *  (`loki address <ref> --watch`, posting only with --post). `lastPrint` and `tries` live with the caller, so a print is answered once. */
export interface FollowState { lastPrint: Map<number, string>; tries: Map<number, number>; say: (s: string) => void; ctl: { stopping: boolean; child: ReturnType<typeof spawn> | null; wake?: (() => void) | undefined }; out?: 1 | 2 /* where the address run prints (default stdout) */; follows?: boolean /* the start goes on with the check of the whole pull request */; update?: boolean /* only bring the branch up to date with its target */; ran?: boolean /* set by the pass: an address run was started */; env?: NodeJS.ProcessEnv /* what the address run is given (default: this process's) */ }
/** Stops an address run now, with the Loki run it waits for: it leads a process group of its own, so nothing of it goes on working (and spending) alone. */
export const stopPass = (c: ReturnType<typeof spawn> | null): void => { if (!c?.pid) return; try { process.kill(-c.pid, "SIGTERM"); } catch { c.kill("SIGTERM"); } };
/** cli.ts ends the process at once on a signal unless the command says that it ends itself; returns what was set before. */
const ownStop = (on: boolean): boolean => { const g = globalThis as Record<symbol, unknown>, k = Symbol.for("loki.ownsStopSignals"), was = g[k] === true; g[k] = on; return was; };
const groupGone = async (pid: number, ms = 20_000): Promise<void> => { for (let t = 0; t < ms; t += 100) { try { process.kill(-pid, 0); } catch { return; } await new Promise((r) => setTimeout(r, 100)); } };
/** The change id of the work that owns a pull request on loki/<run id>: what that run recorded, from its record's copy, else its run id (a task in words records that).
 *  The address run carries it, so the Hub counts it as an attempt of that work and not as new work. */
function owningChange(dir: string, head: string): string {
  const run = head.replace(/^loki\//, "");
  try {
    const set = readEvents(join(recordDir(repoId(dir).key), "runs", run, "events.jsonl")).find((e) => e.type === "run.started")?.data["change_id"];
    if (typeof set === "string" && set) return set;
  } catch { /* no record of it on this computer */ }
  return run;
}
export async function followUpPass(a: Pick<WatchArgs, "slug" | "dir">, work: readonly FollowPr[], st: FollowState, post: boolean, root: string = addressRoot(a.slug, a.dir, false)): Promise<number | null> {
  const { lastPrint, tries, say, ctl } = st;
  let worst: number | null = null; // the first failed address exit of the pass, else ADDRESS_AGAIN if one asked for that (a clone that could not be made counts as 1), 0 when all answered, null when none ran
  for (const p of work) {
    if (ctl.stopping) break;
    if (await endLeftClones(root, p.number)) { say(`follow-up #${p.number} skipped: an earlier answer to it is still being worked on`); continue; }
    if (lastPrint.get(p.number) === p.print) continue; // nothing changed since Loki last looked
    if (post) dropStaleGreen(a.slug, p, say);
    await noteFate(a.slug, p.number);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const clone = join(root, `pr-${p.number}-${randomBytes(4).toString("hex")}`);
    const c = sh("gh", ["repo", "clone", a.slug, clone, "--", "--quiet", "--depth", "50", "--single-branch", "--branch", p.head]);
    let at = ""; try { at = c.code === 0 ? safeGit(clone, ["rev-parse", "HEAD"]).trim() : ""; } catch { at = ""; }
    if (at !== p.oid) { say(`follow-up #${p.number} skipped: ${c.code !== 0 ? `could not clone ${p.head}: ${c.out.slice(-200)}` : "the pull request head moved"}`); rmSync(clone, { recursive: true, force: true }); if (!worst || worst === ADDRESS_AGAIN) worst = 1; continue; }
    const code = await new Promise<number>((done) => {
      const child = ctl.child = spawn(process.argv[0]!, [...SAFE_BUN_FLAGS, process.argv[1]!, ...addressArgv(a, p.number, seenFileIn(root, p.number), post, st.update), ...(st.follows ? ["--check-follows"] : [])], { cwd: clone, detached: true, stdio: ["ignore", st.out ?? 1, 2], env: { ...(st.env ?? process.env), LOKI_NONINTERACTIVE: "1", LOKI_CHANGE_ID: owningChange(a.dir, p.head) } });
      st.ran = true;
      if (child.pid) try { writeFileSync(markOf(clone), JSON.stringify({ host: rawHostId(), pid: child.pid, start: processStartTime(child.pid) ?? "", at: Date.now(), oid: p.oid } satisfies CloneMark), { mode: 0o600 }); } catch { /* the clone then counts as left */ }
      child.on("error", () => done(1)); child.on("exit", (x) => { const end = (): void => done(x ?? 1); if (ctl.stopping && child.pid) void groupGone(child.pid).then(end); else end(); });
    });
    ctl.child = null;
    let dirty = true; try { dirty = safeGit(clone, ["status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude).loki"]).trim() !== ""; } catch { dirty = true; }
    const side = join(root, "kept", basename(clone));
    const again = code === ADDRESS_AGAIN, failed = code !== 0 && !again, n = (failed || again ? (tries.get(p.number) ?? 0) + 1 : 0);
    let kept = false; try { kept = await endClone(clone, p.oid, failed || dirty); } catch { /* said below */ }
    if (!kept) say(`follow-up #${p.number}: ${clone} stays for now: what it holds could not be kept elsewhere yet, or a check still runs there; the next pass tries again`);
    else if (failed || dirty) say(`follow-up #${p.number}: what was not pushed is kept under ${side}`);
    if (n === 0 || n >= maxAttempts()) { lastPrint.set(p.number, p.print); tries.delete(p.number); } // answered, or tried as often as an issue is: not looked at again until its state changes
    else tries.set(p.number, n);
    if (!worst || (worst === ADDRESS_AGAIN && code)) worst = code; // a real failure is not hidden behind an earlier "look again"
    say(`follow-up #${p.number} ended with exit ${code}${again ? " (a comment could not be judged; it is looked at again next pass)" : ""}${!post && kept ? `; nothing pushed or posted, the replies and run records are under ${side}` : ""}`);
  }
  return worst;
}

export async function runIssuesWatch(args: readonly string[]): Promise<number> {
  const a = parseWatchArgs(args);
  if (typeof a === "string") { process.stderr.write(`loki issues watch: ${a}\n${USAGE}`); return 2; }
  const say = (s: string): void => void process.stdout.write(`loki watch ${new Date().toISOString().slice(0, 19)}Z ${a.slug}: ${s}\n`);
  let wake: (() => void) | null = null, child: ReturnType<typeof spawn> | null = null;
  const ctl: FollowState["ctl"] = { stopping: false, child: null };
  const stop = (sig: NodeJS.Signals): void => { if (ctl.stopping) return; ctl.stopping = true; say(`${sig} received, finishing`); child ? child.kill("SIGINT") : stopPass(ctl.child); wake?.(); };
  ownStop(true); process.on("SIGTERM", () => stop("SIGTERM")); process.on("SIGINT", () => stop("SIGINT"));
  const mark = a.followUp && !a.once ? serviceMark(a.slug) : null; // a start on this machine then leaves this repository's pull requests to this watch
  if (mark) try { mkdirSync(dirname(mark), { recursive: true, mode: 0o700 }); writeFileSync(mark, `${process.pid}\n`, { mode: 0o600 }); } catch { /* a start may then follow too: one address run per clone still holds */ }
  // In a container the only credential is GH_TOKEN: LOKI_WATCH_SETUP_GIT=1 (set by the deploy manifests, never by default, since it writes the user's
  // git configuration) makes git use gh for https pushes, so the pull request branch can be pushed.
  if (process.env["LOKI_WATCH_SETUP_GIT"] === "1") { const g = sh("gh", ["auth", "setup-git"]); if (g.code !== 0) say(`gh auth setup-git failed: ${g.out.slice(-200)}`); }
  say(`watching for open issues labelled "${a.label}" every ${a.intervalS}s (checkouts under ${a.dir})`);
  say(`board: waiting https://github.com/${a.slug}/issues?q=${encodeURIComponent(`is:issue is:open label:"${a.label}"`)} | checks passed, please review https://github.com/${a.slug}/pulls?q=${encodeURIComponent('is:pr is:open label:"loki: checks passed, please review","loki: safe to merge"')} | needs you https://github.com/${a.slug}/pulls?q=${encodeURIComponent('is:pr is:open label:"loki: needs you"')}`);
  const lastPrint = new Map<number, string>(), tries = new Map<number, number>(); // FOLLOW-UP: the state each pull request had when it was last answered, and how often its address failed since; in memory only, so a restart looks at each once more
  let saidDelivers = false;
  const saidHandsOff = new Set<number>(); // said once while the label stays
  let status = 0; // --once: the exit says whether the one pass worked; the standing watch only says it and tries again
  for (let pass = 1; !ctl.stopping; pass++) {
    const co = prepareCheckout(a);
    if (!co.ok) { say(`pass ${pass} skipped: ${co.error}`); status = 1; }
    else {
      const tries = readAttempts(a), cap = maxAttempts(), heldNow = Object.keys(tries).filter((k) => tries[k]! >= cap), open = labelled(a) ?? [];
      const trying = open.filter((n) => !heldNow.includes(String(n)));
      if (heldNow.length) say(`holding back ${heldNow.map((n) => `#${n}`).join(", ")} (tried ${cap} time${cap === 1 ? "" : "s"}; delete ${ledgerFile(a)} to try again)`);
      const code = await new Promise<number>((done) => {
        child = spawn(process.argv[0]!, [...SAFE_BUN_FLAGS, process.argv[1]!, ...passArgv(a)], { cwd: co.dir, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, LOKI_NONINTERACTIVE: "1", LOKI_ISSUES_SKIP: heldNow.join(",") } });
        child.on("error", () => done(1)); child.on("exit", (c) => done(c ?? 1));
      });
      child = null; say(`pass ${pass} ended with exit ${code}`); status ||= code;
      if (trying.length) { for (const n of trying) tries[String(n)] = (tries[String(n)] ?? 0) + 1; try { writeFileSync(ledgerFile(a), JSON.stringify(tries) + "\n", { mode: 0o600 }); } catch { /* the next pass counts again */ } }
    }
    const delivers = deliverState(join(a.dir, a.slug.replace("/", "__"))).on; // one actor per pull request
    if (delivers && !saidDelivers) say("Loki delivers this repository, so its pull requests are answered there.");
    saidDelivers = delivers;
    if (a.followUp && !delivers && !ctl.stopping) { // FOLLOW-UP: one `loki address --post` per open Loki pull request whose state changed, each in a fresh clone at the pull request head
      const t = followUpTargets(a);
      if (t === null) { say("follow-up skipped: gh could not list the open pull requests"); status ||= 1; }
      else {
        const steward = t.aside.filter((x) => x.label === STEWARD_LABEL), handsOff = t.aside.filter((x) => x.label === HANDS_OFF_LABEL).map((x) => x.number);
        if (steward.length) say(`follow-up: ${steward.map((x) => `#${x.number}`).join(", ")} carry the label ${STEWARD_LABEL}; PR Steward owns the fixes there, Loki steps aside`);
        for (const n of saidHandsOff) if (!handsOff.includes(n)) saidHandsOff.delete(n);
        for (const n of handsOff) if (!saidHandsOff.has(n)) { saidHandsOff.add(n); say(handsOffLine(n)); }
        for (const x of t.aside) if (lastPrint.has(x.number)) lastPrint.set(x.number, ""); // no print is empty: the pass after the label is gone looks again, and an end while aside is still noted
        for (const n of await noteEnded(a.slug, lastPrint, [...t.work.map((p) => p.number), ...t.aside.map((x) => x.number)])) tries.delete(n);
        retargetStacked(a.slug, t.work, say);
        const r = await followUpPass(a, t.work, { lastPrint, tries, say, ctl }, true);
        if (r !== null && r !== 0 && r !== ADDRESS_AGAIN) status ||= 1;
      }
    }
    if (a.once || ctl.stopping) break;
    await new Promise<void>((res) => { const t = setTimeout(res, a.intervalS * 1000); wake = () => { clearTimeout(t); res(); }; });
    wake = null;
  }
  if (mark) rmSync(mark, { force: true });
  say("stopped");
  return a.once && !ctl.stopping ? status : 0;
}

/** ONE-PR WATCH: `loki address <owner/repo#N> --watch [--post] [--update] [--interval S] [--once] [--dir DIR]`. The follow-up pass of the service above, for one
 *  pull request, from any folder: each pass reads that pull request with gh pr view and, when its head, conversation, checks or mergeable state changed,
 *  runs `loki address` in a fresh clone at its head (never the user's checkout). Posts only with --post. Ends when the pull request is merged or closed
 *  (its own state, read every pass), after 7 days, on SIGINT or SIGTERM, or after one pass with --once. Steps aside while a step-aside label is on it. */
interface PrWatchArgs { slug: string; number: number; post: boolean; update?: boolean; intervalS: number; once: boolean; dir: string }
const PR_WATCH_DAYS = 7;
export function parsePrWatchArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): PrWatchArgs | string {
  const a: PrWatchArgs = { slug: "", number: 0, post: false, intervalS: 300, once: false, dir: watchDir(env) };
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === "--watch") continue;
    if (t === "--post") a.post = true;
    else if (t === "--update") a.update = true;
    else if (t === "--once") a.once = true;
    else if (t === "--interval") { const v = args[++i], n = Number(v); if (v === undefined || !Number.isInteger(n) || n < 30 || n > 86400) return "--interval is a whole number of seconds, 30 to 86400"; a.intervalS = n; }
    else if (t === "--dir") { const v = args[++i]; if (!v || v.startsWith("-")) return "--dir needs a directory"; a.dir = resolve(v); }
    else if (t.startsWith("-")) return `unknown option ${t}`;
    else if (a.slug) return `one pull request only: ${t}`;
    else {
      const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*)$/.exec(t) ?? /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/.exec(t);
      if (!m) return `not an owner/repo#N or a github.com pull request URL: ${t}`;
      a.slug = m[1]!; a.number = Number(m[2]);
    }
  }
  if (a.update && !a.once) return "--update looks at the pull request once; add --once";
  return a.slug ? a : "an owner/repo#N is required";
}
/** One pass's reading of the pull request: ended (merged or closed), not one Loki answers, set aside by a label, its follow-up target, or unreadable. */
export function prWatchView(a: Pick<PrWatchArgs, "slug" | "number">, run: Sh = sh): { kind: "ended"; state: string } | { kind: "refused"; why: string } | { kind: "aside"; label: Aside["label"] } | { kind: "work"; pr: FollowPr } | { kind: "unreadable"; why: string } {
  const r = run("gh", ["pr", "view", String(a.number), "--repo", a.slug, "--json", `state,${FOLLOW_FIELDS}`]);
  if (r.code !== 0) return { kind: "unreadable", why: r.out.slice(-200) || `gh exit ${r.code}` };
  let row: Record<string, unknown>; try { row = JSON.parse(r.out) as Record<string, unknown>; } catch { return { kind: "unreadable", why: "gh printed no JSON" }; }
  const state = String(row?.["state"] ?? "");
  if (state === "MERGED" || state === "CLOSED") return { kind: "ended", state: state.toLowerCase() };
  if (state !== "OPEN" || row["number"] !== a.number) return { kind: "unreadable", why: `unexpected state '${state.slice(0, 20)}'` };
  const t = followUpRows([row]);
  const aside = t.aside.find((x) => x.number === a.number);
  if (aside) return { kind: "aside", label: aside.label };
  const pr = t.work.find((w) => w.number === a.number);
  return pr ? { kind: "work", pr } : { kind: "refused", why: `${a.slug}#${a.number} is not a pull request Loki opened from this repository (head branch loki/<run id>, not a fork); loki address answers only those` };
}
/** What the one-PR watch loop touches, injected in tests: the pull request read, the follow-up pass, the wait, the clock. */
interface PrWatchDeps { view: typeof prWatchView; pass: typeof followUpPass; sleep: (ms: number, ctl: FollowState["ctl"]) => Promise<void>; note: typeof noteFate; now: () => number; say: (s: string) => void; err: (s: string) => void; out?: 1 | 2; follows?: boolean; env?: NodeJS.ProcessEnv; intro?: string /* a start follows its own pull request: said once it was read and can be followed, in place of the watch's first line */ }
/** --once was stopped before its pass ended: what the start of an issue says and ends with. */
export const PASS_STOPPED = EXIT.CANCELLED;
/** The one-PR watch's own clone root, apart from the service's (`<slug>.address`), so neither ever deletes a clone the other is running in. */
export const prWatchRoot = (a: Pick<PrWatchArgs, "slug" | "dir">): string => addressRoot(a.slug, a.dir, true);
/** One watch per pull request: a pid file in the watch root. Returns a release function, or the pid of a live watch that holds it. */
export function lockPrWatch(root: string, n: number, pid: number = process.pid): (() => void) | number {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const f = join(root, `pr-${n}.watch.pid`);
  let held = 0; try { held = Number(readFileSync(f, "utf8").trim()); } catch { held = 0; }
  if (Number.isInteger(held) && held > 0 && held !== pid) { try { process.kill(held, 0); return held; } catch { /* that watch is gone: take the lock */ } }
  writeFileSync(f, `${pid}\n`, { mode: 0o600 });
  return () => { try { if (readFileSync(f, "utf8").trim() === String(pid)) rmSync(f, { force: true }); } catch { /* already gone */ } };
}
/** The loop. Exit 0 when the pull request ended or the watch ran its course; 2 for bad arguments, a pull request Loki does not answer, or another
 *  live watch on it; 1 when the pull request was never readable (a wrong number, repository or gh sign-in fails at once instead of for 7 days), and
 *  with --once when its one pass could not read the pull request or an address run failed. */
export async function runPrWatch(args: readonly string[], inject: Partial<PrWatchDeps> = {}): Promise<number> {
  const a = parsePrWatchArgs(args, inject.env ?? process.env);
  const errOut = inject.err ?? ((s: string) => void process.stderr.write(s));
  if (typeof a === "string") { errOut(`loki address --watch: ${a}\n`); return 2; }
  const ref = `${a.slug}#${a.number}`;
  const d: PrWatchDeps = { view: prWatchView, pass: followUpPass, note: noteFate, now: Date.now, err: errOut,
    say: (s) => void process.stdout.write(`loki address ${new Date().toISOString().slice(0, 19)}Z ${ref}: ${s}\n`),
    sleep: (ms, c) => new Promise<void>((res) => { const t = setTimeout(res, ms); c.wake = () => { clearTimeout(t); res(); }; }), ...inject };
  const ctl: FollowState["ctl"] = { stopping: false, child: null }, root = prWatchRoot(a);
  const lock = lockPrWatch(root, a.number);
  if (typeof lock === "number") { d.err(`loki address --watch: another watch (pid ${lock}) already follows ${ref}\n`); return 2; }
  const stop = (sig: NodeJS.Signals): void => { if (ctl.stopping) return; ctl.stopping = true; stopPass(ctl.child); ctl.wake?.(); d.say(`${sig} received, finishing`); }; // the run first: on a closed terminal the line itself can fail
  const onTerm = (): void => stop("SIGTERM"), onInt = (): void => stop("SIGINT"), onHup = (): void => stop("SIGHUP");
  const was = ownStop(true); process.on("SIGTERM", onTerm); process.on("SIGINT", onInt);
  if (d.intro) process.on("SIGHUP", onHup); // following a start: the terminal was closed, and a fix run (a process group of its own) would go on and spend with nobody there. Never for `--watch`, which nohup may keep
  const until = d.now() + PR_WATCH_DAYS * 86_400_000, lastPrint = new Map<number, string>(), tries = new Map<number, number>();
  if (!a.once && !d.intro) d.say(`watching every ${a.intervalS}s for up to ${PR_WATCH_DAYS} days, ${a.post ? "pushing verified fixes and posting replies" : "nothing pushed or posted (add --post to publish)"}; clones under ${root}`);
  let code = 0, readOnce = false, saidHandsOff = false;
  try {
    for (let pass = 1; !ctl.stopping; pass++) {
      const v = d.view(a);
      if (v.kind === "ended") { await d.note(a.slug, a.number); d.say(`the pull request is ${v.state}; the watch ends`); break; }
      if (v.kind === "refused") { d.err(`${d.intro ? "loki: not followed" : "loki address --watch"}: ${v.why}\n`); code = 2; break; }
      if (v.kind === "unreadable") {
        if (!readOnce) { d.err(`${d.intro ? "loki: not followed" : "loki address --watch"}: could not read ${ref}: ${v.why}\n`); code = 1; break; }
        d.say(`pass ${pass}: could not read the pull request (${v.why}); trying again next pass`); if (a.once) code = 1;
      } else {
        if (d.intro && !readOnce) process.stdout.write(`${d.intro}\n`);
        readOnce = true;
        if (v.kind !== "aside" || v.label !== HANDS_OFF_LABEL) saidHandsOff = false;
        if (v.kind === "aside") {
          lastPrint.delete(a.number); // the pass after the label is gone reads the pull request as it then stands
          if (v.label === STEWARD_LABEL) d.say(`carries the label ${STEWARD_LABEL}; PR Steward owns the fixes there, Loki steps aside`);
          else if (!saidHandsOff) { saidHandsOff = true; d.say(handsOffLine(a.number)); }
        } else if (lastPrint.get(a.number) === v.pr.print) d.say(`pass ${pass}: nothing changed since Loki last looked`);
        else { const r = await d.pass(a, [v.pr], { lastPrint, tries, say: d.say, ctl, ...(d.out ? { out: d.out } : {}), ...(d.follows ? { follows: true } : {}), ...(a.update ? { update: true } : {}), ...(d.env ? { env: d.env } : {}) }, a.post, root); if (a.once && r !== null && r !== 0 && r !== ADDRESS_AGAIN) code = 1; }
      }
      if (a.once || ctl.stopping) break;
      if (d.now() >= until) { d.say(`${PR_WATCH_DAYS} days passed; the watch ends (run it again to keep watching)`); break; }
      await d.sleep(Math.min(a.intervalS * 1000, Math.max(0, until - d.now())), ctl);
      ctl.wake = undefined;
    }
  } finally { lock(); process.off("SIGTERM", onTerm); process.off("SIGINT", onInt); process.off("SIGHUP", onHup); ownStop(was); }
  if (a.once) return ctl.stopping ? PASS_STOPPED : code;
  d.say("stopped");
  return code;
}

// ---------- FOLLOW AFTER START: a pull request `loki start` opened at a person's terminal goes on being watched by the one-PR watch above ----------
/** Set by the start that decides about following, and inherited by the runs it starts: a file each writes its pull request into, or NOBODY. */
export const OPENED_PRS_ENV = "LOKI_OPENED_PRS_FILE";
const NOBODY = "/dev/null";
export const followsAfter = (env: NodeJS.ProcessEnv = process.env): boolean => (env[OPENED_PRS_ENV] || NOBODY) !== NOBODY;
export function noteOpenedPr(url: string | null, env: NodeJS.ProcessEnv = process.env): void {
  if (url && followsAfter(env)) try { appendFileSync(env[OPENED_PRS_ENV]!, `${url}\n`, { mode: 0o600 }); } catch { /* not followed; the hand-off names the command */ }
}
const serviceMark = (slug: string, env: NodeJS.ProcessEnv = process.env): string => join(watchDir(env), `${slug.toLowerCase().replace("/", "__")}.watch.pid`);
const liveMark = (file: string): boolean => { try { const pid = Number(readFileSync(file, "utf8").trim()); if (!Number.isInteger(pid) || pid <= 0) return false; process.kill(pid, 0); return true; } catch { return false; } };
/** Whether a person typed this very command and waits for it: this process leads the group that holds the terminal. A command a script, make, npm or a git hook
 *  runs is in its caller's group, and one started with & does not hold the terminal, so neither is kept for days. When it cannot be read, the answer is no. */
export function typedHere(pid: number = process.pid): boolean {
  let at: string[] = [];
  try { at = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" "); at = [at[2]!, at[5]!]; } catch { at = (spawnSync("ps", ["-o", "pgid=,tpgid=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 }).stdout ?? "").trim().split(/\s+/); }
  return at.length === 2 && at.every((x) => x === String(pid));
}
interface StartFollow { args: string[] /* without --no-follow */; after: (code: number) => Promise<void> /* once the start has said and recorded everything; never changes its exit code */ }
interface StartFollowDeps { tty?: boolean; cwd?: string; watch?: typeof runPrWatch; say?: (s: string) => void }
const delivers = (dir: string, env: NodeJS.ProcessEnv): boolean => { try { return deliverState(dir, env).on; } catch { return false; } };
/** Decided before the start runs, from the person's own environment: the run's later settings never reach the watch. */
export function followStart(args: readonly string[], env: NodeJS.ProcessEnv = process.env, inject: StartFollowDeps = {}): StartFollow {
  const end = args.indexOf("--"), opts = end < 0 ? args : args.slice(0, end);
  const none: StartFollow = { args: args.filter((a, i) => a !== "--no-follow" || (end >= 0 && i > end)), after: async () => {} };
  const tty = inject.tty ?? (process.stdin.isTTY === true && process.stdout.isTTY === true && typedHere());
  if (env[OPENED_PRS_ENV] || !tty || ["CI", "LOKI_NONINTERACTIVE", "LOKI_STARTED_BY", "LOKI_E10_STAGE", "LOKI_UNIT_ID"].some((k) => env[k])) return none;
  const value = (...names: string[]): string | undefined => { for (const [i, a] of opts.entries()) for (const n of names) { if (a === n) return opts[i + 1]; if (a.startsWith(`${n}=`)) return a.slice(n.length + 1); } return undefined; };
  let top = inject.cwd ?? process.cwd(); try { top = safeGit(top, ["rev-parse", "--show-toplevel"]).trim(); } catch { /* not a checkout */ }
  const off = opts.some((a) => ["--no-follow", "--no-pr", "--json", "--detach", "-d", "--dry-run", "--help", "-h", "--deploy", "--workspace", "--spec-first"].includes(a.split("=")[0]!))
    || lokiYamlTexts(top).some((t) => /^(false|no|off)$/i.test(yamlKey(t, "pr", "follow") ?? "")) || delivers(top, env);
  if (off) { env[OPENED_PRS_ENV] = NOBODY; return none; }
  const mine: NodeJS.ProcessEnv = { ...env }; delete mine["LOKI_ISOLATED_WORKTREE"]; delete mine["LOKI_KEEP_RUN_BRANCH"]; delete mine["LOKI_DIR"]; delete mine["LOKI_FOLLOWED_FROM"]; // a fix run works and records in a clone of its own
  for (const [key, v] of [["LOKI_BUDGET_LIMIT", value("--max-cost", "--budget-limit", "--budget")], ["LOKI_PROVIDER", value("--provider")], ["LOKI_ISOLATION", value("--isolation")]] as const) if (v) mine[key] = v;
  const file = join(tmpdir(), `loki-opened-prs-${process.pid}-${randomBytes(4).toString("hex")}`), say = inject.say ?? ((s: string) => void process.stdout.write(`${s}\n`));
  env[OPENED_PRS_ENV] = file;
  return { args: none.args, after: async (code) => {
    let urls: string[] = []; try { urls = [...new Set(readFileSync(file, "utf8").split("\n"))]; } catch { /* no pull request was opened */ }
    rmSync(file, { force: true }); delete env[OPENED_PRS_ENV];
    if (code === 130 || code === 143 || code === EXIT.BUDGET_STOP) return; // stopped by the person or by their spend line: nothing more is started
    const prs = urls.flatMap((u) => { const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/.exec(u); return m ? [{ url: u, slug: m[1]!, number: Number(m[2]) }] : []; });
    if (!prs.length) return;
    const cap = (await import("../e10ext/budget_cap.ts")).parseCapUsd(mine["LOKI_BUDGET_LIMIT"]), money = `which costs money${cap ? ` (each run has its own limit of ${usdText(Number(cap))})` : ""}`;
    let turn: Promise<unknown> = Promise.resolve(); // one fix run at a time, however many pull requests this start opened
    const pass: typeof followUpPass = (...x) => { const next = turn.then(() => followUpPass(...x)); turn = next.catch(() => {}); return next; };
    const was = ownStop(true); // Ctrl-C ends the watch, and the process then ends with the start's own exit code
    try {
      await Promise.all(prs.map(async ({ url, slug, number }) => { try {
        const root = prWatchRoot({ slug, dir: watchDir(mine) }), free = lockPrWatch(root, number);
        if (typeof free === "number" || liveMark(serviceMark(slug, mine))) { if (typeof free !== "number") free(); return say(`loki: a watch on this machine already covers ${url}`); }
        free();
        await (inject.watch ?? runPrWatch)([`${slug}#${number}`, "--post"], { env: mine, pass, intro: `loki: following ${url} for up to ${PR_WATCH_DAYS} days; a failed check, a review comment or a conflict can start another Loki run, ${money}. Ctrl-C stops it; --no-follow or pr.follow: false in loki.yaml turns it off; to work on it yourself, add the label ${HANDS_OFF_LABEL}` });
      } catch (e) { say(`loki: stopped following ${url}: ${e instanceof Error ? e.message : String(e)}`); } }));
    } finally { ownStop(was); }
  } };
}
