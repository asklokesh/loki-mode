// E-11 (TS half): PR stage (ENGINE.md sections 4, 6, 7). Runs in the SUPERVISOR (P0), never the worker: the only stage touching GitHub credentials, only through the credentialed push child engine10-push.sh (P4); no LLM, no untrusted text read here. Supervisor calls
// runPr after the worker exits, passing pinnedOrigin (section 6). push-pr prints a "reused" or "created" marker line before the PR URL; `existing` is true/false from it, and null when the script printed none (local origin, older script).
import { knowledgePrLine } from "../../e10ext/knowledge_facts.ts"; // KNOWLEDGE: one body line when the run wrote .loki-knowledge/ or the agent-file pointer
import { preflightPrSection } from "../../features/issue_preflight.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { dirname, join } from "node:path";
import { proveTable } from "./prove.ts";
import { type PushArgs, type PushRefusal, type RunContext, type Stage, type StageResult, type Verdict, pushArgv } from "../types.ts";
import { renderBrief } from "../../util/reviewer_brief.ts";
import { hooks } from "../hooks.ts";
import { renderReviewerBody } from "../../e10ext/reviewer_body.ts";
import { withSealRoute } from "../../runner/router/route_block.ts"; import { aiMarkerLine, applyPrTemplate, draftReason, readPrTemplate, receiptProof, withAiMarker } from "../pr_body.ts"; import { evidenceSection } from "../../features/visual_evidence.ts"; import { beforeAfterBlock } from "../../integrations/before_after.ts";
import { applyAdvice, DISPLAY_READY, displayFactsOf, displayLabel, holdsNothingText, itemLine, readMergeState, type DisplayLabel } from "../hold_labels.ts"; import { endOfRunAdvice } from "../../features/opus_consult.ts";
import { intentSection } from "../../util/intent_card.ts";
import { specPrLine } from "../../util/spec_file.ts"; import { triagePrLine } from "../../features/triage.ts";
import { REPO_ROOT } from "../../util/paths.ts";
import { mergeHoldNote, mergeLine, mergeState, type PrScope, prScope, prScopeLine, prTargetRef, writeMergeFact } from "../../util/base_guard.ts";
import { diffAgainstBase, safeGit } from "../../util/safe_git.ts"; import { collapseNotProven, pushErrLine, taskTitle } from "../../util/term_width.ts"; import { readJudgedSize } from "../sizing.ts";
import { branchHeadProblem, parseSliceHead, sealAccuracyOfFile, stackBase, stackSection } from "../../util/run_outputs.ts"; import { publishFallback } from "../../util/engine_origin.ts";
import { postReceiptComment, renderReceiptComment, unsignedReceiptNote } from "../../util/receipt_surface.ts";
import { buildPassport } from "../../util/receipt_bundle.ts"; import { closeRunDraft, draftEarlyOn, receiptCommentOn, recordRunDraft, repoIsPublic } from "../../util/receipt_record.ts";
import { lokiYamlTexts, yamlKey } from "../../util/yaml_key.ts"; import { idempotencyKey, runOnce } from "../../util/outbox.ts";
import { failedCheckNames } from "../../util/failure_memory.ts";
import { conflictReasonOf, questionOf, readEvents, type QuestionCard } from "../events.ts"; import { assumedSection, quoteSafe, rerunCommand } from "../../util/run_summary.ts"; import { eventsRelPath } from "../../util/engine_origin.ts"; import type { EventEnvelope } from "../types.ts";
/** B7: who opens the PR. LOKI_PR_AUTHOR beats loki.yaml pr.author; anything but "bot" is "me". */
export function resolvePrAuthor(repoDir: string, environ: NodeJS.ProcessEnv = process.env): "me" | "bot" {
  let v: string | null = (environ.LOKI_PR_AUTHOR ?? "").trim() || null;
  if (v === null) { const t = lokiYamlTexts(repoDir)[0]; if (t !== undefined) v = yamlKey(t, "pr", "author"); } // the first file only, even if the key is absent
  return (v ?? "").toLowerCase() === "bot" ? "bot" : "me";
}
/** RunContext plus the pinned origin and the cap signal from the supervisor. */
export type PrContext = RunContext & {
  /** remote.origin.url, read once by the supervisor before any provider ran. */
  pinnedOrigin?: string;
  /** DELIVER-ENG B (util/run_outputs.ts publishFinished): the sealed head commit, for a publish run after the checkout went back to its own branch, so
   *  the commit statuses and the body's stat line name the run's commit, never the checkout's HEAD. noDeep: no deep verify follows this publish, so no
   *  pending loki/deep-verify status is set that nothing would resolve. */
  headSha?: string; noDeep?: boolean;
  /** True once the global cap (machine.ts) has fired for this run. */
  capHit?(): boolean;
  /** Review handoff markdown (util/run_summary.ts handoffSection); appended to the PR body. */
  handoffMd?: string;
  /** Policy require_approval: open as a draft. Carried on the context, never process.env. */
  draft?: boolean;
};
export interface PrOptions {
  /** Injectable for tests; defaults to the real script next to this checkout. */
  onSpawnEnv?: (env: NodeJS.ProcessEnv) => void; // GAME10-05a: receives the exact env object the push script is spawned with
  pushScriptPath?: string; gitlabPushScriptPath?: string; // the GitLab twin (TEN-ADOPTION-09), same injection rule
  secretScanShPath?: string; // PUSH-SCAN: secret-scan.sh override, tests only
}
export const DEFAULT_PUSH_SH = join(REPO_ROOT, "autonomy/lib/engine10-push.sh");
export const PR_URL_RE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/;
export const DEFAULT_PUSH_GITLAB_SH = join(REPO_ROOT, "autonomy/lib/engine10-push-gitlab.sh"); export const MR_URL_RE = /^https:\/\/gitlab\.com\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/-\/merge_requests\/\d+$/; export const isGitlabOrigin = (o: string): boolean => /^(?:https:\/\/gitlab\.com\/|git@gitlab\.com:|ssh:\/\/git@gitlab\.com\/)/i.test(o); // TEN-ADOPTION-09: a literal gitlab.com pinned origin routes to engine10-push-gitlab.sh push-mr (the script re-validates the URL), whose MR URL must match MR_URL_RE.
export const SHA_RE = /^[0-9a-f]{40}$/;
function lastNonEmptyLine(s: string): string {
  const lines = s.split("\n").map((l) => l.trim()).filter((l) => l.length > 0); return lines[lines.length - 1] ?? "";
}
/** pushArgv's push-pr shape ends "...,"1"|"0"". engine10-push.sh instead wants only an optional literal "--draft" (4 or 5 total args). Translate rather than edit either file (see the header note). */
export function toPushShellArgs(args: PushArgs): string[] {
  const built = pushArgv(args);
  const flag = built.pop(); if (flag === "1") built.push("--draft");
  return built;
}
/** TEN-STABILITY-50: every push/pr-ready/status child is bounded so one hung script cannot block the run. LOKI_PR_PUSH_TIMEOUT_MS overrides (default 50s, inside the 60s stage limit). */
export function prChildTimeoutMs(environ: NodeJS.ProcessEnv = process.env): number { const n = Number(environ.LOKI_PR_PUSH_TIMEOUT_MS); return Number.isFinite(n) && n >= 100 ? Math.floor(n) : 50_000; }
function spawnBounded(args: string[], env: NodeJS.ProcessEnv) { return spawnSync("bash", args, { env, encoding: "utf8", timeout: prChildTimeoutMs(), killSignal: "SIGKILL" }); }
function failReason(script: string, mode: string, r: ReturnType<typeof spawnBounded>): string { const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"; const last = timedOut ? pushErrLine(r.stderr ?? "") : ""; return timedOut ? `${script} ${mode} timed out after ${prChildTimeoutMs()}ms (hung script killed)${last ? `; its last words: ${last}` : ""}` : r.status === 4 && mode === "push-pr" && pushErrLine(r.stderr ?? "").startsWith("fork-only: ") ? pushErrLine(r.stderr ?? "") : `${script} ${mode} failed (exit ${r.status}): ${pushErrLine(r.stderr ?? "")}`; }
function pushEnv(repoDir: string, pinnedOrigin: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: pinnedOrigin };
  if (resolvePrAuthor(repoDir) === "bot") {
    const botToken = process.env.LOKI_PR_BOT_TOKEN; if (botToken) env.GH_TOKEN = botToken; // child env only; never logged
    else process.stderr.write("loki: pr.author is bot but LOKI_PR_BOT_TOKEN is not set; opening the PR as me\n");
  }
  return env;
}
/** The one credentialed push-pr call (env, bot token, spawn, URL check incl. E-41 local://); stage and modernize ship share it. */
export type PushPrResult = { ok: true; url: string; existing: boolean | null; localOk: boolean } | { ok: false; reason: string; lost?: boolean };
/** CLAIM-FENCE: lease (the run's last pushed tip of a claimed branch) and src (the local ref pushed as branch) ride as --lease/--src; exit 6 is a lost claim. */
export function runPushPr(a: { repoDir: string; branch: string; title: string; bodyFile: string; draft: boolean; pinnedOrigin: string; base?: string | null; scriptPath?: string; gitlabScriptPath?: string; env?: NodeJS.ProcessEnv; lease?: string; src?: string }): PushPrResult {
  if (isGitlabOrigin(a.pinnedOrigin)) return runPushMr(a); const args = [...toPushShellArgs({ cmd: "push-pr", repoDir: a.repoDir, branch: a.branch, title: a.title, bodyFile: a.bodyFile, draft: a.draft }), ...(a.base ? ["--base", a.base] : []), ...(a.lease ? ["--lease", a.lease] : []), ...(a.src ? ["--src", a.src] : [])];
  const env = a.env ?? pushEnv(a.repoDir, a.pinnedOrigin);
  const r = spawnBounded([a.scriptPath ?? DEFAULT_PUSH_SH, ...args], env);
  if (r.status !== 0) return { ok: false, reason: failReason("engine10-push.sh", "push-pr", r), ...(a.lease && r.status === 6 ? { lost: true } : {}) };
  const url = lastNonEmptyLine(r.stdout ?? ""), markers = (r.stdout ?? "").split("\n").map((l) => l.trim());
  // E-41: for a local bare origin (the eval harness) push-pr prints exactly local://<pinned origin>#<branch>; accepted only for an absolute, colon-free pin.
  const localOk = a.pinnedOrigin.startsWith("/") && !a.pinnedOrigin.includes(":") && url === `local://${a.pinnedOrigin}#${a.branch}`;
  if (!localOk && !PR_URL_RE.test(url)) return { ok: false, reason: `engine10-push.sh push-pr printed no valid PR URL (got: ${url || "(empty)"})` };
  return { ok: true, url, localOk, existing: markers.includes("reused") ? true : markers.includes("created") ? false : null }; // null = unknown, never fabricated
}
function runPushMr(a: Parameters<typeof runPushPr>[0]): PushPrResult { if (a.base) return { ok: false, reason: "engine10-push-gitlab.sh push-mr has no --base: refusing a stacked push to a gitlab.com origin" }; const r = spawnBounded([a.gitlabScriptPath ?? DEFAULT_PUSH_GITLAB_SH, "push-mr", a.repoDir, a.branch, a.title, a.bodyFile, ...(a.draft ? ["--draft"] : [])], a.env ?? pushEnv(a.repoDir, a.pinnedOrigin)); if (r.status !== 0) return { ok: false, reason: failReason("engine10-push-gitlab.sh", "push-mr", r) }; const url = lastNonEmptyLine(r.stdout ?? ""); return MR_URL_RE.test(url) ? { ok: true, url, localOk: false, existing: null } : { ok: false, reason: `engine10-push-gitlab.sh push-mr printed no valid MR URL (got: ${url || "(empty)"})` }; } // TEN-ADOPTION-09: runPushPr's GitLab twin. push-mr has no --base (refused, never dropped) and prints only the MR URL, so existing stays null (never fabricated).
/** PUSH-SCAN: the secret check every push makes on what it sends, whatever the change's risk and whatever verify recorded: verify scans on the high tier only,
 *  and a commit can gain content after it (a restored stash, a commit hook, knowledge files). The one scanner (deep.ts runSecretScan, pushScan) reads a throwaway
 *  folder written from the commits themselves, never the checkout (a finished run has put the user's branch back) and through no filter driver (git-crypt, LFS):
 *  each changed file with the lines the push does not add left blank. First the net change base..ref; then, because a push sends the history too, each commit's
 *  files that are in no version the tip or the base has (a secret committed and removed later). Left out of the history part: commits already on origin, and merge
 *  commits (read at the tip only). check: the test.result the caller records; refusal: a real key format or a value that looks generated, by verify's own rule
 *  (seal.ts secretPushRefusal); note: something to read before merging, either a scan that could not finish (check.result not_run; that push goes on, as a
 *  high-tier run whose scan did not run is still pushed) or a file whose name alone looks secret. Any other match of the generic matcher is mostly ordinary code
 *  (`maxTokens: DEFAULT_MAX_TOKENS`): one line names the place and it changes nothing else. Never throws. */
