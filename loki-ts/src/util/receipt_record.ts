// ADR-0007 section 2: the run record on the forge. One receipt comment per run on its pull request (receipt_surface.ts renders it), the
// loki.yaml switches that govern it (receipts.pr_comment, receipts.trusted_keys), the pure trust check of a receipt comment,
// and `loki runs --remote`, which rebuilds the machine record cache (repo_record.ts runs.jsonl) from the forge. New file: no existing module
// owns trust classification of a forge-held receipt or the remote run index; receipt_surface.ts owns rendering and posting only.
import { execFile, spawnSync } from "node:child_process";
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { labelWords } from "../engine10/output.ts";
import { receiptUsd } from "../providers/provider_cost.ts";
import { currentLabel } from "../engine10/types.ts";
import { checkAttestation, computeReceiptHash, verifyEnvelopeWith } from "../engine10/verify_cmd.ts";
import { isEnvelope, outcomeOf, type DsseEnvelope } from "../features/receipt_dsse.ts";
import { kidOf, parseOnce } from "./receipt_signer.ts";
import { slugOnHost } from "./code_host.ts";
import { passportsIn, runIdOfComment } from "./receipt_surface.ts";
import { lokiYamlTexts, yamlKey, yamlList } from "./yaml_key.ts";
import { stripInvisible } from "./redact.ts";
import { safeGit } from "./safe_git.ts";
import { gradeOf, RESULT_SAY, resultOf, settledOf, stayedOf } from "../measures/kept.ts";
import { filesAtRef, readRef } from "../e10ext/knowledge_facts.ts";
import { closedFindings, type Defect, findingKey, openFindings, readVerdict } from "./label_gate.ts";

/** The word a run record holds is of its day: the receipt is read again under today's rule, and a proven word with no receipt to read is not repeated. */
export function labelToday(stored: string, receipt: unknown): string {
  if (!["VERIFIED", "TESTED", "ALREADY_SATISFIED"].includes(stored)) return stored;
  if (!receipt) return "UNCHECKED";
  const today = stored === "VERIFIED" ? readVerdict(receipt) : null;
  return today && today.why !== null ? currentLabel(today.verdict) : stored;
}


const boolOf = (v: string | null): boolean | null => (v === null ? null : /^(true|yes|on)$/i.test(v) ? true : /^(false|no|off)$/i.test(v) ? false : null);
/** The loki.yaml then loki.yml texts that govern a run: read at readRef of the run's base commit (its merge base with the default branch when origin/HEAD
 *  exists, else the base itself: the same commit the instruction files are read from, e10ext/knowledge_facts.ts), so the run's own agent cannot switch a setting off by editing the file; the working tree only when there is no base
 *  commit (none given, or not a commit of this repository). A file absent at the base is absent: the default applies. */
export function lokiYamlTextsAt(repoDir: string, baseSha?: string | null): string[] {
  const ref = baseSha ? readRef(repoDir, baseSha) : null;
  if (!ref) return lokiYamlTexts(repoDir);
  const at = filesAtRef(repoDir, ref, ["loki.yaml", "loki.yml"]);
  return ["loki.yaml", "loki.yml"].flatMap((n) => at.filter((f) => f.path === n).map((f) => f.text));
}
/** First loki.yaml (then loki.yml) that sets the key wins; absent or unreadable gives the default. */
function yamlBool(repoDir: string, parent: string, key: string, dflt: boolean, baseSha?: string | null): boolean {
  for (const t of lokiYamlTextsAt(repoDir, baseSha)) { const b = boolOf(yamlKey(t, parent, key)); if (b !== null) return b; }
  return dflt;
}
/** receipts.pr_comment: on unless loki.yaml at the run's base commit says false (the working tree when there is no base commit). */
export const receiptCommentOn = (repoDir: string, baseSha?: string | null): boolean => yamlBool(repoDir, "receipts", "pr_comment", true, baseSha);

/** One JWK list item: JSON ('{"kty":"OKP",...}') or a one-line YAML flow map ({kty: OKP, crv: Ed25519, x: ...}). */
export function parseJwkItem(item: string): Record<string, string> | null {
  const t = item.trim();
  try { const j: unknown = JSON.parse(t); if (j && typeof j === "object" && !Array.isArray(j)) return Object.fromEntries(Object.entries(j as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>; } catch { /* not JSON */ }
  const m = /^\{(.*)\}$/.exec(t);
  if (!m) return null;
  const out: Record<string, string> = {};
  for (const part of m[1]!.split(",")) {
    const kv = /^\s*["']?([A-Za-z_]+)["']?\s*:\s*(.*?)\s*$/.exec(part);
    if (kv) out[kv[1]!] = kv[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return Object.keys(out).length ? out : null;
}
/** receipts.trusted_keys as Ed25519 public keys by kid. Items that are not a usable public Ed25519 JWK are skipped and named in `bad`. */
export function trustedKeysFrom(texts: readonly string[]): { keys: Map<string, KeyObject>; bad: string[] } {
  const keys = new Map<string, KeyObject>(), bad: string[] = [];
  for (const t of texts) {
    const items = yamlList(t, "receipts", "trusted_keys");
    if (!items.length) continue;
    for (const it of items) {
      const j = parseJwkItem(it);
      try {
        if (!j || j["kty"] !== "OKP" || j["crv"] !== "Ed25519" || typeof j["x"] !== "string" || "d" in j) throw new Error("not a public Ed25519 JWK");
        const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: j["x"] }, format: "jwk" });
        keys.set(kidOf(pub), pub);
      } catch { bad.push(it.length > 40 ? `${it.slice(0, 37)}...` : it); }
    }
    break; // the first file that lists keys wins, as for every other loki.yaml key
  }
  return { keys, bad };
}
export const trustedKeys = (repoDir: string): { keys: Map<string, KeyObject>; bad: string[] } => trustedKeysFrom(lokiYamlTexts(repoDir));

export type ReceiptTrust = "verified" | "unchecked" | "unverified";
export interface ReceiptClass { trust: ReceiptTrust; runId: string | null; verdict: string | null; head: string | null; reason: string }
/** Where a public key is looked up by its id: a list (receipts.trusted_keys), or a list and this machine's own key. */
export interface KeyLookup { get(kid: string): KeyObject | undefined }
/** Pure: classify one receipt comment body. verified: the envelope's signature and receipt check against a key in trusted_keys. unchecked: a
 *  well-formed envelope signed by a key that is not listed. unverified: no envelope, an unreadable one, or one that fails against a listed key.
 *  The run marker must agree with the envelope's run id, so a receipt copied from another run is unverified. */
export function classifyReceiptComment(body: string, keys: KeyLookup): ReceiptClass {
  const runId = runIdOfComment(body), p = passportsIn(body)[0];
  if (!p) return { trust: "unverified", runId, verdict: null, head: null, reason: "no signed receipt in the comment" };
  let env: DsseEnvelope;
  try { const j = parseOnce(p.envelope, "the envelope"); if (!isEnvelope(j)) throw new Error("shape"); env = j; } catch { return { trust: "unverified", runId, verdict: null, head: null, reason: "the receipt in the comment is not readable" }; }
  let pred: Record<string, unknown> = {};
  try { pred = ((JSON.parse(Buffer.from(env.payload, "base64").toString("utf8")) as { predicate?: unknown }).predicate ?? {}) as Record<string, unknown>; } catch { return { trust: "unverified", runId, verdict: null, head: null, reason: "the receipt payload is not readable" }; }
  const verdict = typeof pred["verdict"] === "string" ? pred["verdict"] : null, head = typeof pred["head_sha"] === "string" ? pred["head_sha"] : null;
  const ownRun = typeof pred["run_id"] === "string" ? pred["run_id"] : null;
  if (runId !== null && ownRun !== runId) return { trust: "unverified", runId, verdict, head, reason: "the receipt belongs to another run" };
  const key = env.signatures.map((s) => keys.get(s.keyid)).find((k): k is KeyObject => k !== undefined);
  if (!key) return { trust: "unchecked", runId: runId ?? ownRun, verdict, head, reason: "signed by a key that is not in receipts.trusted_keys" };
  const v = verifyEnvelopeWith(env, key);
  return v.verdict === "VERIFIED" ? { trust: "verified", runId: runId ?? ownRun, verdict, head, reason: "" } : { trust: "unverified", runId: runId ?? ownRun, verdict, head, reason: v.reasons[0] ?? "the signature does not check" };
}

/** CONTINUE-ANYWHERE: the receipt a comment carries, for a continue on a machine with no copy of the run: the envelope's predicate (the receipt body)
 *  when the comment classifies verified or unchecked; null for an unverified one, which is never trusted for holds. */
export function receiptOfComment(body: string, keys: KeyLookup): { cls: ReceiptClass; receipt: Record<string, unknown> | null } {
  const cls = classifyReceiptComment(body, keys);
  if (cls.trust === "unverified") return { cls, receipt: null };
  try {
    const env = JSON.parse(passportsIn(body)[0]!.envelope) as DsseEnvelope, pred = (JSON.parse(Buffer.from(env.payload, "base64").toString("utf8")) as { predicate?: unknown }).predicate;
    return { cls, receipt: pred && typeof pred === "object" && !Array.isArray(pred) ? pred as Record<string, unknown> : null };
  } catch { return { cls, receipt: null }; }
}

/** A finding still open on a pull request: the run whose comment says so, and whether a later receipt says it is closed under a signature that could not be checked here. */
export type OpenOnPr = Defect & { runId: string; unchecked: boolean };
/** Pure: the reviewer findings that Loki's receipts on a pull request leave open, whatever commit they were made on. A comment can only ADD one, and counts for that when the pull
 *  request's author, or an owner, member or collaborator of the repository, wrote it, so a stranger can hold nothing; one with no signed receipt is read by its lines. A finding is
 *  closed only by a later receipt that passes all of these, whoever posted the comment: its signature holds under one of `keys`; it was sealed on a commit of this pull request
 *  (`commits`), so a receipt copied from another pull request closes nothing; and its own ledger names that finding's id as closed (the text stands in for the id only where the
 *  finding came from a comment with no receipt, which has none). A run id is typed text and anybody can type a receipt with nothing in it, so being newer, or silent, closes nothing. */
export function openOnPullRequest(comments: readonly { login: string; association: string; body: string }[], author: string | null, keys: KeyLookup, commits: ReadonlySet<string>): { runId: string; open: OpenOnPr[] } | null {
  const who = (login: string): string => login.toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, ""), by = who(author ?? ""); // an app is "app/name" in one GitHub API and "name[bot]" in the other
  const said: { runId: string; open: OpenOnPr[]; closed: Defect[]; trusted: boolean; read: boolean /* from a receipt, not from lines */ }[] = [];
  for (const c of comments) {
    const runId = runIdOfComment(c.body), counts = (by !== "" && who(c.login) === by) || ["OWNER", "MEMBER", "COLLABORATOR"].includes(c.association);
    if (runId === null) continue;
    const { cls, receipt } = receiptOfComment(c.body, keys), trusted = cls.trust === "verified";
    if (!counts && !trusted) continue;
    const read = receipt ?? { not_proven: c.body.split(/\r?\n/).filter((l) => /^\s*- /.test(l)).map((l) => l.replace(/^\s*- /, "")) };
    said.push({ runId, read: receipt !== null, trusted: trusted && cls.head !== null && commits.has(cls.head), closed: receipt ? closedFindings(receipt) : [], open: !counts ? [] : openFindings(read).map((d) => ({ ...d, runId, unchecked: false })) });
  }
  if (said.length === 0) return null;
  said.sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0)); // run ids sort by their start time; the order of the comments decides between two of one run
  const open: OpenOnPr[] = [], same = (a: Defect, b: Defect): boolean => a.id === b.id || findingKey(a.text) === findingKey(b.text);
  for (const [i, s] of said.entries()) for (const d of s.open) {
    const later = said.slice(i + 1), closes = later.filter((x) => x.closed.some((c) => (s.read ? c.id === d.id : same(c, d))));
    if (closes.some((x) => x.trusted) || later.some((x) => (x.read || !s.read) && x.open.some((o) => same(o, d)))) continue; // a later comment that has it open speaks for it; typed lines never speak for a receipt's finding
    open.push({ ...d, unchecked: closes.length > 0 });
  }
  return { runId: said.at(-1)!.runId, open };
}

