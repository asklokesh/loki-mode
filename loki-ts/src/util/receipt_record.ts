// ADR-0007 section 2: the run record on the forge. One receipt comment per run on its pull request (receipt_surface.ts renders it), the
// loki.yaml switches that govern it (receipts.pr_comment, receipts.trusted_keys, pr.draft_early), the pure trust check of a receipt comment,
// and `loki runs --remote`, which rebuilds the machine record cache (repo_record.ts runs.jsonl) from the forge. New file: no existing module
// owns trust classification of a forge-held receipt or the remote run index; receipt_surface.ts owns rendering and posting only.
import { spawnSync } from "node:child_process";
import { createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyEnvelopeWith } from "../engine10/verify_cmd.ts";
import { isEnvelope, type DsseEnvelope } from "../features/receipt_dsse.ts";
import { kidOf } from "./receipt_signer.ts";
import { passportsIn, runIdOfComment } from "./receipt_surface.ts";
import { lokiYamlTexts, yamlKey, yamlList } from "./yaml_key.ts";
import { filesAtRef, readRef } from "../e10ext/knowledge_facts.ts";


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
/** pr.draft_early: on unless loki.yaml at the run's base commit says false (the working tree when there is no base commit). */
export const draftEarlyOn = (repoDir: string, baseSha?: string | null): boolean => yamlBool(repoDir, "pr", "draft_early", true, baseSha);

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
/** Pure: classify one receipt comment body. verified: the envelope's signature and receipt check against a key in trusted_keys. unchecked: a
 *  well-formed envelope signed by a key that is not listed. unverified: no envelope, an unreadable one, or one that fails against a listed key.
 *  The run marker must agree with the envelope's run id, so a receipt copied from another run is unverified. */
export function classifyReceiptComment(body: string, keys: ReadonlyMap<string, KeyObject>): ReceiptClass {
  const runId = runIdOfComment(body), p = passportsIn(body)[0];
  if (!p) return { trust: "unverified", runId, verdict: null, head: null, reason: "no signed receipt in the comment" };
  let env: DsseEnvelope;
  try { const j: unknown = JSON.parse(p.envelope); if (!isEnvelope(j)) throw new Error("shape"); env = j; } catch { return { trust: "unverified", runId, verdict: null, head: null, reason: "the receipt in the comment is not readable" }; }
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
export function receiptOfComment(body: string, keys: ReadonlyMap<string, KeyObject>): { cls: ReceiptClass; receipt: Record<string, unknown> | null } {
  const cls = classifyReceiptComment(body, keys);
  if (cls.trust === "unverified") return { cls, receipt: null };
  try {
    const env = JSON.parse(passportsIn(body)[0]!.envelope) as DsseEnvelope, pred = (JSON.parse(Buffer.from(env.payload, "base64").toString("utf8")) as { predicate?: unknown }).predicate;
    return { cls, receipt: pred && typeof pred === "object" && !Array.isArray(pred) ? pred as Record<string, unknown> : null };
  } catch { return { cls, receipt: null }; }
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

/** owner/name of the checkout's origin on github.com, or null. */
export function githubRepoOf(repoDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const r = spawnSync("git", ["-C", repoDir, "remote", "get-url", "origin"], { env, encoding: "utf8", timeout: 10_000 });
  const m = /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec((r.stdout ?? "").trim());
  return r.status === 0 && m ? `${m[1]}/${m[2]}` : null;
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
  for (const r of res.runs) out(`${r.runId ?? "-"}  #${r.pr}  ${r.state}  ${r.verdict ?? "-"}  ${r.trust}${r.reason ? ` (${r.reason})` : ""}\n`);
  if (keys.size === 0) out("No receipts.trusted_keys in loki.yaml, so no receipt can be verified; add the keys from loki keys export.\n");
  if (bad.length) out(`Skipped ${bad.length} receipts.trusted_keys item${bad.length === 1 ? "" : "s"} that ${bad.length === 1 ? "is" : "are"} not a public Ed25519 key.\n`);
  if (added) out(`Added ${added} run${added === 1 ? "" : "s"} to this machine's run record.\n`);
  return 0;
}

/** true public, false private, null unknown (no GitHub origin, no gh, an API error). The receipt comment shows cost only on false. */
export function repoIsPublic(origin: string, env: NodeJS.ProcessEnv, timeoutMs = 15_000): boolean | null {
  const m = /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(origin.trim());
  if (!m) return null;
  try {
    const r = spawnSync("gh", ["api", `repos/${m[1]}/${m[2]}`, "--jq", ".private"], { env, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" });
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
/** ADR-0007 pr.draft_early at the claim: right after the claim commit lands on origin, the draft pull request is opened from the claim branch
 *  (engine10-push.sh pr-draft-open, which pushes nothing). The claim commit is an empty commit on the base, so no secret check is skipped: the
 *  work itself is pushed at the end through push-pr and its checks as before. Off for a bot author (the end-of-run code and the close act as
 *  that author) and a stacked slice (LOKI_PR_BASE). Returns a line, or null when nothing was opened. Never throws: any refusal (a forge that
 *  does not take a pull request with no change, no push access, a local origin) falls back silently to opening at the end. */
export function openEarlyDraft(a: { repoDir: string; runDir: string; runId: string; branch: string; issue: number; title: string; sh: PushRunner; env: NodeJS.ProcessEnv; now?: Date }): string | null {
  try {
    if (!draftEarlyOn(a.repoDir) || (a.env["LOKI_PR_BASE"] ?? "") !== "") return null;
    const author = ((a.env["LOKI_PR_AUTHOR"] ?? "").trim() || (() => { const t = lokiYamlTexts(a.repoDir)[0]; return t === undefined ? "" : yamlKey(t, "pr", "author") ?? ""; })()).toLowerCase();
    if (author === "bot") return null;
    const title = `Loki in progress: ${a.title.replace(/[\r\n]+/g, " ").trim() || `issue #${a.issue}`}`.slice(0, 200);
    const body = join(a.runDir, "early-draft-body.md");
    writeFileSync(body, `Loki is working on this. Run ${a.runId}, started ${(a.now ?? new Date()).toISOString()}.\n\nThis is for issue #${a.issue}. When the run ends, this pull request gets the run's result and its receipt.\n\n${EARLY_DRAFT_MARK}\n`, "utf8");
    const r = a.sh(["pr-draft-open", a.branch, title, body]);
    const lines = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean), url = lines[lines.length - 1] ?? "";
    if (r.status !== 0 || !/^https:\/\/[^\s]+\/pull\/\d+$/.test(url)) return null;
    recordRunDraft(a.runDir, url, a.branch);
    return `loki: opened the draft pull request ${url} from ${a.branch}; the run's result replaces its text at the end`;
  } catch { return null; }
}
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