export interface PushScan { check: Record<string, unknown> & { result: "pass" | "fail" | "not_run" }; refusal: PushRefusal | null; note: string | null }
export async function scanBeforePush(a: { repoDir: string; base: string | null | undefined; ref: string; branch: string; secretScanShPath?: string }): Promise<PushScan> {
  const t0 = Date.now(), { runSecretScan } = await import("./deep.ts"), { secretPushRefusal } = await import("./seal.ts"), found: Parameters<typeof runSecretScan>[3] = [], gaps: string[] = [], names = new Set<string>(), possible = new Set<string>();
  const git = (args: string[]): string => safeGit(a.repoDir, args, { timeout: 120_000, maxBuffer: 512 * 1024 * 1024 });
  type Change = { was: string; now: string; fresh: boolean };
  const changed = (from: string, to: string): Map<string, Change> => { // path -> its two blobs; was is all zeros when no line of the file was there before
    const raw = git(["diff-tree", "-r", "--no-renames", "--raw", "-z", from, to]).split("\0"), m = new Map<string, Change>(); // ":<old mode> <new mode> <old blob> <new blob> <status>", then the path
    for (let i = 0; i + 1 < raw.length; i += 2) { const [, mode, was, now, st] = raw[i]!.split(" "); if (st !== "D" && mode !== "160000" && was !== now) m.set(raw[i + 1]!, { was: st === "T" ? "0".repeat(was!.length) : was!, now: now!, fresh: st === "A" }); } // a deletion, a submodule pointer and a mode change add no line; a file that became a symlink (T) is shown as a new one
    return m;
  };
  const addedLines = (from: string, to: string): Map<string, string[]> => { // "<old blob>..<new blob>" -> the new file's lines, the ones that were there before left blank
    const m = new Map<string, string[]>(); let cur: string[] | null = null, at = -1;
    for (const l of git(["diff-tree", "-r", "-p", "-U0", "--full-index", "--text", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", from, to]).split("\n")) {
      if (l.startsWith("diff --git ")) { cur = null; at = -1; continue; }
      if (cur === null) { const ix = /^index ([0-9a-f]+\.\.[0-9a-f]+)/.exec(l); if (ix) { cur = []; m.set(ix[1]!, cur); } continue; }
      const h = l.startsWith("@@") ? /^@@ -\S+ \+(\d+)/.exec(l) : null;
      if (h) at = Number(h[1]) - 1; else if (at >= 0 && l.startsWith("+")) { while (cur.length < at) cur.push(""); cur[at++] = l.slice(1); } // before the first @@ a "+++" line is the header
    }
    return m;
  };
  let head = "", files: string[] = [], step = `${a.ref} could not be read`, root: string | null = null;
  try {
    head = git(["rev-parse", "-q", "--verify", `${a.ref}^{commit}`]).trim();
    step = "no base commit is recorded, so the added lines are not known"; if (!a.base || !/^[0-9a-f]{40,64}$/.test(a.base)) throw new Error(step);
    step = `the change since ${a.base.slice(0, 12)} could not be read`;
    const net = changed(a.base, head); files = [...net.keys()];
    const rounds = files.length ? [{ from: a.base, at: head, files: net }] : [];
    step = "the commits this push sends could not be read";
    for (const l of git(["rev-list", "--parents", "--no-merges", head, "--not", a.base, "--remotes=origin"]).split("\n").filter(Boolean)) {
      const [at, from = a.base] = l.split(" ") as [string, string?], own = [...changed(from, at)].filter(([f, c]) => net.get(f)?.now !== c.now);
      const past = own.length ? changed(a.base, at) : null, left = new Map(own.filter(([f]) => past!.has(f))); // a file put back to what the base has adds nothing new
      if (left.size) rounds.push({ from, at, files: left });
    }
    if (files.length > 100) process.stderr.write(`loki: checking ${files.length} changed files for secrets before the push\n`);
    root = mkdtempSync(join(tmpdir(), "loki-push-scan-"));
    for (const [n, r] of rounds.entries()) {
      step = r.at === head ? "the lines this push adds could not be read" : `the lines commit ${r.at.slice(0, 12)} adds could not be read`;
      const lines = addedLines(r.from, r.at), dir = join(root, String(n)), todo: string[] = [];
      for (const [f, c] of r.files) {
        const text = lines.get(`${c.was}..${c.now}`), to = join(dir, f);
        if (text === undefined || !to.startsWith(`${dir}/`)) throw new Error(step); // no diff for a changed file, or a path that leaves the folder: not read, never clean
        if (!text.length && !c.fresh) continue; // only lines were removed
        mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, text.join("\n") + "\n", { flag: "wx" }); todo.push(f); // wx: two names this disk cannot tell apart are not read as one
      }
      step = "the scan stopped with an error";
      const got: typeof found = [], tag = r.at === head ? "" : ` in commit ${r.at.slice(0, 12)}`;
      for (let i = 0; i < todo.length; i += 150) { const part = todo.slice(i, i + 150); await runSecretScan({ repoDir: dir } as RunContext, part, { pushScan: { fresh: part.filter((f) => r.files.get(f)!.fresh) }, ...(a.secretScanShPath ? { secretScanShPath: a.secretScanShPath } : {}) }, got, new Set()); } // in batches: each scan has its own 30 s limit
      for (const c of got) {
        found.push(!tag ? c : { ...c, ...(c.reason ? { reason: `${c.reason}${tag}` } : {}), ...(c.secret_matches ? { secret_matches: c.secret_matches.map((m) => `${m}${tag}`) } : {}) });
        for (const n of c.secret_names ?? []) if (!tag || !net.has(n)) names.add(`${n}${tag}`);
        for (const p of c.possible_secrets ?? []) possible.add(`${p}${tag}`);
      }
      if (got.some((c) => c.result === "fail")) break; // refused already: an older version of the same line is not listed again
    }
  } catch { gaps.push(step); } finally { if (root) rmSync(root, { recursive: true, force: true }); }
  for (const c of found) if (c.result === "not_run") gaps.push(c.reason ?? "secret-scan.sh not found");
  const named = names.size ? `no secret was found, but the name of ${[...names].join(", ")} looks like a secret file` : "";
  const bad = found.filter((c) => c.result === "fail"), result = bad.length ? "fail" as const : gaps.length ? "not_run" as const : "pass" as const, reason = (bad.length ? bad.map((c) => c.reason ?? "") : gaps.length ? [...new Set(gaps)] : [named]).filter(Boolean).join("; ");
  const check = { name: "security scan", cmd: "secret-scan.sh", result, duration_s: (Date.now() - t0) / 1000, before_push: true, head_sha: head, base_sha: a.base ?? null, files: files.length, ...(reason ? { reason } : {}), ...(bad.length ? { secret_matches: bad.flatMap((c) => c.secret_matches ?? []) } : {}), ...(names.size ? { secret_names: [...names] } : {}), ...(possible.size ? { possible_secrets: [...possible] } : {}) };
  const refusal = secretPushRefusal({ checks: [check] }, ""), places = [...possible];
  if (places.length && !refusal) process.stderr.write(`loki: ${places.slice(0, 10).join(", ")}${places.length > 10 ? ` and ${places.length - 10} more` : ""} may hold a secret (no known key format, so the push goes on): read ${places.length > 1 ? "those lines" : "that line"}\n`);
  return { check, refusal: refusal && { ...refusal, command: `git push -u origin ${a.branch}` }, note: result === "not_run" ? `not run: security scan (${reason})` : result === "pass" && named ? `security scan: ${named}` : null };
}
/** PUSH-SCAN: the one line printed when the push goes on with a note (an unfinished scan, or a secret-like file name). */
export const pushScanNoteLine = (note: string, branch: string): string => `loki: ${note}; pushing ${branch} anyway, so check the diff for secrets before you merge\n`;
/** PUSH-SCAN for a push with no run context of its own (a combined or program branch, a slice, the knowledge file): scan, then runPushPr. A match is a
 *  failed push with the refusal line as its reason; a note prints its line and opens a draft. */
export async function runScannedPushPr(a: Parameters<typeof runPushPr>[0] & { scanBase: string | null | undefined }): Promise<PushPrResult & { draft?: boolean }> {
  const { scanBase, ...p } = a, scan = await scanBeforePush({ repoDir: a.repoDir, base: scanBase, ref: a.src ?? `refs/heads/${a.branch}`, branch: a.branch });
  if (scan.refusal) return { ok: false, reason: (await import("./seal.ts")).secretPushLine(scan.refusal) };
  if (scan.note) process.stderr.write(pushScanNoteLine(scan.note, a.branch));
  const draft = p.draft || scan.note !== null;
  return { ...runPushPr({ ...p, draft }), draft };
}
/** M-21 N3: replace a reused PR's body (and title) and mark it ready through engine10-push.sh pr-ready (same pinned origin and token scoping as push-pr); keepDraft only replaces. */
export function runPrReady(a: { repoDir: string; branch: string; bodyFile: string; url: string; pinnedOrigin: string; scriptPath?: string; env?: NodeJS.ProcessEnv; keepDraft?: boolean; title?: string }): { ok: true } | { ok: false; reason: string } {
  const env = a.env ?? pushEnv(a.repoDir, a.pinnedOrigin);
  const r = spawnBounded([a.scriptPath ?? DEFAULT_PUSH_SH, "pr-ready", a.repoDir, a.branch, a.bodyFile, a.url, ...(a.keepDraft ? ["--keep-draft"] : []), ...(a.title ? ["--title", a.title] : [])], env); // #687: a continued draft keeps its draft state until a run proves it
  if (r.status !== 0) return { ok: false, reason: failReason("engine10-push.sh", "pr-ready", r) };
  return { ok: true };
}
/** RECEIPT-STATUS: the commit status loki/receipt on `sha`, through the push script with the same pinned origin and token scoping as push-pr.
 *  False when it was not set (a GitLab origin, a sha that is not 40 hex, or a failed call). Never throws. */
export function runReceiptStatus(a: { repoDir: string; sha: string; state: "success" | "failure" | "pending"; description: string; pinnedOrigin: string; scriptPath?: string; env?: NodeJS.ProcessEnv }): boolean {
  if (isGitlabOrigin(a.pinnedOrigin) || !SHA_RE.test(a.sha)) return false;
  try { return spawnBounded([a.scriptPath ?? DEFAULT_PUSH_SH, ...pushArgv({ cmd: "status", sha: a.sha, state: a.state, description: a.description.slice(0, 140), context: "loki/receipt" })], a.env ?? pushEnv(a.repoDir, a.pinnedOrigin)).status === 0; } catch { return false; }
}
function briefSection(ctx: PrContext): string {
  const o = ctx.outputs();
  const base = String((o.intake as { base_sha?: unknown } | undefined)?.base_sha ?? ctx.baseSha ?? "");
  try { return "\n" + renderBrief({ repoDir: ctx.repoDir, baseSha: base, plan: (o.plan as { plan?: string } | undefined)?.plan ?? null, facts: hooks.briefFacts?.(ctx.outputs(), ctx.runId, ctx.runDir) }); } catch { return ""; }
}
/** MASS-1: name the issue this run worked, so GitHub links the PR and `loki issues run` reruns find it. Only a strict  owner/repo and an integer number from the supervisor-fetched issue.json reach the body; VERIFIED closes on merge. */
export function issueLink(runDir: string, verdict: Verdict): string {
  try {
    const i = JSON.parse(readFileSync(join(runDir, "issue.json"), "utf8")) as { repo?: unknown; number?: unknown };
    const ok = typeof i.repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(i.repo) && Number.isInteger(i.number) && (i.number as number) > 0;
    return ok ? `\n${verdict === "VERIFIED" ? "Closes" : "Refs"} ${i.repo as string}#${i.number as number}\n` : "";
  } catch { return ""; }
}
/** FireLater#21: the PR title says what changed: the slice title with its epic reference "(#21 s2)", else the issue title "(#24)", else the task's
 *  first line; the outcome once, as a "[PARTIAL]" prefix, or "[FAILED: <first failing check> +N]" (a VERIFIED PR carries none); never the run id (it is in the body and the branch). Clipped
 *  at a word boundary to TITLE_MAX characters. Task and issue text are untrusted: one line, control characters dropped. */
const TITLE_MAX = 100;
/** FAILED-PR: the "[FAILED: ...]" title label: the first failing blocking check (clipped to 40 characters) and how many more fail. */
export function failedLabel(failing: readonly string[]): string {
  const first = (failing[0] ?? "").replace(/[\u0000-\u001f\u007f\[\]]+/g, " ").replace(/\s+/g, " ").trim(), cut = first.length > 40 ? `${first.slice(0, 37)}...` : first;
  return cut ? `[FAILED: ${cut}${failing.length > 1 ? ` +${failing.length - 1}` : ""}] ` : "[FAILED] ";
}
export function prTitle(verdict: Verdict, runDir: string, task: string, failing: readonly string[] = [], display: string | null = null): string { // #760 F2: display is the display label of a PARTIAL receipt
  const one = (t: string): string => t.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const first = one(task.split("\n").find((l) => l.trim() !== "") ?? "").replace(/^#+\s*/, ""), slice = parseSliceHead(first);
  let what = slice?.title ?? "", ref = slice ? ` (#${slice.n} ${slice.id})` : "";
  if (!slice) {
    try { const i = JSON.parse(readFileSync(join(runDir, "issue.json"), "utf8")) as { title?: unknown; number?: unknown }; if (typeof i.title === "string" && one(i.title)) { what = one(i.title); ref = Number.isInteger(i.number) && (i.number as number) > 0 ? ` (#${i.number as number})` : ""; } } catch { /* a text task has no issue.json */ }
    if (!what) what = taskTitle(task, readJudgedSize(runDir)?.title); // CLEAN-TITLE: a text task's PR gets the intake title (the model's, else the first clause), never a 90-word line
  }
  const head = verdict === "PARTIAL" ? (display === DISPLAY_READY ? `[${DISPLAY_READY}] ` : "[PARTIAL] ") : verdict === "FAILED" ? failedLabel(failing) : verdict === "SPEC_CONFLICT" ? "[NEEDS ANSWER] " : "", room = TITLE_MAX - head.length - ref.length;
  if (!what) return `${head}Loki change${ref}`;
  const cps = Array.from(what), cut = cps.length <= room ? what : ((short) => `${short.replace(/\s+\S*$/, "") || short}...`)(cps.slice(0, room - 3).join("")); // code points: a surrogate pair is never split
  return `${head}${cut}${ref}`;
}
/** The label a person can act on without reading the code, and its GitHub label name and color. */
export const LOKI_LABELS = { safe: { name: "loki: safe to merge", color: "0E8A16", description: "Loki checked every acceptance line of the issue by running the change" }, needs: { name: "loki: needs you", color: "D93F0B", description: "Loki could not prove every acceptance line; the pull request says which" }, ready: { name: "loki: ready for review", color: "FBCA04", description: "Every acceptance line is met; a few items need a person to check them; the pull request lists them" } } as const;
/** The label for a verdict: only a VERIFIED run is ever green; a PARTIAL run whose display label is READY FOR REVIEW is "ready for review"; a failed, blocked, partial or unfinished run is "needs you". */
export const lokiLabelFor = (verdict: string, display: string | null = null): (typeof LOKI_LABELS)["safe" | "needs" | "ready"] => (verdict === "VERIFIED" ? LOKI_LABELS.safe : verdict === "PARTIAL" && display === DISPLAY_READY ? LOKI_LABELS.ready : LOKI_LABELS.needs);
/** DELIVER-WHAT-EXISTS: the honest state a draft leads with when the run did not finish. A blocked run: the one question and the command that answers it,
 *  then what is done and what is open. A run with no sealed receipt: that it stopped, why, that nothing is proven, and the command to go on. "" for every other
 *  run (a sealed FAILED or PARTIAL run keeps its own head; stopSection adds why it stopped). */
export interface RunState { verdict: Verdict; sealed: boolean; runId: string; question: string | null; reason: string; next: string; done: string[]; open: string[]; card?: QuestionCard | null; // #746 card: the plain question
  held?: { kind: "question" | "not_here"; spentUsd: number | null; where: string | null } | null } // RELEASE A: the run stopped at the understand step, before any session changed code
/** RELEASE A HELD RUN: the head of a run the understand step stopped before any code was changed: the one question with why it matters, its choices, the answer
 *  command, the money spent so far and what happens next. A request for another repository says where the work belongs. */
function heldHead(s: RunState, c: QuestionCard, h: NonNullable<RunState["held"]>, raw: string): string {
  const spent = h.spentUsd === null ? "Spent so far: not metered." : `Spent so far: $${h.spentUsd.toFixed(2)}.`;
  const why = h.kind === "not_here" ? `Why: ${h.where ?? "the request names code that is not in this repository"}.` : "Why it matters: the answer decides what gets built, and nothing in the request or the repository settles it.";
  return ["## Loki stopped before changing any code and needs one answer", c.summary, "", why, ...(c.choices.length ? ["", ...c.choices.map((x, i) => `${i + 1}. ${x}`)] : []), "", "Answer it with one of:", "",
    ...(c.choices.length ? [`loki answer ${s.runId} --choice <number>`] : []), ...(c.decidable ? [`loki answer ${s.runId} --decide`] : []), `loki answer ${s.runId} --text "<your decision>"`, "",
    spent, "The run then goes on with your answer. Opened as a draft so the question is visible; there is no change to review yet.", "",
    "<details><summary>Details</summary>", "", raw, "", "</details>", ""].join("\n") + "\n";
}
export function stateHead(s: RunState): string {
  const clip = (r: string, n = 160): string => { const t = r.replace(/[\r\n]+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 3)}...` : t; };
  const list = (xs: string[], none: string): string[] => (xs.filter((x) => x.trim() !== "").length ? [...xs.filter((x) => x.trim() !== "").slice(0, 10).map((x) => `- ${clip(x)}`), ...(xs.length > 10 ? [`- (+${xs.length - 10} more)`] : [])] : [`- ${none}`]);
  const c = s.card, raw = clip(s.question ?? (s.reason || "see the receipt"), 600);
  if (s.verdict === "SPEC_CONFLICT" && c && s.held) return heldHead(s, c, s.held, raw);
  if (s.verdict === "SPEC_CONFLICT" && c) return ["## Loki needs one answer", c.summary, ...(c.choices.length ? ["", ...c.choices.map((x, i) => `${i + 1}. ${x}`)] : []), "", "Answer it with one of:", "",
    ...(c.choices.length ? [`loki answer ${s.runId} --choice <number>`] : []), ...(c.decidable ? [`loki answer ${s.runId} --decide`, "(Loki picks the safest option from the issue and the project and says what it chose; the run is then labelled PARTIAL until you confirm it.)"] : []), `loki answer ${s.runId} --text "<your decision>"`, "",
    "<details><summary>Details</summary>", "", raw, "", "</details>", "",
    "The run then continues on this branch from where it stopped. Opened as a draft so the work that exists is visible; it is not ready to merge.", "",
    "## What is done", ...list(s.done, "nothing is recorded"), "", "## What is open", "- the question above", ...list(s.open, "nothing else is recorded").filter((l) => l !== "- nothing else is recorded"), ""].join("\n") + "\n";
  if (s.verdict === "SPEC_CONFLICT") return ["## Loki needs one answer", raw, "", "Answer it with:", "", `loki answer ${s.runId} --text "<your decision>"`, "",
    "The run then continues on this branch from where it stopped. Opened as a draft so the work that exists is visible; it is not ready to merge.", "",
    "## What is done", ...list(s.done, "nothing is recorded"), "", "## What is open", "- the question above", ...list(s.open, "nothing else is recorded").filter((l) => l !== "- nothing else is recorded"), ""].join("\n") + "\n";
  if (s.verdict === "FAILED" && !s.sealed) return ["## This run stopped before it finished", `Why it stopped: ${clip(s.reason || "the engine ended before sealing a receipt", 400)}.`,
    "No receipt was sealed, so nothing in this change is proven. Opened as a draft so the work that exists is not lost; it is not ready to merge.", "", "To continue, run the task again (a stopped run without a receipt cannot be resumed; this branch keeps what it had written):", "", s.next, "",
    "## What is done", ...list(s.done, "nothing is recorded"), "", "## What is open", ...list(s.open, "everything: no check result was sealed"), ""].join("\n") + "\n";
  return "";
}
/** #746: a run the person asked Loki to decide: what it was asked, what it chose and why, and what it changed outside the plan or removed (measured
 *  from git). "" when the run decided nothing. The run is PARTIAL (seal's open-note rule): this pull request is where the person confirms the choice. */
export function decidedSection(implement: Record<string, unknown> | undefined): string {
  const xs = (Array.isArray(implement?.["never_stop"]) ? (implement!["never_stop"] as Record<string, unknown>[]) : []).filter((x) => x && x["decided"] === true);
  if (!xs.length) return "";
  const one = (v: unknown): string => String(v ?? "").replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim().slice(0, 400);
  const files = (k: string, v: unknown): string[] => (Array.isArray(v) && v.length ? [`- ${k}: ${v.slice(0, 20).map((f) => `\`${one(f)}\``).join(", ")}${v.length > 20 ? ` and ${v.length - 20} more` : ""}`] : []);
  return ["## Loki decided this for you", ...xs.flatMap((x) => [`- The question: ${one(x["conflict"])}`, x["assumption"] ? `- Loki chose: ${one(x["assumption"])}` : "- Loki did not say what it chose. Read the diff before merging.", ...files("Changed outside the plan scope", x["out_of_scope"]), ...files("Removed or put back to base", x["removed"])]),
    "", "If this is not what you want, close this pull request and run `loki start` again with the choice written in the task.", ""].join("\n") + "\n";
}
/** Why a sealed run that is not VERIFIED stopped at the cost or time cap, and how to go on; "" when no cap was hit. Placed after the run's own head. */
export function stopSection(verdict: Verdict, sealed: boolean, capHit: boolean, next: string): string {
  return sealed && capHit && verdict !== "VERIFIED" && verdict !== "ALREADY_SATISFIED" ? ["## Why the run stopped", "cost/time cap reached: the stages that had not run by then did not run.", "", `To continue: ${next}`, ""].join("\n") + "\n" : "";
}
/** The first thing in the pull request: Loki's label, then each of the issue's own acceptance lines as met or not, with the evidence. "" when the receipt has no acceptance record. */
export function acceptanceHead(verdict: Verdict, receipt: Record<string, unknown> | null, labelled = false): string { // labelled: the display head above already names the label
  const rows = Array.isArray(receipt?.["issue_acceptance"]) ? (receipt!["issue_acceptance"] as { line?: unknown; status?: unknown; evidence?: unknown; reason?: unknown; optional?: unknown; note?: unknown; by?: unknown; disputed?: unknown; question?: unknown }[]) : [];
  if (rows.length === 0) return "";
  const qs = (Array.isArray(receipt?.["not_proven"]) ? (receipt!["not_proven"] as unknown[]) : []).filter((n): n is string => typeof n === "string" && /\bQUESTION:/.test(n)).map((n) => n.toLowerCase()), asked = (line: unknown): boolean => { const k = String(line ?? "").toLowerCase().slice(0, 60).trim(); return k !== "" && qs.some((q) => q.includes(k)); }; // REVIEW-CONVERGE: a met line the reviewer put to the person as a question
  const clip = (s: unknown): string => { const t = String(s ?? "").replace(/[\r\n|]+/g, " ").trim(); return t.length > 220 ? `${t.slice(0, 217)}...` : t; }; // the rows arrive masked (seal.ts maskRows, #682), so this display cut needs no mask of its own
  const metRows = rows.filter((r) => r.status === "met"), met = metRows.length, safe = verdict === "VERIFIED", dis = metRows.filter((r) => r.disputed === true).length, und = metRows.filter((r) => r.disputed !== true), ch = und.filter((r) => r.by === "change").length, bf = und.filter((r) => r.by === "before").length, plain = met - dis - ch - bf, open = rows.length - met;
  const headline = dis > 0 ? [`${met - dis} of ${rows.length} acceptance lines ${met - dis === 1 ? "is" : "are"} met and undisputed`, ...(ch ? [`${ch} met by this change`] : []), ...(bf ? [`${bf} already met before it`] : []), ...(ch + bf > 0 && plain ? [`${plain} met, not compared with the code before the change`] : []), `${dis} disputed by the reviewer`, ...(open ? [`${open} not met (each says why)`] : [])].join("; ") + "." : ch + bf === 0 ? (safe ? `Every acceptance line is met (${met} of ${rows.length}), each with what proved it.` : `${met} of ${rows.length} acceptance lines are met. The ones that are not say why.`) : [`${ch} of ${rows.length} acceptance lines ${ch === 1 ? "is" : "are"} met by this change`, ...(bf ? [`${bf} already met before it`] : []), ...(plain ? [`${plain} met, not compared with the code before the change`] : []), ...(open ? [`${open} not met (each says why)`] : [])].join("; ") + ".";
  return [labelled ? "## Acceptance lines" : `## Loki: ${safe ? "safe to merge" : "needs you"}`, headline, "", receipt?.["issue_acceptance_source"] === "plan" ? "| Acceptance line (written by Loki from the issue, which has no checklist) | Status | Evidence or reason |" : "| Acceptance line (the issue's own words) | Status | Evidence or reason |", "|---|---|---|",
    ...rows.map((r) => `| ${clip(r.line)} | ${r.status === "met" ? (r.question ? "met by the checks, with a question for you" : r.disputed === true ? "met by Loki's checks; the reviewer says not met" : asked(r.line) ? "met by the checks, questioned by the reviewer (see the question)" : r.by === "change" ? "met by this change" : r.by === "before" ? "already met before this change" : "met") : r.optional === true ? "optional, not done" : r.status === "unmet" ? "NOT MET" : "not checked"} | ${clip(r.status === "met" && r.question ? `question: ${String(r.question)}; ${String(r.evidence ?? "")}` : r.status === "met" ? `${String(r.evidence ?? "")}${r.note ? ` (${String(r.note)})` : ""}` : r.reason ?? (r.status === "not_checked" ? "the check gave no answer for this line" : ""))} |`), ""].join("\n") + "\n";
}
/** What the reviewer found, in the reviewer's words (receipt review.findings): at most 12, then how many more the receipt holds. "" when there is none. */
export function reviewFindingsSection(receipt: Record<string, unknown> | null): string {
  const f = (receipt?.["review"] as { findings?: unknown } | undefined)?.findings, list = Array.isArray(f) ? f.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
  if (list.length === 0) return "";
  return ["## What the reviewer found", ...list.slice(0, 12).map((r) => `- ${quoteSafe(r)}`), ...(list.length > 12 ? [`- (+${list.length - 12} more in the receipt)`] : []), ""].join("\n") + "\n";
}
/** E10 DRIFT and TEST WEAKENING (receipt drift, test_weakening): report-only sections, "" when the receipt holds neither. Drift lists what the session decided alone, did differently, or left; the label is not read from it. */
export function driftSection(receipt: Record<string, unknown> | null): string {
  const d = receipt?.["drift"] as { decided_on_its_own?: unknown; done_differently?: unknown; asked_but_missing?: unknown; closing_table?: unknown; contract?: unknown } | undefined, w = receipt?.["test_weakening"] as { findings?: unknown } | undefined;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);
  const part = (h: string, items: string[]): string[] => (items.length ? [`**${h}**`, ...items.slice(0, 8).map((x) => `- ${quoteSafe(x)}`), ...(items.length > 8 ? [`- (+${items.length - 8} more in the receipt)`] : []), ""] : []);
  const fs = Array.isArray(w?.findings) ? (w!.findings as { file?: unknown; line?: unknown; kind?: unknown }[]).filter((f) => typeof f?.file === "string") : [];
  const out = [...(d ? ["## Drift from the issue (report only)", ...(d.closing_table === "none" && d.contract === true ? ["The session left no closing table, so these come from the acceptance check and the scope notes only.", ""] : []), ...part("Decided on its own", list(d.decided_on_its_own)), ...part("Done differently than asked", list(d.done_differently)), ...part("Asked but missing", list(d.asked_but_missing))] : []), ...(fs.length ? ["## Existing tests the change weakened", ...fs.slice(0, 12).map((f) => `- ${String(f.file)}:${Number(f.line) || 0} ${String(f.kind).replace(/_/g, " ")}`), ...(fs.length > 12 ? [`- (+${fs.length - 12} more in the receipt)`] : []), ""] : [])];
  return out.length ? out.join("\n") + "\n" : "";
}
/** Puts Loki's label on the pull request and on the issue it works (created if the repository lacks it; the other label removed). Best effort: a miss is returned as a note, never a failed stage. */
export function applyLokiLabel(a: { verdict: Verdict; url: string; runDir: string; env: NodeJS.ProcessEnv; timeoutMs: number; display?: string | null }): string | null {
  const repo = /github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(a.url)?.[1]; if (!repo) return null; // GitHub pull requests only
  const want = lokiLabelFor(a.verdict, a.display ?? null), ready = want === LOKI_LABELS.ready, drops = [LOKI_LABELS.safe, LOKI_LABELS.needs, LOKI_LABELS.ready].filter((l) => l !== want);
  const gh = (args: string[]): boolean => { try { return spawnSync("gh", args, { env: a.env, encoding: "utf8", timeout: a.timeoutMs, killSignal: "SIGKILL" }).status === 0; } catch { return false; } };
  for (const l of ready ? [LOKI_LABELS.safe, LOKI_LABELS.needs, LOKI_LABELS.ready] : [LOKI_LABELS.safe, LOKI_LABELS.needs]) gh(["label", "create", l.name, "--repo", repo, "--color", l.color, "--description", l.description, "--force"]); // the third label is created only when used; every other Loki label is removed, so a continued pull request never keeps a stale one
  const onPr = gh(["pr", "edit", a.url, "--add-label", want.name]); for (const drop of drops) gh(["pr", "edit", a.url, "--remove-label", drop.name]);
  let issue: number | null = null; try { const i = JSON.parse(readFileSync(join(a.runDir, "issue.json"), "utf8")) as { repo?: unknown; number?: unknown }; if (i.repo === repo && Number.isInteger(i.number)) issue = i.number as number; } catch { /* a text goal has no issue */ }
  if (issue !== null) { gh(["issue", "edit", String(issue), "--repo", repo, "--add-label", want.name]); for (const drop of drops) gh(["issue", "edit", String(issue), "--repo", repo, "--remove-label", drop.name]); }
  return onPr ? null : `label "${want.name}" not set on the pull request`;
}
/** PR-FIRST-1: a PARTIAL PR leads with what is unproven (first 10 reasons plus the total), above the reviewer body. Empty for every other verdict.
 *  Q1 PROVE: when the receipt carries a prove record (issue runs on claude), its table (ask, command, result) comes first in this same section, on a
 *  VERIFIED PR too, where it is the section's only content. No prove record: the section is byte-identical to before. */