/** One remote Loki run: a pull request whose head branch starts with loki/, and its receipt comment when there is one. */
export interface RemoteRun { pr: number; url: string; state: "open" | "draft" | "merged" | "closed"; branch: string; runId: string | null; verdict: string | null; trust: ReceiptTrust; reason: string; updatedAt: string }
type Gh = (args: string[]) => { ok: boolean; out: string };
const realGh = (env: NodeJS.ProcessEnv, cwd: string): Gh => (args) => {
  const r = spawnSync("gh", args, { cwd, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? "" };
};
/** Lists this repository's Loki pull requests through the paginated pull request list (not search, which stops at 1,000) and classifies
 *  each receipt comment. Never throws: { error } carries one plain line when gh or the API is unavailable. */
export function listRemoteRuns(repo: string, keys: ReadonlyMap<string, KeyObject>, gh: Gh): { runs: RemoteRun[] } | { error: string } {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return { error: `not a GitHub repository name: ${repo}` };
  const list = gh(["api", `repos/${repo}/pulls?state=all&per_page=100`, "--paginate", "--jq", '.[] | select(.head.ref | startswith("loki/")) | [.number, .html_url, .state, (.draft // false), (.merged_at // ""), .head.ref, .updated_at] | @tsv']);
  if (!list.ok) return { error: `could not list pull requests of ${repo} (gh or the GitHub API is not available)` };
  const runs: RemoteRun[] = [];
  for (const line of list.out.split("\n")) {
    const [num, url, st, draft, merged, branch, updatedAt] = line.split("\t");
    if (!num || !/^\d+$/.test(num) || !url || !branch) continue;
    const state: RemoteRun["state"] = merged ? "merged" : st === "closed" ? "closed" : draft === "true" ? "draft" : "open";
    const c = gh(["api", `repos/${repo}/issues/${num}/comments?per_page=100`, "--paginate", "--jq", '.[] | select(.body | contains("<!-- loki-receipt -->")) | .body | @json']);
    const bodies = c.ok ? c.out.split("\n").filter(Boolean).flatMap((l) => { try { const b: unknown = JSON.parse(l); return typeof b === "string" ? [b] : []; } catch { return []; } }) : [];
    if (bodies.length === 0) { runs.push({ pr: Number(num), url, state, branch, runId: null, verdict: null, trust: "unverified", reason: c.ok ? "no receipt comment" : "comments could not be read", updatedAt: updatedAt ?? "" }); continue; }
    for (const b of bodies) { const k = classifyReceiptComment(b, keys); runs.push({ pr: Number(num), url, state, branch, runId: k.runId, verdict: k.verdict, trust: k.trust, reason: k.reason, updatedAt: updatedAt ?? "" }); }
  }
  return { runs };
}

/** owner/name of the checkout's origin on github.com, or on the server GH_HOST names, or null. */
export function githubRepoOf(repoDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const r = spawnSync("git", ["-C", repoDir, "remote", "get-url", "origin"], { env, encoding: "utf8", timeout: 10_000 });
  return r.status === 0 ? slugOnHost(r.stdout, env) : null;
}

/** Adds every remote run with a run id that the machine record does not have yet (a start and an end line, host "remote"), so a fresh
 *  clone or pod sees every run. Returns how many were added; a cache that cannot be written adds none and never throws. */
export async function refreshRecordCache(repoDir: string, runs: readonly RemoteRun[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    const rr = await import("./repo_record.ts");
    const { dir, record } = rr.repoRecord(repoDir, { env });
    const have = new Set(rr.listRuns(dir).map((p) => p.start.run_id));
    let added = 0;
    for (const r of runs) {
      if (!r.runId || have.has(r.runId)) continue;
      const at = r.updatedAt || new Date().toISOString(), issue = /^loki\/issue-(\d+)$/.exec(r.branch)?.[1];
      rr.appendRun(dir, { ev: "start", run_id: r.runId, host_id: "remote", source_id: record.id, path: "", kind: "user", issue: issue ? Number(issue) : null, branch: r.branch, started_at: at });
      rr.appendRun(dir, { ev: "end", run_id: r.runId, host_id: "remote", ended_at: at, verdict: r.trust === "verified" ? r.verdict : null, pr_url: r.url, pushed: true, worktree: "none", kept_reason: null, copy: null });
      have.add(r.runId); added++;
    }
    return added;
  } catch { return 0; }
}

/** `loki runs --remote`: one line per remote run. Fails open: no gh, no GitHub origin or an API error prints one plain line and exits 0. */
export async function runRemoteRuns(json: boolean, o: { repoDir?: string; env?: NodeJS.ProcessEnv; gh?: Gh; out?: (s: string) => void } = {}): Promise<number> {
  const repoDir = o.repoDir ?? process.cwd(), env = o.env ?? process.env, out = o.out ?? ((s: string) => { process.stdout.write(s); });
  const repo = githubRepoOf(repoDir, env);
  if (!repo) { out("Remote runs are not available: this checkout has no GitHub origin.\n"); return 0; }
  const { keys, bad } = trustedKeys(repoDir);
  const res = listRemoteRuns(repo, keys, o.gh ?? realGh(env, repoDir));
  if ("error" in res) { out(`Remote runs are not available: ${res.error}.\n`); return 0; }
  const added = await refreshRecordCache(repoDir, res.runs, env);
  if (json) { out(`${JSON.stringify({ repo, runs: res.runs, cache_added: added, bad_trusted_keys: bad })}\n`); return 0; }
  if (res.runs.length === 0) { out(`No Loki pull requests in ${repo}.\n`); return 0; }
  for (const r of res.runs) out(`${r.runId ?? "-"}  #${r.pr}  ${r.state}  ${labelWords(currentLabel(r.verdict ?? "-"))}  ${r.trust}${r.reason ? ` (${r.reason})` : ""}\n`);
  if (keys.size === 0) out("No receipts.trusted_keys in loki.yaml, so no receipt can be verified; add the keys from loki keys export.\n");
  if (bad.length) out(`Skipped ${bad.length} receipts.trusted_keys item${bad.length === 1 ? "" : "s"} that ${bad.length === 1 ? "is" : "are"} not a public Ed25519 key.\n`);
  if (added) out(`Added ${added} run${added === 1 ? "" : "s"} to this machine's run record.\n`);
  return 0;
}

/** true public, false private, null unknown (no GitHub origin, no gh, an API error). The receipt comment shows cost only on false. */
export function repoIsPublic(origin: string, env: NodeJS.ProcessEnv, timeoutMs = 15_000): boolean | null {
  const slug = slugOnHost(origin, env);
  if (!slug) return null;
  try {
    const r = spawnSync("gh", ["api", `repos/${slug}`, "--jq", ".private"], { env, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" });
    const v = (r.stdout ?? "").trim();
    return r.status === 0 && (v === "true" || v === "false") ? v === "false" : null;
  } catch { return null; }
}

/** The draft this run opened (early-draft.json in the run directory), written when the pr stage opens a draft and read when a later
 *  attempt of the same run ends with nothing to deliver. */
export const EARLY_DRAFT_FILE = "early-draft.json";
export function recordRunDraft(runDir: string, url: string, branch: string): void {
  try { writeFileSync(join(runDir, EARLY_DRAFT_FILE), `${JSON.stringify({ url, branch })}\n`, "utf8"); } catch { /* a missing record only means the draft is not closed for you */ }
}
/** Runs one engine10-push.sh call (pinned origin and credentials already in it). The claim's own runner (commands/issues_run.ts claimSh) fits. */
export type PushRunner = (args: readonly string[]) => { status: number | null; stdout: string; stderr: string };
/** The body line that marks a draft opened at the claim, before any work was pushed (read by the rerun guard; the end-of-run body replaces it). */
export const EARLY_DRAFT_MARK = "<!-- loki-early-draft -->";
/** Closes the draft this run recorded (early-draft.json) with one plain sentence ("Loki closed this draft: <reason>.") through the push child's pr-close, which closes only an open
 *  draft of the authenticated user. Returns a line saying it was not closed, or null (closed, or nothing to close). Never throws. */
export function closeRecordedDraft(runDir: string, sh: PushRunner, reason: string): string | null {
  try {
    let rec: { url?: unknown };
    try { rec = JSON.parse(readFileSync(join(runDir, EARLY_DRAFT_FILE), "utf8")) as { url?: unknown }; } catch { return null; }
    const num = typeof rec.url === "string" ? /\/pull\/(\d+)$/.exec(rec.url)?.[1] : undefined;
    if (!num) return null;
    const body = join(runDir, "draft-close.md");
    writeFileSync(body, `Loki closed this draft: ${reason.replace(/[\r\n]+/g, " ").slice(0, 300)}.\n`, "utf8");
    const r = sh(["pr-close", num, body]);
    return r.status === 0 ? null : `the draft ${String(rec.url)} was not closed (exit ${r.status ?? "unknown"}); close it by hand`;
  } catch { return "the run's draft was not closed; close it by hand"; }
}
/** Closes this run's own open draft with one plain sentence through engine10-push.sh pr-close. Returns a not-proven line on failure, null
 *  when there was nothing to close or it closed. Never throws: a failed close never fails the run. */
export function closeRunDraft(a: { runDir: string; scriptPath: string; env: NodeJS.ProcessEnv; reason: string; timeoutMs: number }): string | null {
  return closeRecordedDraft(a.runDir, (args) => { const r = spawnSync("bash", [a.scriptPath, ...args], { env: a.env, encoding: "utf8", timeout: a.timeoutMs, killSignal: "SIGKILL" }); return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }; }, `the run ended with nothing to deliver: ${a.reason}`);
}

// ---------- #772: what happened to a delivered pull request, read back from the forge ----------
// Reads only: every forge call is `gh api --method GET --hostname <the record's own host>`, made only when `gh auth status` says gh is signed in to
// that host, and only for pull requests of the record's own repository. gh is injected (OutcomeGh) so tests use fixtures and never the network.

/** One gh call: arguments in, exit status and stdout out. */
export type OutcomeGh = (args: string[]) => { ok: boolean; out: string } | Promise<{ ok: boolean; out: string }>;
export const realOutcomeGh = (env: NodeJS.ProcessEnv, timeoutMs = 15_000): OutcomeGh => (args) => {
  return new Promise((res) => { const p = execFile("gh", args, { env, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (e, out) => res({ ok: !e, out: out ?? "" })); p.stdin?.end(); });
};
/** LOKI_OUTCOMES=off: what became of earlier pull requests is neither read for a run nor told to its build session. */
export const outcomesOn = (env: NodeJS.ProcessEnv): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_OUTCOMES"] ?? "").trim());
const SHA_RE = /^[0-9a-f]{40,64}$/;
const getJson = async (gh: OutcomeGh, host: string, path: string, jq: string): Promise<unknown> => {
  const r = await gh(["api", "--method", "GET", "--hostname", host, path, "--jq", jq]);
  if (!r.ok) return undefined;
  try { return JSON.parse(r.out.trim()); } catch { return undefined; }
};
/** host, owner/name and number of a pull request URL, or null. */
export function prRefOf(url: string): { host: string; repo: string; number: number } | null {
  const m = /^https:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d{1,9})\/?$/.exec(url.trim());
  return m ? { host: m[1]!.toLowerCase(), repo: `${m[2]}/${m[3]}`, number: Number(m[4]) } : null;
}
const REVERT_WINDOW_MS = 14 * 86_400_000;
const isBot = (login: string, type: string): boolean => type === "Bot" || login.endsWith("[bot]");

/** Counts of a pull request's reviews (the first 100). Logins are compared and dropped, and no review text leaves gh. null: not readable. */
async function reviewsOf(gh: OutcomeGh, host: string, base: string, number: number, author: string): Promise<Omit<import("./repo_record.ts").ReviewFacts, "open_minutes"> | null> {
  if (!author) return null; // without the author, "somebody else" cannot be told
  type Review = { u: string; t: string; s: string; k: boolean; id: number; at: string };
  const all = await getJson(gh, host, `${base}/pulls/${number}/reviews?per_page=100`, String.raw`[.[] | {u: (.user.login // ""), t: (.user.type // ""), s: .state, k: ((.body // "") | test("^\\s*<!-- loki")), id: .id, at: (.submitted_at // "")}]`) as Review[] | undefined;
  if (!Array.isArray(all)) return null;
  const sent = all.filter((r) => r.s !== "PENDING"), { byOthers } = await import("./pr_lessons.ts"); // the one rule; not at the top: it would close an import circle
  const others = byOthers(sent.map((r) => ({ ...r, user: { login: r.u, type: r.t }, body: r.k === false ? "" : "<!-- loki" })), author);
  let lined: unknown[] = [];
  if (others.some((r) => r.s === "COMMENTED")) {
    const c = await getJson(gh, host, `${base}/pulls/${number}/comments?per_page=100`, "[.[] | .pull_request_review_id]");
    if (!Array.isArray(c)) return null;
    lined = c;
  }
  const asks = others.filter((r) => r.s === "CHANGES_REQUESTED" || (r.s === "COMMENTED" && lined.includes(r.id)));
  let rounds = 0;
  if (asks.length) {
    const dates = await getJson(gh, host, `${base}/pulls/${number}/commits?per_page=100`, "[.[] | .commit.committer.date]");
    if (!Array.isArray(dates)) return null;
    rounds = asks.filter((r) => dates.some((d) => Date.parse(String(d)) > Date.parse(r.at))).length;
  }
  return { others: others.length, approvals: others.filter((r) => r.s === "APPROVED").length, asked: asks.length, rounds, own: sent.filter((r) => r.u === author).length };
}

/** The commits a merged pull request landed on the base, newest (the merge commit) first. A merge commit: what it brought in. One parent: the
 *  first-parent commits whose author time and subject are those of the pull request's own commits, newest first, which is what a rebase merge keeps; a squash
 *  matches none and stays one. whole: false when the pull request's commits could not be read, or filled the host's page. null: git could not read it. */
function landedOf(repoDir: string, mergeSha: string, prCommits: unknown): { shas: string[]; whole: boolean } | null {
  try {
    const git = (...args: string[]): string => String(safeGit(repoDir, args, { maxBuffer: 64 * 1024 * 1024 }));
    if (git("rev-list", "--parents", "-n", "1", mergeSha).trim().split(" ").length > 2) return { shas: git("rev-list", `${mergeSha}^1..${mergeSha}`).split("\n").filter(Boolean), whole: true };
    if (!Array.isArray(prCommits)) return { shas: [mergeSha], whole: false };
    const theirs = prCommits as { a?: unknown; m?: unknown }[], shas = [mergeSha];
    const lines = git("log", "--first-parent", "-n", String(theirs.length), "--format=%H%x1f%at%x1f%s", mergeSha).split("\n").filter(Boolean);
    let matched = 0;
    for (; matched < lines.length; matched++) {
      const [sha, at, subject] = lines[matched]!.split("\x1f"), c = theirs[theirs.length - 1 - matched];
      if (Number(at) !== Math.floor(Date.parse(String(c?.a)) / 1000) || subject !== c?.m) break;
      if (matched > 0) shas.push(sha!);
    }
    return { shas, whole: !(theirs.length >= 100 && matched === theirs.length) };
  } catch { return null; }
}

/** Did a later commit on the base change lines this merge added, read from the checkout with no fetch. false: no. null: not read (a commit the
 *  checkout does not hold, or a tracking branch behind the merge or behind the host). seen: the host's newest commit since the merge ("" for none, null
 *  when not read) and when the change has settled; a no needs a checkout that reaches one of them. sha is the first later commit on that file, not proven to be the line's own.
 *  landed: every commit the pull request put on the base (landedOf), the merge commit first. */
async function laterFixOf(repoDir: string, landed: readonly string[], baseRef: string, seen: { newest: string | null; settles: number }): Promise<{ sha: string } | false | null> {
  try {
    const mergeSha = landed[0];
    if (!mergeSha) return null;
    const { blameLines, changedOldLines } = await import("../commands/review_eval.ts"); // not at the top: it would close an import circle
    const git = (...args: string[]): string => String(safeGit(repoDir, args, { maxBuffer: 64 * 1024 * 1024 }));
    git("cat-file", "-e", `${mergeSha}^{commit}`);
    const tip = git("rev-parse", "--verify", `refs/remotes/origin/${baseRef}`).trim();
    git("merge-base", "--is-ancestor", mergeSha, tip); // a stale tip would read the change's own lines as taken out again
    const own = new Set(landed);
    for (const [path, ranges] of changedOldLines(git("diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "-U0", mergeSha, tip))) {
      for (const [a, b] of ranges) {
        if (!blameLines(git("blame", "--porcelain", "-w", "--no-textconv", `-L${a},${b}`, mergeSha, "--", path)).some((l) => own.has(l.sha))) continue;
        const sha = git("rev-list", "--reverse", `${mergeSha}..${tip}`, "--", path).split("\n")[0];
        return sha ? { sha } : null;
      }
    }
    if (Date.parse(git("log", "-1", "--format=%cI", tip).trim()) >= seen.settles) return false;
    if (seen.newest === null) return null;
    if (seen.newest) git("merge-base", "--is-ancestor", seen.newest, tip);
    return false;
  } catch { return null; }
}

/** One pull request's outcome: state, whether the head moved after the delivered commit (files and line counts), a revert on the base branch since the
 *  merge, and the check runs on the delivered commit (the first 100; commit statuses are not read). null when the pull request itself cannot be read.
 *  The delivered commit is the sealed receipt's head_sha, the commit the pr stage pushes. Never throws. */
export async function readPrOutcome(a: { prUrl: string; runId: string; verdict: string | null; delivered: string | null; gh: OutcomeGh; now?: Date; repoDir?: string }): Promise<import("./repo_record.ts").RunOutcome | null> {
  try {
    const ref = prRefOf(a.prUrl);
    if (!ref) return null;
    const { host, repo, number } = ref, base = `repos/${repo}`;
    const pr = await getJson(a.gh, host, `${base}/pulls/${number}`, "{s: .state, d: (.draft // false), m: .merged_at, c: .merge_commit_sha, h: .head.sha, b: .base.ref, u: (.user.login // \"\"), cr: .created_at, cl: .closed_at}") as { s?: unknown; d?: unknown; m?: unknown; c?: unknown; h?: unknown; b?: unknown; u?: unknown; cr?: unknown; cl?: unknown } | undefined;
    if (!pr || typeof pr.h !== "string" || !SHA_RE.test(pr.h)) return null;
    const merged = typeof pr.m === "string" && pr.m !== "", state = merged ? "merged" : pr.s === "closed" ? "closed" : pr.d === true ? "draft" : "open";
    const delivered = a.delivered && SHA_RE.test(a.delivered) ? a.delivered : null, head = pr.h;
    let edit: import("./repo_record.ts").RunOutcome["edit"] = { kind: "unknown", commits: null, base_merges: null, files: null, added: null, deleted: null, names: [] };
    if (delivered && delivered === head) edit = { kind: "as-delivered", commits: 0, base_merges: 0, files: 0, added: 0, deleted: 0, names: [] };
    else if (delivered) {
      const c = await getJson(a.gh, host, `${base}/compare/${delivered}...${head}`, "{st: .status, a: .ahead_by, m: ([.commits[]? | select((.parents | length) > 1)] | length), f: ((.files // []) | length), ad: ([.files[]?.additions] | add // 0), de: ([.files[]?.deletions] | add // 0), n: ([.files[]?.filename][0:20])}") as { st?: unknown; a?: unknown; m?: unknown; f?: unknown; ad?: unknown; de?: unknown; n?: unknown } | undefined;
      const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
      // only a head that descends from the delivered commit is measured: a rewritten branch (diverged, or behind it) would count base commits as edits
      if (c && num(c.a) !== null && (c.st === "ahead" || c.st === "identical")) edit = { kind: num(c.a) === 0 ? "as-delivered" : "edited", commits: num(c.a), base_merges: num(c.m), files: num(c.f), added: num(c.ad), deleted: num(c.de), names: Array.isArray(c.n) ? c.n.filter((x): x is string => typeof x === "string").map((x) => stripInvisible(x).replace(/[\r\n\t]/g, " ").slice(0, 200)) : [] };
    }
    let reverted: import("./repo_record.ts").RunOutcome["reverted"] = null;
    const baseRef = typeof pr.b === "string" && /^[A-Za-z0-9._/-]{1,200}$/.test(pr.b) ? pr.b : null;
    let newest: string | null = null;
    if (merged && baseRef) {
      const since = encodeURIComponent(String(pr.m)), list = await getJson(a.gh, host, `${base}/commits?sha=${encodeURIComponent(baseRef)}&since=${since}&per_page=100`, "[.[] | {s: .sha, m: (.commit.message[0:600])}]");
      if (Array.isArray(list)) {
        newest = list.length === 0 ? "" : SHA_RE.test(String(list[0]?.s)) ? String(list[0].s) : null;
        const mc = typeof pr.c === "string" && SHA_RE.test(pr.c) ? pr.c : null, title = new RegExp(`^Revert "[^\\n]*\\(#${number}\\)"`), body = new RegExp(`Reverts ${repo.replace(/[.]/g, "\\.")}#${number}\\b`, "i");
        const hit = list.find((x: { s?: unknown; m?: unknown }) => typeof x?.m === "string" && typeof x.s === "string" && ((mc !== null && new RegExp(`This reverts commit ${mc.slice(0, 7)}`).test(x.m)) || title.test(x.m) || body.test(x.m))) as { s: string } | undefined;
        reverted = hit ? { sha: hit.s } : list.length >= 100 ? null : false; // a full page may hide an older revert: not read, never "no"
      }
    }
    const checksOn = async (sha: string): Promise<import("./repo_record.ts").RunOutcome["checks"]> => {
      const runs = await getJson(a.gh, host, `${base}/commits/${sha}/check-runs?per_page=100`, "[.check_runs[]? | (.conclusion // \"pending\")]");
      if (!Array.isArray(runs)) return null;
      const got = { sha, passed: 0, failed: 0, pending: 0, other: 0 };
      for (const x of runs) { if (x === "success") got.passed++; else if (["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(String(x))) got.failed++; else if (x === "pending") got.pending++; else got.other++; }
      return got;
    };
    const checks = await checksOn(delivered ?? head), merge_sha = merged && typeof pr.c === "string" && SHA_RE.test(pr.c) ? pr.c : null;
    const merge_checks = merge_sha ? await checksOn(merge_sha) : null;
    const author = typeof pr.u === "string" ? pr.u : "", counts = await reviewsOf(a.gh, host, base, number, author);
    const ended = merged ? pr.m : state === "closed" ? pr.cl : null, minutes = typeof ended === "string" && typeof pr.cr === "string" ? Math.floor((Date.parse(ended) - Date.parse(pr.cr)) / 60_000) : NaN;
    const review = counts ? { ...counts, open_minutes: minutes >= 0 ? minutes : null } : null;
    let later_fix: { sha: string } | false | null = null;
    if (merge_sha && a.repoDir && baseRef) {
      const theirs = await getJson(a.gh, host, `${base}/pulls/${number}/commits?per_page=100`, '[.[] | {a: .commit.author.date, m: (.commit.message | split("\\n")[0])}]'); // subjects are compared, never stored or shown
      const landed = landedOf(a.repoDir, merge_sha, theirs);
      const found = landed ? await laterFixOf(a.repoDir, landed.shas, baseRef, { newest, settles: Date.parse(String(pr.m)) + REVERT_WINDOW_MS }) : null;
      later_fix = found === false && !landed?.whole ? null : found; // commits not all read: never "no"
    }
    let closed_by: import("./repo_record.ts").RunOutcome["closed_by"] = null;
    if (state === "closed") {
      const by = await getJson(a.gh, host, `${base}/issues/${number}`, "{u: (.closed_by.login // \"\"), t: (.closed_by.type // \"\")}") as { u?: unknown; t?: unknown } | undefined;
      const u = typeof by?.u === "string" ? by.u : "";
      if (u) closed_by = isBot(u, String(by?.t)) ? "bot" : !author ? null : u === author ? "author" : "other";
    }
    return { v: 1, run_id: a.runId, pr_url: a.prUrl, read_at: (a.now ?? new Date()).toISOString(), verdict: a.verdict, state, merged_at: merged ? String(pr.m) : null, delivered_head: delivered, final_head: head, edit, reverted, checks, merge_sha, merge_checks, review, later_fix, ...(state === "closed" ? { closed_by } : {}) };
  } catch { return null; }
}

/** The commit a run delivered: head_sha of its sealed receipt, read from the record's copy of the run directory, else from the run's own folder. */
export function deliveredHeadOf(record: string, run: { start: { run_id: string; path: string }; end: { copy: string | null } | null }): string | null {
  const tries = [run.end?.copy ? join(record, run.end.copy, "receipt.json") : null, run.start.path ? join(run.start.path, ".loki", "runs", run.start.run_id, "receipt.json") : null];
  for (const p of tries) { if (!p) continue; try { const h = (JSON.parse(readFileSync(p, "utf8")) as { head_sha?: unknown }).head_sha; if (typeof h === "string" && SHA_RE.test(h)) return h; } catch { /* next */ } }
  return null;
}

export interface OutcomeRow { run_id: string; pr: number; outcome: import("./repo_record.ts").RunOutcome | null }
/** A GitHub pull request keeps its identity across repository case and URL spelling. */
export function pullIdentity(url: string): string | null {
  const ref = prRefOf(url);
  return ref && ref.number > 0 ? `${ref.host}/${ref.repo.toLowerCase()}#${ref.number}` : null;
}

/** One row per pull request (its latest run), newest first. A reader can display a partial
 * history, but only a complete, unambiguous history can grant unattended merges. */
export async function outcomeRows(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<{ dir: string; host: string; repo: string; rows: OutcomeRow[]; runs: ReturnType<typeof import("./repo_record.ts").listRuns>; complete: boolean } | null> {
  try {
    const rr = await import("./repo_record.ts"), id = rr.repoId(repoDir);
    if (id.local || id.segments.length !== 2) return null;
    const dir = rr.recordDir(id, env);
    if (!existsSync(join(dir, "record.json"))) return null;
    const status = { complete: true, parse: parseOnce }, owners = new Map<string, string>(), takenBack = new Set<string>();
    const runs = rr.listRuns(dir, status).filter((p) => {
      if (!p.end?.pr_url) return false;
      if (prRefOf(p.end.pr_url)) return true;
      status.complete = false;
      return false;
    });
    for (const p of runs) {
      const key = pullIdentity(p.end!.pr_url!);
      if (!key || owners.has(p.start.run_id)) status.complete = false;
      else owners.set(p.start.run_id, key);
    }
    const stored = rr.readOutcomes(dir, status, (o) => {
      const key = pullIdentity(o.pr_url);
      if (!key || owners.get(o.run_id) !== key || !Number.isFinite(Date.parse(o.read_at)) ||
          (o.state === "merged" && (!o.merged_at || !Number.isFinite(Date.parse(o.merged_at)))) ||
          (o.after_deploy !== undefined && !Array.isArray(o.after_deploy))) { status.complete = false; return; }
      if (o.reverted || o.after_deploy?.length) takenBack.add(key);
      else if (takenBack.has(key)) status.complete = false;
    });
    const seen = new Set<number>(), rows: OutcomeRow[] = [];
    for (const p of [...runs].reverse()) {
      const ref = prRefOf(p.end!.pr_url!)!;
      if (seen.has(ref.number) || ref.host !== id.host || ref.repo.toLowerCase() !== id.segments.join("/")) continue;
      const outcome = stored.get(p.start.run_id) ?? null, key = owners.get(p.start.run_id);
      // The earlier run of the same pull request can be the last one a follower
      // re-read. Its reversion cannot disappear under a newer run's older reading.
      if (key && takenBack.has(key) && !outcome?.reverted && !outcome?.after_deploy?.length) status.complete = false;
      seen.add(ref.number);
      rows.push({ run_id: p.start.run_id, pr: ref.number, outcome: outcome && key === pullIdentity(outcome.pr_url) ? outcome : null });
    }
    return { dir, host: id.host, repo: id.segments.join("/"), rows, runs, complete: status.complete };
  } catch { return null; }
}

/** What became of a pull request, in one word. */
export interface OutcomeChange { run_id: string; pr_url: string; was: string | null; now: "open" | "merged" | "closed" | "reverted" | "rolled back" | "incident" }
const standingWord = (o: NonNullable<OutcomeRow["outcome"]>): OutcomeChange["now"] =>
  o.after_deploy?.some((e) => e.kind === "rollback") ? "rolled back" : o.after_deploy?.length ? "incident" : o.reverted ? "reverted" : o.state === "draft" ? "open" : o.state;

/** Reads the outcome of this repository's recent Loki pull requests and appends each to the record's outcomes.jsonl. Skips a pull request whose
 *  stored outcome is final (closed unmerged, or merged and read more than 14 days after the merge, past the revert window), except a final one whose
 *  reviews or later fix were not read: those come after the others, the longest unread first. At most `max` pull
 *  requests. A pull request gh cannot answer for is passed over and `failed` names it; when the first two in a row cannot be read gh itself is not
 *  answering, and the rest are not tried. It runs where gh has its token (the supervisor before a build session starts, `loki runs --outcomes`),
 *  never in a build session. { skipped } when this folder has no record. Never throws. */
export async function refreshOutcomes(repoDir: string, o: { gh?: OutcomeGh; env?: NodeJS.ProcessEnv; now?: Date; max?: number } = {}): Promise<{ read: number; changed: OutcomeChange[]; not_read: number; failed?: string; skipped?: string }> {
  const env = o.env ?? process.env, rec = await outcomeRows(repoDir, env);
  if (!rec) return { read: 0, changed: [], not_read: 0, skipped: "this folder's repository has no Loki run record yet" };
  const changed: OutcomeChange[] = [];
  const stored = async (before: OutcomeRow["outcome"], after: NonNullable<OutcomeRow["outcome"]>): Promise<void> => {
    const was = before ? standingWord(before) : null, now = standingWord(after);
    if (was !== now && !(was === null && now === "open")) changed.push({ run_id: after.run_id, pr_url: after.pr_url, was, now }); // a first read of an open one is no change
    try {
      await (await import("../ship/merge_policy.ts")).takeBackOnBad(repoDir, after, env);
    } catch { /* the outcome is stored; the policy is checked again when it is read */ }
  };
  const rr = await import("./repo_record.ts"), gh = o.gh ?? realOutcomeGh(env), now = o.now ?? new Date();
  let read = 0;
  const { afterDeployOf } = await import("../ship/after_ship.ts"), later = (s: NonNullable<OutcomeRow["outcome"]>) => afterDeployOf(repoDir, rec.dir, s); // what happened to it in production
  for (const row of rec.rows) { // a rollback or an incident linked after the pull request was last read is recorded too, with no call to the forge
    const s = row.outcome, now_ = s ? later(s) : []; if (!s || !now_.length || now_.length < (s.after_deploy?.length ?? 0) || JSON.stringify(now_) === JSON.stringify(s.after_deploy)) continue;
    row.outcome = { ...s, after_deploy: now_ }; try { rr.appendOutcome(rec.dir, row.outcome); await stored(s, row.outcome); } catch { /* an unwritable record: shown, not kept */ }
  }
  const isFinal = (s: OutcomeRow["outcome"]): boolean => !!s && (s.state === "closed" || (s.state === "merged" && !!s.merged_at && Date.parse(s.read_at) - Date.parse(s.merged_at) > REVERT_WINDOW_MS));
  const max = o.max ?? 8, unread = rec.rows.filter(({ outcome: s }) => isFinal(s) && (!s!.review || (s!.state === "merged" && !s!.later_fix && s!.later_fix !== false)))
    .sort((a, b) => Date.parse(a.outcome!.read_at) - Date.parse(b.outcome!.read_at));
  const failed: number[] = [], due = [...rec.rows.slice(0, max).filter((r) => !isFinal(r.outcome)), ...unread].slice(0, max);
  const look = async (rows: OutcomeRow[]): Promise<void> => {
    const outs = await Promise.all(rows.map((row) => { const run = rec.runs.find((p) => p.start.run_id === row.run_id)!; return readPrOutcome({ prUrl: run.end!.pr_url!, runId: row.run_id, verdict: run.end!.verdict, delivered: deliveredHeadOf(rec.dir, run), gh, now, repoDir }); }));
    for (const [i, out] of outs.entries()) { const row = rows[i]!; if (!out) { failed.push(row.pr); continue; } out.after_deploy = later(out); try { rr.appendOutcome(rec.dir, out); read++; const before = row.outcome; row.outcome = out; await stored(before, out); } catch { /* an unwritable record: the run goes on without it */ } }
  };
  await look(due.slice(0, 2)); const dead = failed.length === 2; if (!dead) await look(due.slice(2)); // the first two show whether gh answers at all; the rest are read at the same time
  const not_read = rec.rows.filter((r) => r.outcome && gradeOf(r.outcome) === "not_read").length;
  if (!failed.length) return { read, changed, not_read };
  return { read, changed, not_read, failed: `pull request${failed.length === 1 ? "" : "s"} ${failed.map((n) => `#${n}`).join(", ")} could not be read (gh gave no answer)${dead ? ", so the ones after were not tried" : ""}` };
}

/** Per label, how many pull requests (not runs) merged, were closed unmerged, were reverted, or are still open: what lets a label be shown to hold. Rows with no stored outcome are counted apart. */
export function outcomesByLabel(rows: readonly OutcomeRow[]): { labels: Record<string, { prs: number; merged: number; closed: number; open: number; reverted: number }>; unread: number } {
  const labels: Record<string, { prs: number; merged: number; closed: number; open: number; reverted: number }> = {};
  let unread = 0;
  for (const r of rows) {
    if (!r.outcome) { unread++; continue; }
    const l = labels[currentLabel(r.outcome.verdict ?? "no label")] ??= { prs: 0, merged: 0, closed: 0, open: 0, reverted: 0 }, o = r.outcome;
    l.prs++;
    if (o.state === "merged") l.merged++; else if (o.state === "closed") l.closed++; else l.open++;
    if (o.reverted) l.reverted++;
  }
  return { labels, unread };
}

/** One plain line per outcome, for the table and the brief. */
export function outcomeWords(o: import("./repo_record.ts").RunOutcome): { state: string; edit: string; reverted: string; checks: string; after: string; grade: string } {
  const e = o.edit, edit = e.kind === "as-delivered" ? "as delivered" : e.kind === "unknown" ? "unknown (delivered commit not known)"
    : `${e.commits ?? "?"} commit${e.commits === 1 ? "" : "s"} after delivery${e.base_merges ? ` (${e.base_merges} merging the base)` : ""}, ${e.files ?? "?"} file${e.files === 1 ? "" : "s"}, +${e.added ?? "?"} -${e.deleted ?? "?"}${e.names.length ? ` (${e.names.slice(0, 5).join(", ")}${e.names.length > 5 ? ", ..." : ""})` : ""}`;
  const reverted = o.reverted === null ? (o.state === "merged" ? "not read" : "-") : o.reverted === false ? "no" : `yes (${o.reverted.sha.slice(0, 12)})`;
  const said = (c: typeof o.checks): string => (c === null ? "not read" : c.passed + c.failed + c.pending + c.other === 0 ? "none" : `${c.passed} passed, ${c.failed} failed${c.pending ? `, ${c.pending} pending` : ""}${c.other ? `, ${c.other} other` : ""}`);
  const checks = `${said(o.checks)}${o.merge_checks === undefined || o.state !== "merged" ? "" : `; after the merge: ${said(o.merge_checks)}`}`;
  const after = o.after_deploy?.length ? o.after_deploy.map((e) => [
    e.kind === "rollback" ? `rollback (${e.classification ?? "unknown"})` : "incident", e.at.slice(0, 10), e.target, e.link,
    e.revert ? `revert ${e.revert.commit.slice(0, 12)} deployed` : null, e.later_edit ? `later edit ${e.later_edit.commit.slice(0, 12)} deployed` : null,
  ].filter(Boolean).join(" ")).join(", ") : "none linked";
  const grade = RESULT_SAY[resultOf(settledOf(o, stayedOf(o, Date.parse(o.read_at))))];
  return { after, state: o.state === "closed" ? "closed unmerged" : o.state, edit, reverted, checks, grade };
}

/** `loki runs --outcomes [--json] [--no-refresh]`: what happened to this repository's Loki pull requests. Reads the forge first unless --no-refresh
 *  (and only when gh is signed in), then prints the stored table. Exit 0 always: the table is information. */
export async function runOutcomes(json: boolean, refresh: boolean, o: { repoDir?: string; env?: NodeJS.ProcessEnv; gh?: OutcomeGh; out?: (s: string) => void } = {}): Promise<number> {
  const repoDir = o.repoDir ?? process.cwd(), env = o.env ?? process.env, out = o.out ?? ((s: string) => { process.stdout.write(s); });
  const r: { read: number; failed?: string; skipped?: string } = refresh ? await refreshOutcomes(repoDir, { env, ...(o.gh ? { gh: o.gh } : {}) }) : { read: 0 };
  const rec = await outcomeRows(repoDir, env), why = r.skipped ?? r.failed;
  if (json) { out(`${JSON.stringify({ repo: rec ? `${rec.host}/${rec.repo}` : null, read: r.read, skipped: why ?? null, rows: rec?.rows ?? [], ...(rec ? outcomesByLabel(rec.rows) : {}) })}\n`); return 0; }
  if (!rec) { out(`No outcomes: ${why ?? "this folder's repository has no Loki run record yet"}.\n`); return 0; }
  if (why) out(`${why}; showing what is stored.\n`);
  if (!rec.rows.length) { out(`No Loki pull requests recorded for ${rec.host}/${rec.repo}.\n`); return 0; }
  for (const row of rec.rows) {
    if (!row.outcome) { out(`${row.run_id}  #${row.pr}  not read yet\n`); continue; }
    const w = outcomeWords(row.outcome);
    out(`${row.run_id}  #${row.pr}  ${w.state}  result: ${w.grade}  edits: ${w.edit}  reverted: ${w.reverted}  checks: ${w.checks}  after deploy: ${w.after}  (read ${row.outcome.read_at.slice(0, 16).replace("T", " ")})\n`);
  }
  const merged = rec.rows.filter((r) => r.outcome?.state === "merged"), unread = merged.filter((r) => gradeOf(r.outcome!) === "not_read").length;
  if (merged.length) out(`Reviews read for ${merged.length - unread} of ${merged.length} merged pull requests; ${unread} not read yet.\n`);
  if (unread) out("A pull request whose reviews are not read is never counted as kept.\n");
  const by = outcomesByLabel(rec.rows);
  for (const [label, c] of Object.entries(by.labels)) out(`${labelWords(label)}: ${c.prs} pull request${c.prs === 1 ? "" : "s"}, ${c.merged} merged, ${c.closed} closed unmerged, ${c.open} open, ${c.reverted} reverted\n`);
  return 0;
}

/** #772 brief block: on an issue run, the outcomes of this repository's earlier Loki pull requests as the supervisor stored them (this runs in the
 *  build session, whose gh has no token, so it reads outcomes.jsonl and asks the forge nothing), read by the judge (features/opus_consult.ts judge,
 *  key "outcomes"). Advice only: it changes no label, gate or exit code. The evidence rows are shown under the advice. null when there is nothing
 *  to show, the judge did not answer, or LOKI_OUTCOMES=off. The block and its inputs go to <runDir>/outcomes-brief.json. */
export async function outcomesBrief(ctx: { runDir: string; repoDir: string; runId: string }, task: string, o: { env?: NodeJS.ProcessEnv } = {}): Promise<string | null> {
  const env = o.env ?? process.env;
  try {
    const cmp = (await import("../metrics/compare_arms.ts")).comparisonId(env); // #773: a with/without pair shares it
    if (!outcomesOn(env)) { try { writeFileSync(join(ctx.runDir, "outcomes-brief.json"), `${JSON.stringify({ off: true, bytes: 0, comparison_id: cmp })}\n`, "utf8"); } catch { /* evidence only */ } return null; }
    const rec = await outcomeRows(ctx.repoDir, env), rows = (rec?.rows ?? []).filter((r) => r.run_id !== ctx.runId && r.outcome).slice(0, 8);
    const note = (extra: Record<string, unknown>): void => { try { writeFileSync(join(ctx.runDir, "outcomes-brief.json"), `${JSON.stringify({ comparison_id: cmp, ...extra })}\n`, "utf8"); } catch { /* evidence only */ } };
    if (!rows.length) { const unread = (rec?.rows ?? []).filter((r) => r.run_id !== ctx.runId && !r.outcome).length; note({ rows: [], relevant: null, advice: null, bytes: 0, ...(unread ? { unread, why: `${unread} earlier pull request${unread === 1 ? " is" : "s are"} recorded but nothing was read from them: no outcome is stored yet` } : {}) }); return null; }
    const lines = rows.map((r) => { const w = outcomeWords(r.outcome!); return `- #${r.pr} (run ${r.run_id}, label ${labelWords(currentLabel(r.outcome!.verdict ?? "unknown"))}): ${w.state}; edits after delivery: ${w.edit}; reverted: ${w.reverted}; checks: ${w.checks}; after deploy: ${w.after}; result: ${w.grade}`; });
    const { renderScorecard, scorecard } = await import("../metrics/scorecard.ts"), card = await scorecard(ctx.repoDir, env).catch(() => null); // the rates per label and kind, with their baseline
    const { judge } = await import("../features/opus_consult.ts");
    const ans = await judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "implement" }, {
      key: "outcomes", maxTokens: 600, timeoutMs: 45_000,
      question: "These are what happened to earlier changes an autonomous coding run delivered in this repository, read from their pull requests. Say in at most three plain sentences what " +
        "the builder of the new task below should do differently because of them (for example: people edited the tests Loki wrote, CI failed on lint, a change was reverted). " +
        "Use only the evidence. If nothing in them bears on the new task, set relevant to false. Reply with one JSON object: {\"relevant\": true|false, \"advice\": \"...\"}",
      evidence: [`New task (cut to 1500 characters):\n${task.slice(0, 1500)}`, `Earlier pull requests:\n${lines.join("\n")}`, ...(card?.lines.length ? [`The record of all of them:\n${renderScorecard({ ...card, checks: undefined }).slice(0, 4000)}`] : [])],
      schema: (v) => { const j = v as { relevant?: unknown; advice?: unknown } | null; return j && typeof j.relevant === "boolean" && typeof j.advice === "string" && j.advice.trim().length <= 800 ? { relevant: j.relevant, advice: j.advice.trim() } : null; },
    }, env);
    const block = ans && ans.relevant && ans.advice ? ["What happened to earlier Loki changes in this repository (read from their pull requests; advice from a model, it changes no label):", ans.advice, "The evidence:", ...lines].join("\n") : null;
    note({ rows: rows.map((r) => r.run_id), relevant: ans?.relevant ?? null, advice: ans?.advice ?? null, bytes: block ? Buffer.byteLength(block) : 0 });
    return block;
  } catch { return null; }
}

// ---------- the record as one file (`loki runs --export / --import / --imported`) ----------
// JSON lines: a header, one line per run with its own sha256, and an end line with the sha256 of everything before it. An import is checked whole before
// anything is written, goes only to <record>/imported/<run id>.json, and nothing that counts this machine's own runs reads that folder.

const EXPORT_FORMAT = "loki.record-export/1";
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const digest = (s: string): string => createHash("sha256").update(s).digest("hex");
export interface ExportedRun {
  run_id: string; started_at: string | null; ended_at: string | null; issue: number | null; branch: string | null; pr_url: string | null;
  asked: string | null; model: string | null; result: string; reasons: string[]; cost_usd: number | null; after: string | null;
}
interface Entry { run: ExportedRun; receipt: string | null; receipt_left_out: string | null }
interface Stored extends Entry { sha256: string; from: { machine: string; exported_at: string; file: string; imported_at: string } }
const partSha = (e: Entry): string => digest(JSON.stringify([e.run, e.receipt, e.receipt_left_out]));
const objOf = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const parsedObj = (text: string): Record<string, unknown> | null => { try { const j: unknown = JSON.parse(text); return j && typeof j === "object" && !Array.isArray(j) ? (j as Record<string, unknown>) : null; } catch { return null; } };

/** Why a receipt cannot leave this machine, or null. It leaves byte for byte or not at all: masking it would break its signature. */
function cannotLeave(text: string, clean: (s: string) => string): string | null {
  const r = parsedObj(text);
  if (!r) return "it is not readable JSON";
  const { verification, ...body } = r, { jwt: _jwt, ...rest } = objOf(verification);
  const dirty = (v: unknown): boolean => typeof v === "string" ? clean(v) !== v : !!v && typeof v === "object" && Object.entries(v).some(([k, w]) => clean(k) !== k || dirty(w));
  const whole = JSON.stringify([body, rest]);
  return dirty(body) || dirty(rest) || clean(whole) !== whole ? "it holds a home folder path or a secret-shaped value, and masking it would break its signature" : null;
}

/** Writes this repository's record to one new file. An existing file is never overwritten. */
export async function exportRecord(file: string, o: { repoDir?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ ok: true; repo: string; runs: number; receipts: number; left_out: string[] } | { ok: false; why: string }> {
  const repoDir = o.repoDir ?? process.cwd(), env = o.env ?? process.env;
  const rr = await import("./repo_record.ts"), { cleanDeep, cleanText } = await import("../metrics/improve_data.ts"), { cardFacts } = await import("./receipt_surface.ts");
  const { fold, readEvents, runCostUsd } = await import("../engine10/events.ts"), { rawHostId } = await import("./outbox.ts");
  const id = rr.repoId(repoDir), record = rr.recordDir(id, env);
  const starts = new Map(rr.listRuns(record).map((r) => [r.start.run_id, r] as const)), dirs = new Map(rr.repoRuns(repoDir, undefined, env).map((r) => [r.id, r.dir] as const)), outcomes = rr.readOutcomes(record);
  const lines: string[] = [], left: string[] = [];
  let receipts = 0;
  for (const runId of [...new Set([...starts.keys(), ...dirs.keys()])].filter((x) => RUN_ID.test(x)).sort()) {
    const known = starts.get(runId), dir = dirs.get(runId) ?? join(record, "runs", runId), out = outcomes.get(runId);
    let text: string | null = null;
    try { text = readFileSync(join(dir, "receipt.json"), "utf8"); } catch { /* none */ }
    const r = text === null ? null : parsedObj(text);
    const why = text === null ? "the run has no receipt" : cannotLeave(text, cleanText);
    let events: ReturnType<typeof readEvents> = [];
    try { events = readEvents(join(dir, "events.jsonl")); } catch { /* no event log */ }
    const seen = r ? cardFacts(dir, runId, r) : null;
    const ran = objOf(r?.["ran_under"]), intake = objOf(events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data);
    const asked = seen?.ask ?? (typeof intake["title"] === "string" ? intake["title"] : typeof intake["task"] === "string" ? intake["task"].split("\n")[0]! : null);
    const run = cleanDeep({
      run_id: runId,
      started_at: known?.start.started_at ?? events[0]?.ts ?? null, ended_at: known?.end?.ended_at ?? null,
      issue: known?.start.issue ?? null, branch: known?.start.branch ?? null, pr_url: known?.end?.pr_url ?? out?.pr_url ?? null,
      asked, model: typeof ran["model"] === "string" && ran["model"] !== "unknown" ? ran["model"] : null,
      result: r ? currentLabel(outcomeOf(r)) : known?.end?.verdict ?? "NO RECEIPT",
      reasons: [readWhy(r), ...(Array.isArray(r?.["not_proven"]) ? (r["not_proven"] as unknown[]) : []), known?.end?.kept_reason].filter((x): x is string => typeof x === "string" && x !== ""),
      cost_usd: r ? receiptUsd(r["cost"]) : events.length ? runCostUsd(events, fold(events).run.tampered) : null,
      after: out ? `pull request ${out.state}${out.reverted ? ", reverted" : ""}` : null,
    }) as ExportedRun;
    const entry: Entry = { run, receipt: why === null ? text : null, receipt_left_out: why };
    if (entry.receipt !== null) receipts++;
    else if (text !== null) left.push(`${runId}: ${why}`);
    lines.push(JSON.stringify({ ...entry, sha256: partSha(entry) }));
  }
  if (!lines.length) return { ok: false, why: `no runs are recorded for ${id.key} on this machine` };
  const head = JSON.stringify({ format: EXPORT_FORMAT, repo: cleanText(id.key), machine: digest(rawHostId()).slice(0, 12), exported_at: new Date().toISOString() });
  const body = [head, ...lines].join("\n") + "\n";
  try { writeFileSync(file, `${body}${JSON.stringify({ end: true, runs: lines.length, sha256: digest(body) })}\n`, { flag: "wx", mode: 0o600 }); }
  catch (e) { const code = (e as NodeJS.ErrnoException).code; return { ok: false, why: code === "EEXIST" ? `${file} is already there and was not overwritten; name a new file` : `${file} cannot be written (${code ?? "error"})` }; }
  return { ok: true, repo: id.key, runs: lines.length, receipts, left_out: left };
}
const readWhy = (r: Record<string, unknown> | null): string | null => (r ? readVerdict(r).why : null);

/** The whole file, checked, or the part that is wrong. Nothing is written here. */
function readExport(text: string): { repo: string; machine: string; exported_at: string; entries: (Entry & { sha256: string })[] } | { bad: string } {
  if (!text.endsWith("\n")) return { bad: "the end of the file: it is cut (the last line is not complete)" };
  const lines = text.slice(0, -1).split("\n");
  const head = parsedObj(lines[0]!);
  if (!head || head["format"] !== EXPORT_FORMAT || typeof head["repo"] !== "string" || typeof head["machine"] !== "string" || !/^[0-9a-f]{12}$/.test(head["machine"]) || typeof head["exported_at"] !== "string" || !/^[0-9T:.Z-]{1,40}$/.test(head["exported_at"]))
    return { bad: `line 1 (the header): it is not a ${EXPORT_FORMAT} file` };
  const end = lines.length > 1 ? parsedObj(lines.at(-1)!) : null;
  if (!end || end["end"] !== true) return { bad: "the end of the file: it is cut (there is no end line)" };
  const entries: (Entry & { sha256: string })[] = [], ids = new Set<string>();
  for (let i = 1; i < lines.length - 1; i++) {
    const at = `line ${i + 1}`, e = parsedObj(lines[i]!), run = objOf(e?.["run"]), runId = run["run_id"];
    if (!e || typeof runId !== "string") return { bad: `${at}: it is not a run entry` };
    if (!RUN_ID.test(runId) || runId.includes("..")) return { bad: `${at}: the run id ${JSON.stringify(runId).slice(0, 80)} is not a plain name` };
    const part = `${at} (run ${runId})`;
    const texts = ["started_at", "ended_at", "branch", "pr_url", "asked", "model", "after"].every((k) => run[k] === null || typeof run[k] === "string");
    const shape = texts && typeof run["result"] === "string" && Array.isArray(run["reasons"]) && (run["reasons"] as unknown[]).every((x) => typeof x === "string") && (run["issue"] === null || Number.isInteger(run["issue"]))
      && (run["cost_usd"] === null || (typeof run["cost_usd"] === "number" && run["cost_usd"] >= 0)) && (e["receipt"] === null || typeof e["receipt"] === "string") && (e["receipt_left_out"] === null || typeof e["receipt_left_out"] === "string");
    if (!shape) return { bad: `${part}: a field is missing or has the wrong type` };
    const entry = e as unknown as Entry & { sha256: string };
    if (entry.sha256 !== partSha(entry)) return { bad: `${part}: it was changed after the export` };
    if (ids.has(runId)) return { bad: `${part}: the run is in the file twice` };
    ids.add(runId);
    if (entry.receipt !== null) {
      const r = parsedObj(entry.receipt);
      if (!r || r["run_id"] !== runId) return { bad: `${part}: its receipt is not the receipt of this run` };
      let hash = ""; try { hash = computeReceiptHash(r); } catch { /* nested too deeply */ }
      if (!hash || r["receipt_sha256"] !== hash) return { bad: `${part}: its receipt was changed after it was sealed` };
    }
    entries.push(entry);
  }
  if (end["runs"] !== entries.length) return { bad: `the end line: it counts ${String(end["runs"])} runs and the file holds ${entries.length}` };
  if (end["sha256"] !== digest(lines.slice(0, -1).join("\n") + "\n")) return { bad: "the file as a whole: it was changed after the export" };
  return { repo: head["repo"], machine: head["machine"], exported_at: head["exported_at"], entries };
}

export interface KeyChoice { pubkey?: KeyObject; trusted?: ReadonlyMap<string, KeyObject> }
/** What this machine itself can say of an imported receipt's signature, now. Good only when a key it already trusts checked it: the file carries no key. */
export function signatureOf(receipt: string | null, keys: KeyChoice): { state: "checked" | "not checked" | "does not hold" | "unsigned" | "no receipt"; say: string } {
  const r = receipt === null ? null : parsedObj(receipt);
  if (!r) return { state: "no receipt", say: "no receipt" };
  const v = objOf(r["verification"]), jwt = v["jwt"];
  if (typeof jwt !== "string") return { state: "unsigned", say: "receipt is unsigned" };
  const trusted = keys.pubkey || !keys.trusted?.size ? undefined : keys.trusted;
  const out = checkAttestation(jwt, computeReceiptHash(r), keys.pubkey, trusted);
  let kid = "unknown"; try { const k = (JSON.parse(Buffer.from(jwt.split(".")[0]!, "base64url").toString()) as { kid?: unknown }).kid; if (typeof k === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(k)) kid = k; } catch { /* said as unknown */ }
  if (out.status === "tampered") return { state: "does not hold", say: `signature does not hold (key ${kid})` };
  if (out.status === "unchecked") return { state: "not checked", say: `signature not checked (no trusted key here for ${kid}; pass --pubkey <file>)` };
  return { state: "checked", say: `signature checked (key ${kid}, ${keys.pubkey ? "given with --pubkey" : trusted ? "listed in loki.yaml trusted_keys" : "this machine's own key"})` };
}

const importedDir = (record: string): string => join(record, "imported");
/** Loads an export into this repository's record. All or nothing on a bad file; a run already there, its own or imported, is never written over. */
export async function importRecord(file: string, o: { repoDir?: string; env?: NodeJS.ProcessEnv; keys?: KeyChoice } = {}): Promise<{ ok: true; repo: string; added: string[]; same: string[]; own: string[]; differs: string[] } | { ok: false; why: string }> {
  const repoDir = o.repoDir ?? process.cwd(), env = o.env ?? process.env, rr = await import("./repo_record.ts"), { cleanText } = await import("../metrics/improve_data.ts");
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch (e) { return { ok: false, why: `${file} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"}). Nothing was written.` }; }
  const got = readExport(text);
  const refuse = (part: string): { ok: false; why: string } => ({ ok: false, why: `refused, ${part}. Nothing was written.` });
  if ("bad" in got) return refuse(got.bad);
  const forged = got.entries.find((e) => signatureOf(e.receipt, o.keys ?? {}).state === "does not hold");
  if (forged) return refuse(`run ${forged.run.run_id}: the signature of its receipt does not hold`);
  const id = rr.repoId(repoDir);
  if (got.repo !== id.key) return refuse(`line 1 (the header): the file is the record of ${cleanText(got.repo).slice(0, 200)} and this folder is ${id.key}; run this inside a checkout of that repository`);
  const own = new Set([...rr.listRuns(rr.recordDir(id, env)).map((r) => r.start.run_id), ...rr.repoRuns(repoDir, undefined, env).map((r) => r.id)]);
  const dir = rr.ensureSub(rr.repoRecord(repoDir, { env }).dir, "imported");
  const res = { ok: true as const, repo: id.key, added: [] as string[], same: [] as string[], own: [] as string[], differs: [] as string[] };
  const from = { machine: got.machine, exported_at: got.exported_at, file: cleanText(basename(file)).slice(0, 200), imported_at: new Date().toISOString() };
  for (const e of got.entries) {
    const runId = e.run.run_id;
    if (own.has(runId)) { res.own.push(runId); continue; }
    const to = join(dir, `${runId}.json`);
    if (rr.createExclusive(to, `${JSON.stringify({ ...e, from } satisfies Stored)}\n`)) res.added.push(runId);
    else (parsedObj(readFileSync(to, "utf8"))?.["sha256"] === e.sha256 ? res.same : res.differs).push(runId);
  }
  return res;
}

export interface ImportedRow extends ExportedRun { from: Stored["from"]; signature: ReturnType<typeof signatureOf>; receipt_left_out: string | null }
/** The imported runs of one record, oldest first. The result and cost are read from the receipt when there is one. Never throws. */
export function importedRows(record: string, keys: KeyChoice = {}): ImportedRow[] {
  let names: string[] = [];
  try { names = readdirSync(importedDir(record)).filter((n) => n.endsWith(".json")).sort(); } catch { return []; }
  return names.flatMap((n) => {
    try {
      const s = JSON.parse(readFileSync(join(importedDir(record), n), "utf8")) as Stored, r = s.receipt === null ? null : parsedObj(s.receipt);
      return [{ ...s.run, ...(r ? { result: currentLabel(outcomeOf(r)), cost_usd: receiptUsd(r["cost"]) } : {}), from: s.from, receipt_left_out: s.receipt_left_out, signature: signatureOf(s.receipt, keys) }];
    } catch { return []; }
  });
}
/** "imported, said VERIFIED there": never a result of this machine. */
export const importedResult = (row: { result: string }): string => `IMPORTED (said ${labelWords(row.result)} there)`;

/** `loki runs --export <file> | --import <file> | --imported`. */
export async function runRecordFile(verb: "export" | "import" | "imported", o: { file?: string; pubkey?: KeyObject; json?: boolean; repoDir?: string; env?: NodeJS.ProcessEnv }): Promise<number> {
  const repoDir = o.repoDir ?? process.cwd(), env = o.env ?? process.env, out = (s: string): void => { process.stdout.write(s); };
  const keys: KeyChoice = o.pubkey ? { pubkey: o.pubkey } : { trusted: trustedKeys(repoDir).keys };
  if (verb === "export") {
    const r = await exportRecord(o.file!, { repoDir, env });
    if (!r.ok) { process.stderr.write(`loki runs --export: ${r.why}\n`); return 1; }
    out(`Exported ${r.runs} run${r.runs === 1 ? "" : "s"} of ${r.repo} to ${o.file} (${r.receipts} signed receipt file${r.receipts === 1 ? "" : "s"} included)\n`);
    for (const l of r.left_out) out(`Receipt left out, ${l}\n`);
    return 0;
  }
  if (verb === "import") {
    const r = await importRecord(o.file!, { repoDir, env, keys });
    if (!r.ok) { process.stderr.write(`loki runs --import: ${r.why}\n`); return 1; }
    out(`Imported into the record of ${r.repo}: ${r.added.length} added, ${r.same.length} already imported, ${r.own.length} are this machine's own runs (kept as they are)\n`);
    for (const id of r.differs) out(`Not written: ${id} was imported before with other content, and that one is kept\n`);
    out("See them with: loki runs --imported\n");
    return 0;
  }
  const rr = await import("./repo_record.ts"), rows = importedRows(rr.recordDir(rr.repoId(repoDir), env), keys);
  if (o.json) { out(`${JSON.stringify(rows)}\n`); return 0; }
  if (!rows.length) { out("No imported runs in this repository's record.\n"); return 0; }
  const line = (v: string): string => stripInvisible(v).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").slice(0, 300);
  for (const r of rows) {
    out(`${r.run_id}  ${importedResult(r)}  ${r.cost_usd === null ? "cost not measured" : `$${r.cost_usd.toFixed(2)}`}  model ${line(r.model ?? "not recorded")}\n`);
    out(`    from machine ${r.from.machine}, file ${line(r.from.file)}, exported ${r.from.exported_at.slice(0, 10)}\n`);
    out(`    ${r.signature.say}${r.signature.state === "no receipt" && r.receipt_left_out ? `: ${line(r.receipt_left_out)}` : ""}\n`);
    if (r.asked) out(`    asked: ${line(r.asked)}\n`);
    for (const why of r.reasons.slice(0, 3)) out(`    why: ${line(why)}\n`);
  }
  out("Imported entries are another machine's record. They are not counted as this machine's runs or checks.\n");
  return 0;
}