export function partialHead(verdict: Verdict, notProven: string[], prove?: unknown): string {
  const np = verdict === "PARTIAL" ? notProven.filter((r) => r.trim() !== "") : [], table = verdict === "PARTIAL" || verdict === "VERIFIED" ? proveTable(prove) : [];
  if (np.length === 0 && table.length === 0) return "";
  const clip = (r: string): string => (r.length > 160 ? `${r.slice(0, 157)}...` : r);
  if (np.length === 0) return [`## Proven by running`, `Each ask the issue makes was run by a script a separate session wrote, against a fresh environment built by the repository's own setup path:`, ...table].join("\n") + "\n";
  return [`## Not proven`, `This run sealed PARTIAL: ${np.length} thing${np.length === 1 ? " is" : "s are"} not proven. Opened as a draft so the work is reviewable.`, ...(table.length ? ["", ...table] : []), ...np.slice(0, 10).map((r) => `- ${clip(r)}`), ...(np.length > 10 ? [`- (+${np.length - 10} more, total ${np.length}; the full list is in the receipt)`] : []), ""].join("\n") + "\n";
}
/** RECEIPT-STATUS (#760 F2 decision 4): the loki/receipt commit status. success only for a VERIFIED non-draft; pending for a PARTIAL receipt whose
 *  display label is READY FOR REVIEW (pending never satisfies a required check and is not shown red); failure for everything else. */
export function receiptStatusOf(verdict: Verdict, draft: boolean, dl: DisplayLabel | null, receiptSha: string | null): { state: "success" | "pending" | "failure"; description: string } {
  const sha12 = (receiptSha ?? "").slice(0, 12);
  if (verdict === "VERIFIED" && !draft) return { state: "success", description: `Loki run ${verdict}${sha12 ? `, receipt sha256:${sha12}` : ""}` };
  if (verdict === "PARTIAL" && dl?.label === DISPLAY_READY) return { state: "pending", description: `ready for review: ${dl.items.length} item(s) to check` };
  return { state: "failure", description: `Loki run ${verdict}${sha12 ? `, receipt sha256:${sha12}` : ""}` };
}
/** #760 F2: the head of a PARTIAL pull request: the display label and its reason, the items to check (one line each: what, file, the one thing
 *  to do), the prove table when there is one, then everything that holds nothing in a collapsed section. Replaces partialHead when a display label is set. */
export function displayHead(dl: DisplayLabel, notProven: readonly string[], prove?: unknown): string {
  const clip = (r: string): string => (r.length > 220 ? `${r.slice(0, 217)}...` : r), table = proveTable(prove), held = new Set(dl.items.map((i) => i.raw));
  const rest = [...dl.rest, ...notProven.filter((l) => l.trim() !== "" && !held.has(l) && !dl.rest.includes(l) && !dl.items.some((i) => i.raw === l || (i.file !== null && l.endsWith(`: ${i.file}`))))]; // dl.rest: the receipt's lines that hold nothing; then this stage's own notes
  const items = dl.items.slice(0, 10).map((i) => `- ${i.kind === "review question" ? quoteSafe(itemLine(i)).slice(0, 900) : clip(quoteSafe(itemLine(i)))}`), more = dl.items.length > 10 ? [`- (+${dl.items.length - 10} more in the receipt)`] : [];
  const why = dl.reason ? `${dl.reason.charAt(0).toUpperCase()}${dl.reason.slice(1)}.` : "";
  return [`## Loki: ${dl.label}`, why, ...(items.length ? ["", dl.label === DISPLAY_READY ? "Check these before you merge:" : "What holds it:", ...items, ...more] : []), "", ...(table.length ? [...table, ""] : []),
    ...(rest.length ? [`<details><summary>${holdsNothingText(rest)} that hold nothing</summary>`, "", ...rest.slice(0, 40).map((l) => `- ${clip(quoteSafe(l))}`), ...(rest.length > 40 ? [`- (+${rest.length - 40} more in the receipt)`] : []), "", "</details>", ""] : [])].join("\n") + "\n";
}
/** FAILED-PR: a FAILED PR leads with the blocking checks that still fail and what is unproven, above the reviewer body. Empty for every other verdict. */
export function failedHead(verdict: Verdict, failing: readonly string[], notProven: string[]): string {
  if (verdict !== "FAILED") return "";
  const clip = (r: string): string => (r.length > 160 ? `${r.slice(0, 157)}...` : r), np = notProven.filter((r) => r.trim() !== "");
  const why = failing.length ? `${failing.length} blocking check${failing.length === 1 ? " still fails" : "s still fail"}` : "the run did not prove the change";
  return [`## Failing checks`, `This run sealed FAILED: ${why}. Opened as a draft so the committed work is visible; it is not ready to merge until these pass.`, ...failing.slice(0, 10).map((c) => `- ${clip(c)}`), ...(failing.length > 10 ? [`- (+${failing.length - 10} more)`] : []), "",
    ...(np.length ? [`## Not proven`, ...np.slice(0, 10).map((r) => `- ${clip(r)}`), ...(np.length > 10 ? [`- (+${np.length - 10} more, total ${np.length}; the full list is in the receipt)`] : []), ""] : [])].join("\n") + "\n";
}
/** PR-BASE rule 2, the check before a pull request is opened, never skipped: the files and commits it would hold against its target must be the
 *  ones the run measured (util/base_guard.ts prScope; the target is fetched first). The seal makes the same measurement and holds its own label,
 *  so this is the backstop for what changed between the seal and the push (the target moved, a commit was added): a pull request that would merge
 *  anything else is never opened green. It opens as a draft with the reason first, and, when the receipt carries the seal's own measurement (pr_base), says the receipt was sealed before that. */
export function prScopeGate(ctx: PrContext, sealed: Verdict, sealedNotes: readonly string[], sealMeasured: boolean): { verdict: Verdict; notProven: string[]; line: string; scope: PrScope } {
  const b = stackBase(process.env), o = ctx.outputs();
  const baseSha = String((o.intake as { base_sha?: unknown } | undefined)?.base_sha ?? ctx.baseSha ?? "");
  const scope = prScope(ctx.repoDir, { target: b === null ? null : prTargetRef(ctx.repoDir, b), baseSha, head: `refs/heads/${ctx.branch}` }); // the branch the push sends, whatever the checkout is on
  const line = `\n${prScopeLine(scope)}\n`;
  if (scope.ok) return { verdict: sealed, notProven: [], line, scope };
  const capped = sealed === "VERIFIED", after = capped && sealMeasured; // after: the receipt holds pr_base, so the seal measured a match and the difference appeared afterwards; without it the seal never measured
  const reason = after ? `${scope.reason!}; the receipt was sealed before the target or the branch changed, so the label is not carried and this is a draft` : scope.reason!;
  return { verdict: capped ? "PARTIAL" : sealed, notProven: sealedNotes.includes(scope.reason!) ? [] : [reason], line: after ? `${line}The receipt was sealed before the pull request's target or branch changed: its label describes ${scope.measured_files ?? "an unknown number of"} files, not what this pull request would merge.\n` : line, scope };
}
/** BASE-SYNC (#762) step 5, just before the pull request is opened or updated: does the branch still merge into its target? A conflict holds the label
 *  (never VERIFIED), leads the not-proven list and is the body's first line. Unknown (target unreadable) is recorded and said nowhere else. Never throws. */
export function prMergeGate(repoDir: string, runDir: string, head: string, target: string, sealed: readonly string[]): { hold: boolean; notProven: string[]; bodyLead: string; line: string | null } {
  try {
    if (!target || target === "unresolved") return { hold: false, notProven: [], bodyLead: "", line: null };
    const ms = mergeState(repoDir, head, target); writeMergeFact(runDir, ms, "pr");
    if (ms.state !== false) return { hold: false, notProven: [], bodyLead: "", line: mergeLine(ms) };
    const note = mergeHoldNote(ms);
    return { hold: true, notProven: sealed.includes(note) ? [] : [note], bodyLead: `**${mergeLine(ms)}.** This branch does not merge into its target; resolve the conflicts before anything else.\n\n`, line: mergeLine(ms) };
  } catch { return { hold: false, notProven: [], bodyLead: "", line: null }; }
}
export async function runPr(ctx: PrContext, signal: AbortSignal, opts: PrOptions = {}): Promise<StageResult> {
  if (signal.aborted) return { status: "failed", data: {}, reason: "aborted before pr started" };
  const pinnedOrigin = ctx.pinnedOrigin;
  if (!pinnedOrigin) return { status: "failed", data: {}, reason: "no pinned origin: refusing to push (Rule of Two)" };
  const seal = (ctx.outputs().seal ?? {}) as { verdict?: Verdict; not_proven?: string[]; receipt_path?: string; receipt_sha256?: string; signed?: boolean; route_line?: string; mutation_line?: string };
  // PUSH-SCAN: before anything leaves the machine, on every route that ends here (the live run, a resumed run, a publish of a finished run). A secret match
  // verify recorded refuses again; anything else is scanned now, a pass verify recorded included: the commit can hold what verify never saw (a restored
  // stash, the backstop commit). A scan that could not finish holds the label like a high-tier one: PARTIAL, a draft, the reason first. A file that only has
  // a secret-like name opens a draft that says so and keeps the label.
  const sl = await import("./seal.ts"), vdone = ctx.outputs().verify as Record<string, unknown> | undefined, scanBase = (ctx.outputs().intake as { base_sha?: unknown } | undefined)?.base_sha ?? ctx.baseSha;
  let refused = sl.secretPushRefusal(vdone, ctx.runId), scanNote: string | null = null, scanGap = false;
  if (!refused) {
    const scan = await scanBeforePush({ repoDir: ctx.repoDir, base: typeof scanBase === "string" ? scanBase : null, ref: `refs/heads/${ctx.branch}`, branch: ctx.branch, secretScanShPath: opts.secretScanShPath });
    ctx.emit("test.result", "pr", scan.check); refused = scan.refusal; scanNote = scan.note; scanGap = scan.check.result === "not_run";
  }
  if (refused) return { status: "failed", data: { push_refused: refused }, reason: sl.secretPushLine(refused) };
  if (scanNote) process.stderr.write(pushScanNoteLine(scanNote, ctx.branch));
  const scopeGate = prScopeGate(ctx, seal.verdict ?? "PARTIAL", seal.not_proven ?? [], (() => { try { return !!seal.receipt_path && "pr_base" in (JSON.parse(readFileSync(seal.receipt_path, "utf8")) as object); } catch { return false; } })()); // PR-BASE: the one call of the pre-open check; an unknown verdict is never treated as VERIFIED (fail-safe)
  const mg = prMergeGate(ctx.repoDir, ctx.runDir, `refs/heads/${ctx.branch}`, scopeGate.scope.target, seal.not_proven ?? []); // BASE-SYNC (#762): the target may have moved during the run; prScopeGate fetched it
  const verdict: Verdict = (mg.hold || scanGap) && scopeGate.verdict === "VERIFIED" ? "PARTIAL" : scopeGate.verdict;
  const notProven = collapseNotProven([...(scanGap && !(seal.not_proven ?? []).includes(scanNote!) ? [scanNote!] : []), ...mg.notProven, ...scopeGate.notProven, ...(seal.not_proven ?? [])]); // FC-OUTCOME-FLOOD: display only; receipt.json keeps the full list
  const capHit = ctx.capHit?.() ?? false;
  const draft = verdict !== "VERIFIED" || scanNote !== null || capHit || process.env.LOKI_PR_DRAFT === "1" || (ctx as PrContext).draft === true; // MASS-1: `loki issues run --draft` asks for drafts only; it never un-drafts
  const base = stackBase(process.env);
  if (base === null) return { status: "failed", data: {}, reason: "LOKI_PR_BASE is not a valid branch name: refusing to push" };
  { // EMPTY-PUSH: never push a branch that changes nothing against the run's base (FireLater#24 on 11.162.0 pushed one, then gh pr create failed); unknown goes on
    const b0 = (ctx.outputs().intake as { base_sha?: unknown } | undefined)?.base_sha, runBase = typeof b0 === "string" && /^[0-9a-f]{40,64}$/.test(b0) ? b0 : typeof ctx.baseSha === "string" && /^[0-9a-f]{40,64}$/.test(ctx.baseSha) ? ctx.baseSha : null;
    if (runBase && diffAgainstBase(ctx.repoDir, runBase, `refs/heads/${ctx.branch}`) === false) { const why = `nothing to push: ${ctx.branch} has no change against the base ${runBase.slice(0, 12)}`, miss = closeRunDraft({ runDir: ctx.runDir, scriptPath: opts.pushScriptPath ?? DEFAULT_PUSH_SH, env: pushEnv(ctx.repoDir, pinnedOrigin), reason: "it made no change against the base branch", timeoutMs: prChildTimeoutMs() }); return { status: "skipped", data: miss ? { not_proven: [miss] } : {}, reason: why }; } // ADR-0007: this run's own draft is closed with one sentence
  }
  { // #230 SEALED-HEAD: a sealed receipt vouches for one head; the branch is published only at that head (or with only this run's sealed Wall files on it).
    // A sealed FAILED run is the one exception: its draft may carry the backstop commit of what the run left uncommitted (supervisor.ts guardedBackstop), and it vouches for nothing.
    const rc = ((): Record<string, unknown> | null => { try { return seal.receipt_path ? JSON.parse(readFileSync(seal.receipt_path, "utf8")) as Record<string, unknown> : null; } catch { return null; } })();
    const hp = rc && seal.verdict !== "FAILED" ? branchHeadProblem(ctx.repoDir, ctx.runId, rc, ctx.branch) : null;
    if (hp) return { status: "failed", data: {}, reason: `${hp}; nothing was pushed` }; // callers add their own lead ("PR not opened: ") and where the work is
  }
  mkdirSync(ctx.runDir, { recursive: true });
  // #687 CONTINUE: a run that continued a draft (commands/issues_run.ts prepareContinue) publishes on that draft's branch, so the same pull request
  // moves: its branch is fast-forwarded from the head the run started on to this run's tip (refused when either moved), never forced.
  const cont = await import("../../commands/issues_run.ts").then((m) => m.readContinue(ctx.runDir)).catch(() => null);
  let pushBranch = ctx.branch;
  if (cont) {
    const tipOf = (r: string): string => { try { return safeGit(ctx.repoDir, ["rev-parse", "-q", "--verify", `${r}^{commit}`]).trim(); } catch { return ""; } };
    const runTip = tipOf(`refs/heads/${ctx.branch}`), was = tipOf(`refs/heads/${cont.branch}`);
    let onTop = false; try { safeGit(ctx.repoDir, ["merge-base", "--is-ancestor", cont.head_sha, runTip]); onTop = runTip !== ""; } catch { onTop = false; }
    if (was !== cont.head_sha) return { status: "failed", data: {}, reason: `continue: ${cont.branch} moved during the run (from ${cont.head_sha.slice(0, 12)} to ${was.slice(0, 12) || "gone"}); nothing pushed, this run's work is on ${ctx.branch}` };
    if (!onTop) return { status: "failed", data: {}, reason: `continue: ${ctx.branch} is not built on the draft head ${cont.head_sha.slice(0, 12)}; nothing pushed, this run's work is on ${ctx.branch}` };
    try { safeGit(ctx.repoDir, ["update-ref", `refs/heads/${cont.branch}`, runTip, cont.head_sha]); } catch { return { status: "failed", data: {}, reason: `continue: could not move ${cont.branch} to ${runTip.slice(0, 12)}; nothing pushed, this run's work is on ${ctx.branch}` }; }
    pushBranch = cont.branch;
  }
  // CLAIM-FENCE (ADR-0007): a claimed run pushes its claim branch (loki/issue-<n>, or the continued draft's branch) leased on its own last pushed tip, as a
  // fast-forward; its local work branch keeps its name. A run branch that does not carry the claim commit releases the claim and publishes as before.
  const im = await import("../../commands/issues_run.ts").catch(() => null), held = im?.heldClaim(ctx.runDir) ?? null, claimNotes: string[] = [];
  let lease: string | undefined, src: string | undefined, claim = held;
  if (held && cont) { if (held.mode === "continue" && held.branch === cont.branch) lease = held.tip; else claim = null; }
  else if (held) {
    const runTip = ((): string => { try { return safeGit(ctx.repoDir, ["rev-parse", "-q", "--verify", `refs/heads/${ctx.branch}^{commit}`]).trim(); } catch { return ""; } })();
    let onClaim = false; try { safeGit(ctx.repoDir, ["merge-base", "--is-ancestor", held.tip, runTip]); onClaim = runTip !== ""; } catch { onClaim = false; }
    if (onClaim) { pushBranch = held.branch; src = `refs/heads/${ctx.branch}`; lease = held.tip; }
    else { const issue = im!.runIssue(ctx.runDir), where = issue ? im!.claimOrigin(ctx.repoDir, issue.repo) : null; const rl = where ? im!.releaseClaim(ctx.runDir, im!.claimSh(ctx.repoDir, where.origin, { scriptPath: opts.pushScriptPath ?? DEFAULT_PUSH_SH })) : null; claimNotes.push(`${ctx.branch} does not carry the claim commit ${held.tip.slice(0, 12)}, so this run publishes on ${ctx.branch}${rl ? `; ${rl.replace(/^loki: /, "")}` : ""}`); claim = null; }
  }
  const replaces = (process.env.LOKI_E10_REPLACES_PR ?? "").trim(), carried = cont ? `\nContinues this draft: Loki run ${ctx.runId} took the ${cont.holds.length} open hold${cont.holds.length === 1 ? "" : "s"} from ${cont.holds_from} as its task and added its commits on top of ${cont.head_sha.slice(0, 12)}. The label below covers the whole pull request, measured from ${String((ctx.outputs().intake as { base_sha?: unknown } | undefined)?.base_sha ?? cont.base_sha).slice(0, 12)}.\n` : PR_URL_RE.test(replaces) ? `\nReplaces ${replaces}: this issue was started over with --fresh. That pull request stays open until you close it.\n` : ""; // #687
  const link = issueLink(ctx.runDir, verdict) + carried;
  const bodyFile = join(ctx.runDir, "pr-body.md");
  const beforeAfter = await beforeAfterBlock(ctx.repoDir, ctx.runDir, ((ctx.outputs().verify?.["changed_files"] ?? []) as unknown[]).map(String), ctx.baseSha, { signal });
  const vo = ctx.outputs().verify as { checks?: unknown; pre_red_checks?: unknown } | undefined, failing = verdict === "FAILED" ? failedCheckNames(vo?.checks, Array.isArray(vo?.pre_red_checks) ? (vo.pre_red_checks as unknown[]).map(String) : []) : []; // FAILED-PR: the final verify's blocking failures
  const sealedReceipt = (() => { try { return seal.receipt_path ? JSON.parse(readFileSync(seal.receipt_path, "utf8")) as Record<string, unknown> : null; } catch { return null; } })();
  // DELIVER-WHAT-EXISTS: a blocked run and a run with no sealed receipt lead with their state; a sealed run that hit the cap says why it stopped after its own head
  const sealedOk = typeof seal.receipt_sha256 === "string" && seal.receipt_sha256 !== "", runEvents = ((): EventEnvelope[] => { try { return readEvents(join(ctx.repoDir, eventsRelPath(ctx.runId))); } catch { return []; } })();
  const intakeOut = ctx.outputs().intake as { base_sha?: unknown } | undefined, baseOf = typeof intakeOut?.base_sha === "string" && SHA_RE.test(intakeOut.base_sha) ? intakeOut.base_sha : null;
  const stat = ((): string => { try { return baseOf ? safeGit(ctx.repoDir, ["diff", "--shortstat", baseOf, ctx.headSha ?? "HEAD", "--", ".", ":(exclude).loki"]).trim() : ""; } catch { return ""; } })();
  const vchecks = (Array.isArray(vo?.checks) ? (vo.checks as { result?: unknown }[]) : []), vpass = vchecks.filter((c) => c.result === "pass").length, vfail = vchecks.filter((c) => c.result === "fail").length;
  const rerun = rerunCommand(ctx.runDir);
  const planEv = runEvents.findLast((e) => (e.type === "stage.completed" || e.type === "stage.skipped") && e.stage === "plan"), codeConflict = runEvents.some((e) => e.type === "stage.completed" && (e.stage === "implement" || e.stage === "fix") && typeof e.data["spec_conflict_reason"] === "string" && e.data["spec_conflict_reason"] !== "");
  const planStop = planEv?.type === "stage.completed" && !codeConflict && typeof planEv.data["spec_conflict_reason"] === "string" && (planEv.data["out_of_repo"] === true || planEv.data["question_blocked"] === true); // RELEASE A: stopped at the understand step, before any session changed code
  const usd = (sealedReceipt?.["cost"] as { usd?: unknown } | undefined)?.usd, heldRun = planStop ? { kind: planEv!.data["out_of_repo"] === true ? "not_here" as const : "question" as const, spentUsd: typeof usd === "number" ? usd : null, where: planEv!.data["out_of_repo"] === true ? String(planEv!.data["spec_conflict_reason"]).replace(/^out-of-repo:\s*/, "").replace(/[\r\n]+/g, " ").slice(0, 400) : null } : null;
  const lead = stateHead({ verdict, sealed: sealedOk, runId: ctx.runId, question: conflictReasonOf(runEvents) ?? null, card: questionOf(runEvents), held: heldRun,
    reason: sealedOk ? "" : notProven.find((n) => /backstop|killed|no receipt|not sealed/i.test(n)) ?? "the engine ended before sealing a receipt", next: rerun,
    done: [stat ? `${stat}, committed on ${ctx.branch}` : `the change is committed on ${ctx.branch}`, vchecks.length ? `checks Loki ran${sealedOk ? "" : " before the stop"}: ${vpass} passed, ${vfail} failed` : "no check result is recorded"],
    open: [...(sealedOk ? [] : failedCheckNames(vo?.checks, Array.isArray(vo?.pre_red_checks) ? (vo.pre_red_checks as unknown[]).map(String) : []).map((c) => `failing when the run stopped: ${c}`)), ...notProven] });
  const dl0 = verdict === "PARTIAL" ? (() => { try { return displayLabel({ ...displayFactsOf(runEvents, sealedReceipt, capHit ? "BUDGET_STOP" : verdict, readMergeState(ctx.runDir)), verdict, prExists: true, prScopeOk: scopeGate.scope.ok !== false, prScopeReason: scopeGate.scope.reason ?? null }); } catch { return null; } })() : null; // #760 F2: display only; the gate's verdict, never the receipt's, so a post-seal demotion is never READY
  const dl = dl0 ? applyAdvice(dl0, await endOfRunAdvice({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "pr", emit: (t, st, d) => ctx.emit(t as "judge", st as "pr" | null, d) }, dl0, notProven)) : null; // JUDGE: the end-of-run advice replaces the fixed next step per held item (display only, null keeps the fixed sentences)
  const stopNote = stopSection(verdict, sealedOk, capHit, `if the cost cap was hit, loki start --max-cost <higher>, then ${rerun}; if the time cap, ${rerun} with more time`);
  const assumed = heldRun ? "" : assumedSection((ctx.outputs().intake as { assumptions?: unknown } | undefined)?.assumptions, planEv?.data["understand"] as { outcome?: unknown; failure?: unknown } | undefined, rerun, { notProven }); // RELEASE A: right after the label, never again for a choice NOT PROVEN lists (the same function writes HANDOFF.md and the terminal lines); a held run asks its question instead
  const reviewerBody = lead + (dl ? displayHead(dl, notProven, sealedReceipt?.["prove"]) + assumed : "") + decidedSection(ctx.outputs().implement as Record<string, unknown> | undefined) + acceptanceHead(verdict, sealedReceipt, dl !== null) + (dl ? "" : partialHead(verdict, notProven, sealedReceipt?.["prove"])) + (lead ? "" : failedHead(verdict, failing, notProven)) + (dl ? "" : assumed) + reviewFindingsSection(sealedReceipt) + driftSection(sealedReceipt) + stopNote + renderReviewerBody({ verdict, draftReason: draftReason(verdict, capHit), notProven, receiptPath: seal.receipt_path ?? null, receiptSha256: seal.receipt_sha256 ?? null, signed: typeof seal.signed === "boolean" ? seal.signed : null, runId: ctx.runId, outputs: ctx.outputs(), sealAccuracy: sealAccuracyOfFile(seal.receipt_path ?? null), receipt: sealedReceipt }); // AWE-3: proof, conventions and cost sections read the sealed receipt
  const tpl = readPrTemplate(ctx.repoDir), shaped = tpl === null ? reviewerBody : applyPrTemplate(reviewerBody, tpl, receiptProof(verdict, ctx.outputs(), seal.receipt_sha256 ?? null)); // no template: today's body, byte-identical
  const scanLead = scanNote && !scanGap ? `**Check this before you merge**: ${quoteSafe(scanNote)}. This pull request is a draft for that reason.\n\n` : scanNote ? `**The security scan did not finish before this branch was pushed** (${quoteSafe(scanNote.replace(/^not run: security scan \(|\)$/g, ""))}). Check the diff for secrets before you merge.\n\n` : "";
  writeFileSync(bodyFile, scanLead + mg.bodyLead + withAiMarker(withSealRoute(shaped, process.env, seal), aiMarkerLine({ runId: ctx.runId, provider: ctx.provider, model: ctx.model })) + intentSection(ctx.outputs().plan ?? planEv?.data) + specPrLine(process.env) + triagePrLine(ctx.outputs().intake) + preflightPrSection(ctx.outputs().intake) + scopeGate.line +evidenceSection(seal.receipt_path) + briefSection(ctx) + beforeAfter + (seal.mutation_line ? `\n${seal.mutation_line}\n` : "") + knowledgePrLine(ctx.runDir) + link + stackSection(process.env, base, link !== "", ctx.repoDir) + (ctx.handoffMd ?? ""), "utf8");
  const title = prTitle(verdict, ctx.runDir, String((ctx.outputs().intake as { task?: unknown } | undefined)?.task ?? ""), failing, dl?.label ?? null); // PR-FIRST-1 prefix, FireLater#21 wording, FAILED-PR check label
  const scriptPath = opts.pushScriptPath ?? DEFAULT_PUSH_SH;
  const env = pushEnv(ctx.repoDir, pinnedOrigin); opts.onSpawnEnv?.(env);
  const pushedSha = ((): string => { try { return safeGit(ctx.repoDir, ["rev-parse", "-q", "--verify", `${src ?? `refs/heads/${pushBranch}`}^{commit}`]).trim(); } catch { return ""; } })();
  const pr = runOnce({ dir: ctx.runDir, key: idempotencyKey("pr", ctx.runId, ctx.branch), keep: (r) => r.ok, post: () => runPushPr({ repoDir: ctx.repoDir, branch: pushBranch, title, bodyFile, draft, pinnedOrigin, base, scriptPath, gitlabScriptPath: opts.gitlabPushScriptPath, env, ...(lease ? { lease } : {}), ...(src ? { src } : {}) }) }); // P12-36: push-pr reuses an existing PR, so a pending replay is duplicate-safe
  if (!pr.ok && pr.lost && claim) { im!.writeClaim(ctx.runDir, { ...claim, released: true }); } // lost: this run no longer holds it, so nothing releases or compares it later
  const holderPr = ((): string => { if (pr.ok || !pr.lost || !claim) return ""; try { const tip = /is at ([0-9a-f]{40,64})/.exec(pr.reason)?.[1] ?? "none", issue = im!.runIssue(ctx.runDir), where = issue ? im!.claimOrigin(ctx.repoDir, issue.repo) : null, h = where ? im!.readHolder({ repoDir: ctx.repoDir, slug: where.slug, branch: pushBranch, tip, env }) : null; return h?.pr ? ` The holder's pull request: ${h.pr.url} (${h.pr.state.toLowerCase()}).` : h?.trailers?.run ? ` The holder is run ${h.trailers.run}, with no pull request yet.` : ""; } catch { return ""; } })(); // the holder's link, read once; a failed read only drops the link
  if (!pr.ok && pr.lost && claim) return { status: "failed", data: { claim_lost: true }, reason: `claim lost: ${pr.reason.replace(/^.*?claim lost: /, "")}.${holderPr} This run stopped before any pull request side effect; its work is kept on ${ctx.branch}. To publish it anyway, take the issue over: loki claim --takeover ${claim.issue}` }; // the one deliberate stop (ADR-0007): the holder's branch is left as it is
  if (!pr.ok) return { status: "failed", data: {}, reason: pr.reason + publishFallback(ctx.runDir, pushBranch, base) };
  const { url, localOk, existing } = pr;
  if (claim && lease && /^[0-9a-f]{40,64}$/.test(pushedSha)) im!.writeClaim(ctx.runDir, { ...claim, tip: pushedSha }); // the run's own last pushed tip: the lease of its next push
  // CLAIM-FENCE side effects (ADR-0007 item 2): before each pull request side effect the claimed branch is read again; once it moved off this run's
  // tip, the run was taken over and makes no further side effect. Read-then-act narrows the window, it does not close it; every side effect is idempotent.
  let fenceNote: string | null = null;
  const stillHeld = (): boolean => {
    if (!claim || !lease || fenceNote) return fenceNote === null;
    const r = spawnBounded([scriptPath, "ref-tip", pushBranch], env), m = /^tip ([0-9a-f]{40,64})$/m.exec(r.stdout ?? ""), gone = r.status === 0 && /^absent$/m.test(r.stdout ?? "");
    if ((m && m[1] !== pushedSha) || gone) { fenceNote = `claim taken over after this run's push: ${pushBranch} is ${gone ? "gone" : `at ${m![1]!.slice(0, 12)}`}, not at this run's ${pushedSha.slice(0, 12)}; no further pull request side effect was made`; }
    return fenceNote === null;
  };
  const contNotes: string[] = []; // #687: the same pull request gets this run's body and title; a draft stays a draft until a run proves it
  if (cont && existing === true && !localOk && stillHeld()) { const rr = runPrReady({ repoDir: ctx.repoDir, branch: pushBranch, bodyFile, url, pinnedOrigin, scriptPath, env, keepDraft: draft, title }); if (!rr.ok) contNotes.push(`the continued pull request kept its old body: ${rr.reason}`); }
  else if (cont && existing === false) contNotes.push(`the draft ${cont.pr_url} was no longer open, so this run opened ${url} from the same branch`);
  else if (!cont && existing === true && !localOk && !isGitlabOrigin(pinnedOrigin) && draftEarlyOn(ctx.repoDir, baseOf ?? ctx.baseSha)) { const rr = runPrReady({ repoDir: ctx.repoDir, branch: pushBranch, bodyFile, url, pinnedOrigin, scriptPath, env, keepDraft: draft, title }); if (!rr.ok) contNotes.push(`the open pull request kept its old body: ${rr.reason}`); } // ADR-0007 pr.draft_early: the one pull request of this branch is rewritten at the end, never a second one
  if (draft && !localOk && !isGitlabOrigin(pinnedOrigin)) recordRunDraft(ctx.runDir, url, pushBranch);
  ctx.emit("pr.opened", "pr", { url, draft, existing });
  const headSha = ctx.headSha ?? safeGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
  const notProvenOut: string[] = [];
  if (ctx.noDeep) notProvenOut.push("commit status loki/deep-verify not set (published after the run; no deep verify follows)");
  else if (verdict === "FAILED" || verdict === "SPEC_CONFLICT") {
    notProvenOut.push(`commit status loki/deep-verify not set (a ${verdict === "FAILED" ? "FAILED" : "blocked"} run gets no deep verify)`); // FAILED-PR: never a pending status nothing will ever resolve
  } else if (localOk) {
    // A local bare origin (the eval harness) has no commit status API.
    notProvenOut.push("commit status loki/deep-verify not set (local origin)");
  } else if (isGitlabOrigin(pinnedOrigin)) { notProvenOut.push("commit status loki/deep-verify not set (gitlab origin)"); } else if (!stillHeld()) { notProvenOut.push("commit status loki/deep-verify not set (the claim was taken over)"); } else if (SHA_RE.test(headSha)) { // engine10-push-gitlab.sh has no status mode; a GitLab sha never reaches the GitHub status call
    const statusShellArgs = pushArgv({ cmd: "status", sha: headSha, state: "pending", description: "Loki 10 deep verify pending" });
    const statusResult = spawnBounded([scriptPath, ...statusShellArgs], env);
    // Non-fatal: the PR is already open. A failed status call is recorded, not a red PR stage.
    if (statusResult.status !== 0) notProvenOut.push("commit status loki/deep-verify not set");
  } else {
    notProvenOut.push("commit status loki/deep-verify not set (HEAD sha not resolvable)");
  }
  if (!localOk && !isGitlabOrigin(pinnedOrigin) && SHA_RE.test(headSha) && stillHeld()) { // RECEIPT-STATUS: the sealed verdict as a commit status on this head, so a branch rule can require it; a later push by anyone has none
    const st = receiptStatusOf(verdict, draft, dl, seal.receipt_sha256 ?? null);
    if (!runReceiptStatus({ repoDir: ctx.repoDir, sha: headSha, state: st.state, description: st.description, pinnedOrigin, scriptPath, env })) notProvenOut.push("commit status loki/receipt not set"); // non-fatal, as the deep-verify status above
  }
  const commentOn = receiptCommentOn(ctx.repoDir, baseOf ?? ctx.baseSha);
  const passport = await buildPassport(ctx.runDir, process.env, { anyVerdict: true, inFlight: true }); // the run is still publishing: no run.completed yet
  const unsigned = commentOn && !localOk ? unsignedReceiptNote(passport) : null; // a local origin has no pull request to comment on
  if (unsigned) { notProvenOut.push(unsigned); ctx.emit("receipt.unsigned", "pr", { reason: unsigned }); } // an unsigned comment is never silent (LOKI_PR_PASSPORT=0 included)
  const receiptComment = renderReceiptComment({
    verdict, draft, draftReason: draftReason(verdict, capHit), notProven: [...notProven, ...notProvenOut],
    receiptSha256: seal.receipt_sha256 ?? null, runId: ctx.runId, mutationProof: seal.mutation_line ?? null, display: dl ? `${dl.label}${dl.reason ? ` (${dl.reason})` : ""}` : null,
    passport,
    costUsd: typeof (sealedReceipt?.["cost"] as { usd?: unknown } | undefined)?.usd === "number" ? (sealedReceipt!["cost"] as { usd: number }).usd : null,
    publicRepo: localOk || isGitlabOrigin(pinnedOrigin) ? null : repoIsPublic(pinnedOrigin, env, prChildTimeoutMs()),
  }); // the same items as the PR body (no new exposure), plus this stage's own commit-status misses
  if (!localOk && !isGitlabOrigin(pinnedOrigin) && process.env["LOKI_PR_LABEL"] !== "0" && stillHeld()) { const miss = applyLokiLabel({ verdict, url, runDir: ctx.runDir, env, timeoutMs: prChildTimeoutMs(), display: dl?.label ?? null }); if (miss) notProvenOut.push(miss); } // the green or red label on the pull request and the issue; LOKI_PR_LABEL=0 opts out
  const commentMiss = !commentOn ? null : stillHeld() ? postReceiptComment({ scriptPath, env, runDir: ctx.runDir, url, timeoutMs: prChildTimeoutMs(), comment: receiptComment }) : "receipt comment not posted (the claim was taken over)";
  if (commentMiss) notProvenOut.push(commentMiss);
  if (verdict !== "SPEC_CONFLICT" && stillHeld()) await (await import("../../integrations/writeback.ts")).writeBack({ phase: verdict === "FAILED" ? "failed" : "done", ...(verdict === "FAILED" ? { reason: `failing: ${failing.join(", ") || "see the receipt"}` } : {}), verdict, prUrl: url, receiptSha256: seal.receipt_sha256 ?? null, task: String((ctx.outputs().intake as { task?: unknown } | undefined)?.task ?? "") }); // B6: opt-in, never throws
  { const kl = await (await import("../../e10ext/knowledge_facts.ts")).deliverSeparateKnowledge({ repoDir: ctx.repoDir, runDir: ctx.runDir, runId: ctx.runId, workPrUrl: url, push: (branch, title, bodyFile, from) => runScannedPushPr({ repoDir: ctx.repoDir, branch, title, bodyFile, draft: false, pinnedOrigin, base, scriptPath, gitlabScriptPath: opts.gitlabPushScriptPath, env, scanBase: from }) }); if (kl) process.stderr.write(`${kl}\n`); } // knowledge.delivery: separate-pr, its own pull request after the work one; never fails the run
  notProvenOut.push(...contNotes, ...claimNotes, ...(fenceNote ? [fenceNote] : []));
  if (scanGap && !(seal.not_proven ?? []).includes(scanNote!)) notProvenOut.unshift(scanNote!); // PUSH-SCAN
  if (scopeGate.notProven.length) notProvenOut.unshift(...scopeGate.notProven); // PR-BASE: the run's own not-proven list and console carry the reason too
  return { status: "completed", data: { pr_url: url, draft, existing, pr_scope: scopeGate.scope, ...(notProvenOut.length ? { not_proven: notProvenOut } : {}) } };
}
export const stage: Stage = {
  name: "pr", targetS: 15, limitS: 60, run: (ctx, signal) => runPr(ctx as PrContext, signal),
};
