// E-11 (TS half): PR stage (ENGINE.md sections 4, 6, 7). Runs in the SUPERVISOR (P0), never the worker: the only stage touching GitHub credentials, only through the credentialed push child engine10-push.sh (P4); no LLM, no untrusted text read here. Supervisor calls
// runPr after the worker exits, passing pinnedOrigin (section 6). push-pr prints a "reused" or "created" marker line before the PR URL; `existing` is true/false from it, and null when the script printed none (local origin, older script).
import { otherHostFor } from "../../integrations/other_hosts.ts"; import type { SourceControlAdapter } from "../../integrations/adapter.ts";
import { PUBLISH_CLASSES, pushByHand, type PrFailure, type PublishClass } from "../output.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { canonicalJson, signReceipt } from "../../util/receipt_signer.ts";
import { maskOutbound } from "../../util/redact.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { dirname, join } from "node:path";
import { proveTable } from "./prove.ts"; import { effectSection, hubRunPage, statedIn } from "./stated.ts";
import { explainChange, explainSection } from "../explain.ts"; import { labelAsks } from "../proof_rerun.ts";
import { type EventType, type PushArgs, type PushRefusal, type RunContext, type Stage, type StageResult, type Verdict, pushArgv, RETIRED_LABELS } from "../types.ts";
import { aiMarkerLine, closedFindingRows, sinceSection, draftReason, faultSection, findingRows, holesSection, noteLines, prBody, provenByTests, changedRows, readingInputs, readingOrder, readingRows, undoLine, readPrTemplate, receiptProof, type PrBodySection, signOffSay, signedLine } from "../pr_body.ts"; import { builderNameOf, SECTION } from "../../util/reviewer_brief.ts"; import { fragmentNoticeLine, reviewProfile, titleInForm } from "../../project_model/conventions.ts"; import { evidenceSection, settingsTarget } from "../../features/visual_evidence.ts"; import { beforeAfterBlock } from "../../integrations/before_after.ts";
import { agreementPrLines } from "../../plan/agreement.ts"; import type { Agreement } from "../../plan/record.ts";
import { displayFactsOf, displayLabel, fourLines, labelOf, leftLine, noLocalPaths, quoteSafe, readMergeState, RESULT_BEGIN, runResultOf, withResultBlock, type ItemAdvice, type LastCheck, type RunResult } from "../hold_labels.ts"; import { findingKey, openFindings } from "../../util/label_gate.ts"; import { endOfRunAdvice } from "../../features/opus_consult.ts";
import { specPrLine } from "../../util/spec_file.ts";
import { REPO_ROOT } from "../../util/paths.ts";
import { noteLabelResult, type LabelResult } from "../../util/funnel.ts";
import { mergeHoldNote, mergeLine, mergeState, type PrScope, prScope, prScopeLine, prTargetRef, writeMergeFact } from "../../util/base_guard.ts";
import { diffAgainstBase, safeGit } from "../../util/safe_git.ts"; import { collapseNotProven, pushErrLine, taskTitle } from "../../util/term_width.ts"; import { readConcerns, readJudgedSize } from "../sizing.ts"; import { recordReach } from "../../ship/change_reach.ts"; 
import { branchHeadProblem, parseSliceHead, receiptNumbers, stackBase, stackSection } from "../../util/run_outputs.ts"; import { publishFallback } from "../../util/engine_origin.ts"; import { ghHost, GITHUB, pageRe, tokenVars } from "../../util/code_host.ts";
import { buildProofFolder, postReceiptCommentLedgered, proofFilesNote, proofOnPrOn, publishProof, renderReceiptComment, unsignedReceiptNote } from "../../util/receipt_surface.ts";
import { buildPassport } from "../../util/receipt_bundle.ts"; import { closeRunDraft, receiptCommentOn, recordRunDraft, repoIsPublic } from "../../util/receipt_record.ts";
import { lokiYamlTexts, yamlKey } from "../../util/yaml_key.ts"; import { publish, readLedger, type ActOutcome } from "../publisher.ts"; import { fullFlush } from "../../util/full_flush.ts";
import { failedCheckNames } from "../../util/failure_memory.ts";
import { conflictReasonOf, questionOf, readEvents, type QuestionCard } from "../events.ts"; import { assumedSection, rerunCommand } from "../../util/run_summary.ts"; import { briefMarkdown, briefOf } from "../../brief/brief.ts"; import { PRIVATE_SAYS } from "../../brief/sources.ts"; import { eventsRelPath } from "../../util/engine_origin.ts"; import type { EventEnvelope } from "../types.ts";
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
  /** Policy require_approval: open as a draft. Carried on the context, never process.env. */
  draft?: boolean;
};
export interface PrOptions {
  /** Injectable for tests; defaults to the real script next to this checkout. */
  pushScriptPath?: string;
  secretScanShPath?: string; // PUSH-SCAN: secret-scan.sh override, tests only
}
export const DEFAULT_PUSH_SH = join(REPO_ROOT, "autonomy/lib/engine10-push.sh");
/** The address of a pull request on github.com, or on the server GH_HOST names (#996). */
export const isPrUrl = (url: string): boolean => pageRe("pull", true).test(url);
/** An origin on a code host that is not GitHub (integrations/other_hosts.ts): by format and by the hosts a team named, no network. Its pull request goes through the host's adapter (D5). */
export const otherHost = (origin: string): boolean => otherHostFor(origin) !== null;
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
export function pushEnv(repoDir: string, pinnedOrigin: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: pinnedOrigin };
  if (resolvePrAuthor(repoDir) === "bot") {
    const botToken = process.env.LOKI_PR_BOT_TOKEN; if (botToken) env[tokenVars(ghHost() ?? GITHUB, process.env)[0] ?? "GH_TOKEN"] = botToken; // child env only; never logged
    else process.stderr.write("loki: pr.author is bot but LOKI_PR_BOT_TOKEN is not set; opening the PR as me\n");
  }
  return env;
}
/** #229: the receipt is sealed before the push, so a publish that failed goes beside it as its own signed record: the class, why, and the receipt it belongs
 *  to. A later start that publishes the run removes it (the pull request is then in the log). */
export const PUBLISH_FILE = "receipt-publish.json";
export function writePublishRecord(runDir: string, runId: string, f: Pick<PrFailure, "class" | "kind" | "why">): void {
  const receipt = ((): string | null => { try { return (JSON.parse(readFileSync(join(runDir, "receipt.json"), "utf8")) as { receipt_sha256?: string }).receipt_sha256 ?? null; } catch { return null; } })();
  const body = { schema: "loki.v10.receipt-publish/1", run_id: runId, base_receipt_sha256: receipt, published: false, class: f.class ?? (f.kind === "failed" ? "other" : "policy"), why: maskOutbound(f.why).slice(0, 500) };
  const sha = createHash("sha256").update(canonicalJson(body)).digest("hex"), sig = signReceipt(`${runId}-publish`, sha);
  try { writeFileSync(join(runDir, PUBLISH_FILE), `${JSON.stringify({ ...body, publish_sha256: sha, verification: { jwt: sig.jwt, kid: sig.kid } }, null, 2)}\n`); } catch { /* the note in the signed log says the same */ }
}
/** The one credentialed push-pr call (env, bot token, spawn, URL check incl. E-41 local://); stage and runScannedPushPr share it. */
export type PushPrResult = { ok: true; url: string; existing: boolean | null; localOk: boolean } | { ok: false; reason: string; lost?: boolean; class?: PublishClass };
/** #229: the class the push child printed for a failed publish (engine10-push.sh), "network" for one that never answered. */
export function publishClassOf(r: { stdout?: string | null; error?: Error | undefined }): PublishClass {
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return "network";
  const said = /^publish-class: (\S+)$/m.exec(r.stdout ?? "")?.[1];
  return PUBLISH_CLASSES.find((c) => c === said) ?? "other";
}
/** CLAIM-FENCE: lease (the run's last pushed tip of a claimed branch) and src (the local ref pushed as branch) ride as --lease/--src; exit 6 is a lost claim. */
export function runPushPr(a: { repoDir: string; branch: string; title: string; bodyFile: string; draft: boolean; pinnedOrigin: string; base?: string | null; scriptPath?: string; env?: NodeJS.ProcessEnv; lease?: string; src?: string }): PushPrResult {
  if (otherHost(a.pinnedOrigin)) return { ok: false, reason: OTHER_HOST_SYNC, class: "policy" }; const args = [...toPushShellArgs({ cmd: "push-pr", repoDir: a.repoDir, branch: a.branch, title: a.title, bodyFile: a.bodyFile, draft: a.draft }), ...(a.base ? ["--base", a.base] : []), ...(a.lease ? ["--lease", a.lease] : []), ...(a.src ? ["--src", a.src] : [])];
  const env = a.env ?? pushEnv(a.repoDir, a.pinnedOrigin);
  const r = spawnBounded([a.scriptPath ?? DEFAULT_PUSH_SH, ...args], env);
  if (r.status !== 0) return { ok: false, reason: failReason("engine10-push.sh", "push-pr", r), class: publishClassOf(r), ...(a.lease && r.status === 6 ? { lost: true } : {}) };
  const url = lastNonEmptyLine(r.stdout ?? ""), markers = (r.stdout ?? "").split("\n").map((l) => l.trim());
  // E-41: for a local bare origin (the eval harness) push-pr prints exactly local://<pinned origin>#<branch>; accepted only for an absolute, colon-free pin.
  const localOk = a.pinnedOrigin.startsWith("/") && !a.pinnedOrigin.includes(":") && url === `local://${a.pinnedOrigin}#${a.branch}`;
  if (!localOk && !isPrUrl(url)) return { ok: false, reason: `engine10-push.sh push-pr printed no valid PR URL (got: ${url || "(empty)"})` };
  return { ok: true, url, localOk, existing: markers.includes("reused") ? true : markers.includes("created") ? false : null }; // null = unknown, never fabricated
}
const OTHER_HOST_SYNC = "this origin is not on GitHub, so the synchronous push cannot open its pull request; runPushPrLedgered opens it through the code host adapter";
const HOST_ENV_KEYS = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "SSH_AUTH_SOCK", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "GIT_SSL_CAINFO", "SSL_CERT_FILE"] as const;
/** The environment an other host's adapter gets: what git needs and the token name the adapter lists in secretNames, nothing else of the machine's. */
export function hostEnv(host: SourceControlAdapter, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0" };
  for (const k of HOST_ENV_KEYS) if (from[k] !== undefined) out[k] = from[k];
  for (const k of host.secretNames ?? []) if (from[k]) out[k] = from[k];
  return out;
}
/** runPushPr for an origin on another code host: the same input to adapter.openOrUpdatePr (a stacked base included; the adapter says unsupported when it cannot). A claim lease and src have no meaning on such a host and are not sent. */
async function pushViaHost(host: SourceControlAdapter, a: Parameters<typeof runPushPr>[0]): Promise<PushPrResult> {
  const r = await host.openOrUpdatePr({ repoDir: a.repoDir, branch: a.branch, title: a.title, bodyFile: a.bodyFile, draft: a.draft, pinnedOrigin: a.pinnedOrigin, ...(a.base ? { base: a.base } : {}), env: hostEnv(host, a.env ?? process.env) });
  if (r.ok) return { ok: true, url: r.value.url, localOk: false, existing: r.value.existing };
  return { ok: false, reason: maskOutbound(r.reason).slice(0, 500), class: r.unsupported ? "policy" : r.retryable ? "network" : "other" };
}
/** ACTION LEDGER (engine10/publisher.ts): the acts this file sends are recorded as intent before and result after, and a resumed run looks at the remote first.
 *  An origin on another code host has no ledger here: its adapter call is one act and has no look. check returns the reason this run no longer holds the work, or null. */
export interface PushLedger { run: string; runDir: string; step?: string; check?: () => string | null; emit?: (type: "act.intent" | "act.result", data: Record<string, unknown>) => void }
const ledgerBase = (l: PushLedger) => ({ run: l.run, runDir: l.runDir, step: l.step ?? "pr", flush: fullFlush, ...(l.emit ? { emit: l.emit } : {}) });
function runPushOnly(a: Parameters<typeof runPushPr>[0], env: NodeJS.ProcessEnv): { ok: true } | Extract<PushPrResult, { ok: false }> {
  const args = [...toPushShellArgs({ cmd: "push-pr", repoDir: a.repoDir, branch: a.branch, title: a.title, bodyFile: a.bodyFile, draft: a.draft }), "--push-only", ...(a.lease ? ["--lease", a.lease] : []), ...(a.src ? ["--src", a.src] : [])];
  const r = spawnBounded([a.scriptPath ?? DEFAULT_PUSH_SH, ...args], env);
  if (r.status !== 0) return { ok: false, reason: failReason("engine10-push.sh", "push-pr", r), class: publishClassOf(r), ...(a.lease && r.status === 6 ? { lost: true } : {}) };
  return /^pushed$/m.test(r.stdout ?? "") ? { ok: true } : { ok: false, reason: "engine10-push.sh push-pr --push-only printed no pushed line" };
}
/** find-pr: the newest pull request of the head in every state. undefined: the lookup itself failed. */
function findPr(script: string, env: NodeJS.ProcessEnv, branch: string): { state: string; url: string } | null | undefined {
  const r = spawnBounded([script, "find-pr", branch], env);
  if (r.status !== 0) return undefined;
  const m = /^(OPEN|CLOSED|MERGED) (\S+)$/m.exec(r.stdout ?? "");
  return m ? { state: m[1]!, url: m[2]! } : null;
}
/** runPushPr through the ledger: branch.push (look: ref-tip against the local commit), then pr.open (look: find-pr). A pull request a person closed, and one that
 *  whose work was merged with nothing new since, is not opened again. A lost claim (exit 6) comes back as runPushPr gives it, with lost true. */
export async function runPushPrLedgered(a: Parameters<typeof runPushPr>[0], led: PushLedger): Promise<PushPrResult> {
  const host = otherHostFor(a.pinnedOrigin); if (host) return pushViaHost(host, a);
  const env = a.env ?? pushEnv(a.repoDir, a.pinnedOrigin), script = a.scriptPath ?? DEFAULT_PUSH_SH, hold = led.check ?? ((): null => null);
  const tip = ((): string => { try { return safeGit(a.repoDir, ["rev-parse", "-q", "--verify", `${a.src ?? `refs/heads/${a.branch}`}^{commit}`]).trim(); } catch { return ""; } })();
  const box: { failed?: PushPrResult; made?: PushPrResult; seen?: { state: string; url: string } | null } = {}, at = `${a.branch}@${tip.slice(0, 12)}`;
  if (tip && readLedger(led.runDir).some((r) => r.act === "branch.push" && r.outcome === "done" && r.target === at)) { // this commit was published before: when its pull request is merged there is nothing left to send
    const f = findPr(script, env, a.branch);
    if (f?.state === "MERGED") return { ok: true, url: f.url, existing: true, localOk: false };
  }
  const pushed = await publish<true>({ ...ledgerBase(led), act: "branch.push", intent: a.branch, target: at, check: hold,
    send: () => { const r = runPushOnly(a, env); if (!r.ok) { box.failed = r; throw new Error(r.reason); } return true; },
    look: (): ActOutcome => { const r = spawnBounded([script, "ref-tip", a.branch], env), m = /^tip (\S+)$/m.exec(r.stdout ?? ""); return r.status !== 0 ? "unknown" : m && m[1] === tip ? "done" : "not_done"; } });
  if (pushed.outcome !== "done") return box.failed ?? { ok: false, reason: pushed.why };
  const { lease, ...rest } = a, open = lease && tip ? { ...rest, lease: tip } : rest; // the branch is at the pushed commit now: the second push is leased on that, so a branch someone moved in between is still a lost claim
  const opened = await publish<PushPrResult>({ ...ledgerBase(led), act: "pr.open", intent: a.branch, target: a.branch,
    check: () => hold() ?? ((): string | null => { const f = findPr(script, env, a.branch); return f?.state === "CLOSED" ? `a person closed pull request ${f.url}` : null; })(), // a merged one does not stop new work on the branch
    send: () => { const r = runPushPr(open); if (!r.ok) { box.failed = r; throw new Error(r.reason); } box.made = r; return r; },
    look: (): ActOutcome => { const f = findPr(script, env, a.branch); if (f === undefined) return "unknown"; box.seen = f; return f?.state === "OPEN" ? "done" : "not_done"; } });
  if (opened.outcome === "done") return opened.value ?? box.made ?? (box.seen?.state === "OPEN" ? { ok: true, url: box.seen.url, existing: true, localOk: false } : { ok: false, reason: "the pull request was opened but could not be read again" });
  return box.failed ?? { ok: false, reason: opened.why, ...(opened.why.startsWith("a person closed pull request") ? { class: "policy" as const } : {}) };
}
/** status.set through the ledger: no cheap read of a commit status, so the look cannot tell and a failed send is reported as it is. */
export async function runReceiptStatusLedgered(a: Parameters<typeof runReceiptStatus>[0], led: PushLedger): Promise<boolean> {
  const host = otherHostFor(a.pinnedOrigin); // another host: its adapter sets the status (the adapter has no pending state, so a waiting result sets none)
  const send = host ? async (): Promise<true> => { if (a.state !== "pending") { const r = await host.setStatus({ repoDir: a.repoDir, sha: a.sha, state: a.state, description: a.description, pinnedOrigin: a.pinnedOrigin, env: hostEnv(host, a.env ?? process.env) }); if (!r.ok) throw new Error("commit status loki/receipt not set"); } return true; } : (): true => { if (!runReceiptStatus(a)) throw new Error("commit status loki/receipt not set"); return true; };
  const r = await publish<true>({ ...ledgerBase(led), act: "status.set", intent: `${a.sha}`, target: a.sha.slice(0, 12), check: led.check ?? ((): null => null), send, look: (): ActOutcome => "unknown" });
  return r.outcome === "done";
}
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
  return { check, refusal: refusal && { ...refusal, command: pushByHand(a.branch, null) }, note: result === "not_run" ? `not run: security scan (${reason})` : result === "pass" && named ? `security scan: ${named}` : null };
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
  const host = otherHostFor(p.pinnedOrigin);
  return { ...(host ? await pushViaHost(host, { ...p, draft }) : runPushPr({ ...p, draft })), draft };
}
/** M-21 N3: replace a reused PR's body (and title) and mark it ready through engine10-push.sh pr-ready (same pinned origin and token scoping as push-pr); keepDraft only replaces. */
export function runPrReady(a: { repoDir: string; branch: string; bodyFile: string; url: string; pinnedOrigin: string; scriptPath?: string; env?: NodeJS.ProcessEnv; keepDraft?: boolean; title?: string }): { ok: true } | { ok: false; reason: string } {
  const env = a.env ?? pushEnv(a.repoDir, a.pinnedOrigin);
  const r = spawnBounded([a.scriptPath ?? DEFAULT_PUSH_SH, "pr-ready", a.repoDir, a.branch, a.bodyFile, a.url, ...(a.keepDraft ? ["--keep-draft"] : []), ...(a.title ? ["--title", a.title] : [])], env); // #687: a continued draft keeps its draft state until a run proves it
  if (r.status !== 0) return { ok: false, reason: failReason("engine10-push.sh", "pr-ready", r) };
  return { ok: true };
}
/** runPrReady for any origin: another code host gets the same body, title and draft state through its adapter, so an open pull request never keeps the text of an older head. */
export async function refreshPr(a: Parameters<typeof runPrReady>[0]): Promise<ReturnType<typeof runPrReady>> {
  const host = otherHostFor(a.pinnedOrigin); if (!host) return runPrReady(a);
  const r = await host.updatePr({ repoDir: a.repoDir, branch: a.branch, bodyFile: a.bodyFile, url: a.url, pinnedOrigin: a.pinnedOrigin, keepDraft: a.keepDraft === true, ...(a.title ? { title: a.title } : {}), env: hostEnv(host, a.env ?? process.env) });
  return r.ok ? { ok: true } : { ok: false, reason: maskOutbound(r.reason).slice(0, 500) };
}
/** RECEIPT-STATUS: the commit status loki/receipt on `sha`, through the push script with the same pinned origin and token scoping as push-pr.
 *  False when it was not set (an origin on another host, a sha that is not 40 hex, or a failed call). Never throws. */
export function runReceiptStatus(a: { repoDir: string; sha: string; state: "success" | "failure" | "pending"; description: string; pinnedOrigin: string; scriptPath?: string; env?: NodeJS.ProcessEnv }): boolean {
  if (otherHost(a.pinnedOrigin) || !SHA_RE.test(a.sha)) return false;
  try { return spawnBounded([a.scriptPath ?? DEFAULT_PUSH_SH, ...pushArgv({ cmd: "status", sha: a.sha, state: a.state, description: a.description.slice(0, 140), context: "loki/receipt" })], a.env ?? pushEnv(a.repoDir, a.pinnedOrigin)).status === 0; } catch { return false; }
}
/** MASS-1: name the issue this run worked, so GitHub links the PR and `loki issues run` reruns find it. Only a strict  owner/repo and an integer number from the supervisor-fetched issue.json reach the body; VERIFIED closes on merge. */
export function issueLink(runDir: string, verdict: Verdict): string {
  try {
    const i = JSON.parse(readFileSync(join(runDir, "issue.json"), "utf8")) as { repo?: unknown; number?: unknown };
    const ok = typeof i.repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(i.repo) && Number.isInteger(i.number) && (i.number as number) > 0;
    return ok ? `\n${verdict === "VERIFIED" ? "Closes" : "Refs"} ${i.repo as string}#${i.number as number}\n` : "";
  } catch { return ""; }
}
/** A part of a split issue names itself on its Refs line, read from its own task (issues_epic.ts sliceTask). Its id is the model's, so K is the sentence that
 *  counts it, else a numbered id. Anything else leaves the links as they are. */
export function partLink(task: string, links: string): string {
  const head = /^Slice (\S+) of (\d+) for ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+): /.exec(task.trimStart());
  const k = head ? /^This is slice (\d+) of a larger issue/m.exec(task)?.[1] ?? /^s?(\d+)$/.exec(head[1]!)?.[1] : undefined;
  return k ? links.replace(`\nRefs ${head![3]}\n`, `\nRefs ${head![3]} (part ${k} of ${head![2]})\n`) : links;
}
/** FireLater#21: the PR title says what changed: the slice title with its epic reference "(#21 s2)", else the issue title "(#24)", else the task's
 *  first line; the outcome once, as a "[NOT PROVEN]" prefix, or "[FAILED: <first failing check> +N]" (a VERIFIED PR carries none); never the run id (it is in the body and the branch). A repository
 *  with a learned title form gets that form and no prefix: its label is the first line of the body. Clipped
 *  at a word boundary to TITLE_MAX characters. Task and issue text are untrusted: one line, control characters dropped. */
const TITLE_MAX = 100;
/** The bracket a title starts with; none when the result is done. */
const TITLE_HEAD = new RegExp(`^\\[(?:${[...Object.keys(RETIRED_LABELS), "TESTED", "NOT PROVEN", "NEEDS ANSWER", "STOPPED"].join("|")}|FAILED[^\\]]*)\\] `); // a title an older Loki wrote holds a retired word
const titleHead = (label: string): string => labelOf(label).state === "success" ? "" : `[${labelOf(label).words}] `;
/** FAILED-PR: the "[FAILED: ...]" title label: the first failing blocking check (clipped to 40 characters) and how many more fail. */
export function failedLabel(failing: readonly string[]): string {
  const first = (failing[0] ?? "").replace(/[\u0000-\u001f\u007f\[\]]+/g, " ").replace(/\s+/g, " ").trim(), cut = first.length > 40 ? `${first.slice(0, 37)}...` : first;
  return cut ? `[FAILED: ${cut}${failing.length > 1 ? ` +${failing.length - 1}` : ""}] ` : "[FAILED] ";
}
export function prTitle(verdict: Verdict, runDir: string, task: string, failing: readonly string[] = [], display: string | null = null, form: string | null = null, files: readonly string[] = []): string { // #760 F2: display is the display label of a NOT PROVEN receipt
  const one = (t: string): string => t.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const first = one(task.split("\n").find((l) => l.trim() !== "") ?? "").replace(/^#+\s*/, ""), slice = parseSliceHead(first);
  let what = slice?.title ?? "", ref = slice ? ` (#${slice.n} ${slice.id})` : "";
  if (!slice) {
    try { const i = JSON.parse(readFileSync(join(runDir, "issue.json"), "utf8")) as { title?: unknown; number?: unknown }; if (typeof i.title === "string" && one(i.title)) { what = one(i.title); ref = Number.isInteger(i.number) && (i.number as number) > 0 ? ` (#${i.number as number})` : ""; } } catch { /* a text task has no issue.json */ }
    if (!what) what = taskTitle(task, readJudgedSize(runDir)?.title); // CLEAN-TITLE: a text task's PR gets the intake title (the model's, else the first clause), never a 90-word line
  }
  what = titleInForm(form, what, files);
  const head = form ? "" : verdict === "FAILED" ? failedLabel(failing) : titleHead(verdict === "NOT_PROVEN" ? display ?? "NOT_PROVEN" : verdict === "SPEC_CONFLICT" ? "BLOCKED" : verdict), room = TITLE_MAX - head.length - ref.length;
  if (!what) return `${head}Loki change${ref}`;
  const cps = Array.from(what), cut = cps.length <= room ? what : ((short) => `${short.replace(/\s+\S*$/, "") || short}...`)(cps.slice(0, room - 3).join("")); // code points: a surrogate pair is never split
  return `${head}${cut}${ref}`;
}
/** The label a person can act on without reading the code, and its GitHub label name and color. */
export const PR_LABELS = { safe: { name: "loki: checks passed, please review", color: "0E8A16", description: "Loki checked every acceptance line of the issue by running the change" }, needs: { name: "loki: needs you", color: "D93F0B", description: "Loki could not prove every acceptance line; the pull request says which" }, ready: { name: "loki: tested", color: "FBCA04", description: "Every acceptance line is met; a few items need a person to check them; the pull request lists them" } } as const;
/** Names Loki's labels had before ("loki: tested" before 12.1, the green one before this wording): taken off wherever a result puts a current one. */
export const OLD_LABELS = ["loki: ready for review", "loki: safe to merge"];
/** The GitHub label of a result, from the one label table (hold_labels.ts LABELS): only a VERIFIED result is ever green. */
export const lokiLabelFor = (label: string): (typeof PR_LABELS)["safe" | "needs" | "ready"] => PR_LABELS[labelOf(label).github];
/** What a blocked run asks, under its result: the question, its choices, every way to answer it, what is done and what is open. "" for every other run. */
export interface RunState { verdict: Verdict; runId: string; question: string | null; done: string[]; open: string[]; card?: QuestionCard | null; // #746 card: the plain question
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
  const c = s.card, raw = clip(s.question ?? "see the signed record", 600);
  if (s.verdict === "SPEC_CONFLICT" && c && s.held) return heldHead(s, c, s.held, raw);
  if (s.verdict === "SPEC_CONFLICT" && c) return ["## Loki needs one answer", c.summary, ...(c.choices.length ? ["", ...c.choices.map((x, i) => `${i + 1}. ${x}`)] : []), "", "Answer it with one of:", "",
    ...(c.choices.length ? [`loki answer ${s.runId} --choice <number>`] : []), ...(c.decidable ? [`loki answer ${s.runId} --decide`, "(Loki picks the safest option from the issue and the project and says what it chose; the run is then labelled NOT PROVEN until you confirm it.)"] : []), `loki answer ${s.runId} --text "<your decision>"`, "",
    "<details><summary>Details</summary>", "", raw, "", "</details>", "",
    "The run then continues on this branch from where it stopped. Opened as a draft so the work that exists is visible; it is not ready to merge.", "",
    "## What is done", ...list(s.done, "nothing is recorded"), "", "## What is open", "- the question above", ...list(s.open, "nothing else is recorded").filter((l) => l !== "- nothing else is recorded"), ""].join("\n") + "\n";
  if (s.verdict === "SPEC_CONFLICT") return ["## Loki needs one answer", raw, "", "Answer it with:", "", `loki answer ${s.runId} --text "<your decision>"`, "",
    "The run then continues on this branch from where it stopped. Opened as a draft so the work that exists is visible; it is not ready to merge.", "",
    "## What is done", ...list(s.done, "nothing is recorded"), "", "## What is open", "- the question above", ...list(s.open, "nothing else is recorded").filter((l) => l !== "- nothing else is recorded"), ""].join("\n") + "\n";
  return "";
}
/** #746: a run the person asked Loki to decide: what it was asked, what it chose and why, and what it changed outside the plan or removed (measured
 *  from git). "" when the run decided nothing. The run is NOT PROVEN (seal's open-note rule): this pull request is where the person confirms the choice. */
export function decidedSection(implement: Record<string, unknown> | undefined): string {
  const xs = (Array.isArray(implement?.["never_stop"]) ? (implement!["never_stop"] as Record<string, unknown>[]) : []).filter((x) => x && x["decided"] === true);
  if (!xs.length) return "";
  const one = (v: unknown): string => String(v ?? "").replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim().slice(0, 400);
  const files = (k: string, v: unknown): string[] => (Array.isArray(v) && v.length ? [`- ${k}: ${v.slice(0, 20).map((f) => `\`${one(f)}\``).join(", ")}${v.length > 20 ? ` and ${v.length - 20} more` : ""}`] : []);
  return ["## Loki decided this for you", ...xs.flatMap((x) => [`- The question: ${one(x["conflict"])}`, x["assumption"] ? `- Loki chose: ${one(x["assumption"])}` : "- Loki did not say what it chose. Read the diff before merging.", ...files("Changed outside the plan scope", x["out_of_scope"]), ...files("Removed or put back to base", x["removed"])]),
    "", "If this is not what you want, close this pull request and run `loki start` again with the choice written in the task.", ""].join("\n") + "\n";
}
/** Each acceptance line as met or not, with what proved it. "" when the receipt has no acceptance record. */
export function acceptanceHead(verdict: Verdict, receipt: Record<string, unknown> | null, labelled = false): string { // labelled: the result block already names the label and counts the lines
  const rows = Array.isArray(receipt?.["issue_acceptance"]) ? (receipt!["issue_acceptance"] as { line?: unknown; status?: unknown; evidence?: unknown; reason?: unknown; optional?: unknown; note?: unknown; by?: unknown; disputed?: unknown; question?: unknown }[]) : [];
  if (rows.length === 0) return "";
  const qs = (Array.isArray(receipt?.["not_proven"]) ? (receipt!["not_proven"] as unknown[]) : []).filter((n): n is string => typeof n === "string" && /\bQUESTION:/.test(n)).map((n) => n.toLowerCase()), asked = (line: unknown): boolean => { const k = String(line ?? "").toLowerCase().slice(0, 60).trim(); return k !== "" && qs.some((q) => q.includes(k)); }; // REVIEW-CONVERGE: a met line the reviewer put to the person as a question
  const clip = (s: unknown): string => { const t = String(s ?? "").replace(/[\r\n|]+/g, " ").trim(); return t.length > CELL ? `${t.slice(0, CELL - 3)}...` : t; }, CELL = labelled ? 120 : 220, proof = (e: unknown): string => { const m = labelled ? /^Loki's own run: (\d+) passing checks?; first: ([^|]*)/.exec(String(e ?? "")) : null; return m ? `${m[1]} check${m[1] === "1" ? "" : "s"}; first: ${m[2]!.trim()}` : labelled ? String(e ?? "").split(" | ")[0]! : String(e ?? ""); }; // the rows arrive masked (seal.ts maskRows, #682), so this display cut needs no mask of its own; a person reads the check's name, the signed record keeps its command
  const metRows = rows.filter((r) => r.status === "met"), met = metRows.length, safe = verdict === "VERIFIED", dis = metRows.filter((r) => r.disputed === true).length, und = metRows.filter((r) => r.disputed !== true), ch = und.filter((r) => r.by === "change").length, bf = und.filter((r) => r.by === "before").length, plain = met - dis - ch - bf, open = rows.length - met;
  const headline = dis > 0 ? [`${met - dis} of ${rows.length} acceptance lines ${met - dis === 1 ? "is" : "are"} met and undisputed`, ...(ch ? [`${ch} met by this change`] : []), ...(bf ? [`${bf} already met before it`] : []), ...(ch + bf > 0 && plain ? [`${plain} met, not compared with the code before the change`] : []), `${dis} disputed by the reviewer`, ...(open ? [`${open} not met (each says why)`] : [])].join("; ") + "." : ch + bf === 0 ? (safe ? `Every acceptance line is met (${met} of ${rows.length}), each with what proved it.` : `${met} of ${rows.length} acceptance lines are met. The ones that are not say why.`) : [`${ch} of ${rows.length} acceptance lines ${ch === 1 ? "is" : "are"} met by this change`, ...(bf ? [`${bf} already met before it`] : []), ...(plain ? [`${plain} met, not compared with the code before the change`] : []), ...(open ? [`${open} not met (each says why)`] : [])].join("; ") + ".";
  const source = receipt?.["issue_acceptance_source"], from = source === "spec" ? "from the specification" : source === "plan" ? "written by Loki from the issue, which has no checklist" : "the issue's own words";
  return [...(labelled ? [] : [`## Loki: ${safe ? "checks passed, please review" : "needs you"}`, headline, ""]), `| Acceptance line (${from}) | Status | Evidence or reason |`, "|---|---|---|",
    ...rows.map((r) => `| ${clip(r.line)} | ${r.status === "met" ? (r.question ? "met by the checks, with a question for you" : r.disputed === true ? "met by Loki's checks; the reviewer says not met" : asked(r.line) ? "met by the checks, questioned by the reviewer (see the question)" : r.by === "change" ? "met by this change" : r.by === "before" ? "already met before this change" : "met") : r.optional === true ? "optional, not done" : r.status === "unmet" ? "NOT MET" : "not checked"} | ${clip(r.status === "met" && r.question ? `question: ${String(r.question)}; ${proof(r.evidence)}` : r.status === "met" ? `${proof(r.evidence)}${r.note ? ` (${String(r.note)})` : ""}` : r.reason ? proof(r.reason) : (r.status === "not_checked" ? "the check gave no answer for this line" : ""))} |`), ""].join("\n") + "\n";
}
/** What the reviewer found, in the reviewer's words (receipt review.findings): at most 12, then how many more the receipt holds; a finding that is still open is not repeated here (pr_body.ts faultSection). "" when there is none. */
export function reviewFindingsSection(receipt: Record<string, unknown> | null): string {
  const shown = new Set(openFindings(receipt).map((d) => findingKey(d.text))), f = (receipt?.["review"] as { findings?: unknown } | undefined)?.findings, list = Array.isArray(f) ? f.filter((x): x is string => typeof x === "string" && x.trim() !== "" && !shown.has(findingKey(x))) : [];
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
/** Puts Loki's one label on the pull request and on the issue it works: a single edit adds it and takes the earlier one away, so neither ever shows two. Labels
 *  that cannot be read are left alone. Best effort: a miss is returned as a note, never a failed stage. */
export function applyLokiLabel(a: { label: string; url: string; runDir: string; env: NodeJS.ProcessEnv; timeoutMs: number }): string | null {
  const m = pageRe("pull", false).exec(a.url); if (!m) return null; // GitHub pull requests only
  const repo = m[1]!, want = lokiLabelFor(a.label), others: string[] = [...Object.values(PR_LABELS).filter((l) => l !== want).map((l) => l.name), ...OLD_LABELS];
  const arg = (n: string): string => (n.includes(",") ? `"${n}"` : n); // gh reads --add-label and --remove-label as a comma list
  const gh = (args: string[]): string | null => { try { const r = spawnSync("gh", args, { env: a.env, encoding: "utf8", timeout: a.timeoutMs, killSignal: "SIGKILL" }); return r.status === 0 ? r.stdout ?? "" : null; } catch { return null; } };
  const put = (kind: "pr" | "issue", n: string): LabelResult => {
    const have = gh(["api", `repos/${repo}/issues/${n}/labels`, "--jq", ".[].name"])?.split("\n"); if (!have) return "read_failed";
    const drops = others.filter((l) => have.includes(l)); if (have.includes(want.name) && !drops.length) return "unchanged";
    return gh([kind, "edit", n, "--repo", repo, "--add-label", arg(want.name), ...drops.flatMap((l) => ["--remove-label", arg(l)])]) !== null ? "applied" : "edit_failed";
  };
  const upsert = gh(["label", "create", want.name, "--repo", repo, "--color", want.color, "--description", want.description, "--force"]) !== null;
  let issue: string | null = null; try { const i = JSON.parse(readFileSync(join(a.runDir, "issue.json"), "utf8")) as { repo?: unknown; number?: unknown }; if (i.repo === repo && Number.isInteger(i.number)) issue = String(i.number); } catch { /* a text goal has no issue */ }
  const pr = put("pr", m[2]!), linked = issue === null ? undefined : put("issue", issue);
  noteLabelResult(a.runDir, labelOf(a.label).github, upsert, pr, linked);
  const missed = [...(pr.endsWith("_failed") ? ["the pull request"] : []), ...(linked?.endsWith("_failed") ? ["the issue"] : [])];
  return missed.length ? `label "${want.name}" not set on ${missed.join(" and ")}` : null;
}
export { readingInputs } from "../pr_body.ts";
/** One line per number the task names, and one per number this change made worse: the receipt's own sentences. */
function numberLines(receipt: Record<string, unknown> | null): string[] {
  const n = receiptNumbers(receipt), part = (title: string, says: readonly string[]): string[] => (says.length ? [`\n### ${title}\n`, ...says.map((s) => `- ${quoteSafe(s)}`)] : []);
  return [...part("Numbers", n.said), ...part("Numbers that got worse", n.worse)];
}
/** Which of several implement attempts this is and why, from the signed record; "" for a single attempt. */
const attemptsBodyLines = (receipt: Record<string, unknown> | null): string => (Array.isArray(receipt?.["attempts"]) ? (receipt["attempts"] as unknown[]).map((l) => `- ${quoteSafe(String(l))}\n`).join("") : "");
/** The agreement this run was started under (agreement.json, kept in the run folder across a restart), as the pull request says it; "" when none stated a term. */
function agreementSection(runDir: string): string {
  try { return agreementPrLines(JSON.parse(readFileSync(join(runDir, "agreement.json"), "utf8")) as Agreement).map((l) => `- ${quoteSafe(l)}`).join("\n"); } catch { return ""; }
}
/** The whole pull request body from what the run recorded: the result first, then each topic once, folded. */
export function resultBody(a: { agreement?: string; runId: string; verdict: Verdict; result: RunResult; receipt: Record<string, unknown> | null; outputs: Partial<Record<string, Record<string, unknown>>>; rest: readonly string[]; assumed: string; lead: string; links: string; evidence: string; notes: readonly string[]; sha: string | null; signed: boolean | null; route: string | null; template: string | null; marker: string | null; repoDir?: string; how?: PrBodySection | null; reach?: PrBodySection | null; since?: PrBodySection | null; undo?: string }): string {
  const recorded = a.result.left.filter((i) => !leftLine(i, 2000).includes(noLocalPaths(i.raw, a.repoDir).slice(0, 60)) && !i.raw.startsWith("last check: ")).slice(0, 6).map((i) => `- Recorded: ${quoteSafe(i.raw).slice(0, 200)}`);
  const scaffold = a.outputs.implement?.["scaffold"] as { path?: unknown } | undefined, d = a.receipt?.["drift"] as { decided_on_its_own?: unknown } | undefined, own = Array.isArray(d?.decided_on_its_own) ? d.decided_on_its_own.filter((x) => !/^changed .* which the issue does not name$/.test(String(x))) : [], drift = d ? { ...a.receipt, drift: { ...d, decided_on_its_own: own, asked_but_missing: [] } } : a.receipt; // each fact once: the notes count those files, and the table names each line that is not met
  const sections = [{ name: SECTION.proved, text: [acceptanceHead(a.verdict, a.receipt, true), ...proveTable(a.receipt?.["prove"]), provenByTests(a.receipt), ...(a.result.checked ? [`Checked: ${quoteSafe(a.result.checked)}`] : []), ...(a.result.holds_for ? [`Holds for: ${quoteSafe(a.result.holds_for)}`] : []), ...numberLines(a.receipt)].filter(Boolean).join("\n") }, { name: SECTION.chosen, text: attemptsBodyLines(a.receipt) + decidedSection(a.outputs.implement) + a.assumed + driftSection(drift) + (typeof scaffold?.path === "string" ? `- ${fragmentNoticeLine(scaffold.path)}\n` : "") },
    { name: "Agreement", text: a.agreement ?? "" },
    { name: SECTION.reviewer, text: [faultSection(a.receipt), reviewFindingsSection(a.receipt).split("\n").slice(1).join("\n")].filter((x) => x.trim() !== "").join("\n\n") }, { name: SECTION.evidence, text: a.evidence }, ...(a.how ? [a.how] : []), ...(a.reach ? [a.reach] : []), ...(a.since ? [a.since] : []), { name: SECTION.notes, text: [...recorded, ...((a.outputs.intake?.["issue_preflight"] as { unknown?: unknown[] } | undefined)?.unknown?.length ? ["- Loki could not read every earlier pull request for this issue, so one may already cover it."] : []), ...noteLines(a.rest).map((l) => `- ${quoteSafe(l)}`), ...a.notes].filter(Boolean).join("\n") }, { name: "Known holes", text: holesSection(a.receipt) }];
  return prBody({ result: a.result, lead: a.lead, links: [a.links.trim(), a.undo ?? ""].filter(Boolean).join("\n\n"), sections, template: a.template, proof: receiptProof(a.verdict, a.outputs, a.sha), marker: a.marker,
    footer: [signedLine(a.runId, a.sha, a.signed), ...(a.route ? [quoteSafe(a.route)] : []), ...(process.env["LOKI_PR_FOOTER"] === "0" ? [] : ["Built with Loki Mode: https://github.com/asklokesh/loki-mode"])] });
}
/** True while the label could still get worse: the last check (stages/deep.ts) is running on a result that asks nothing more of Loki. */
export const isWaiting = (r: RunResult): boolean => r.who === "loki" && labelOf(r.label).github !== "needs";
/** The loki/receipt commit status, from the result: pending while the last check runs, success for a VERIFIED result or one whose open items a named
 *  person accepted (a protected branch can then merge), pending while items wait for a person, failure for everything else. */
export function receiptStatusOf(r: RunResult, acceptedBy: string | null = null): { state: "success" | "pending" | "failure"; description: string } {
  const shown = labelOf(r.label), line = (name: string): string => fourLines(r).find(([n]) => n === name)![1];
  if (acceptedBy && shown.github !== "needs") return { state: "success", description: `accepted by ${acceptedBy}; ready to merge`.slice(0, 140) };
  return isWaiting(r) ? { state: "pending", description: "Loki is running the whole test suite and starting the app" } : { state: shown.state, description: `${shown.words}: ${shown.state === "success" ? line("Done") : `left: ${line("Left")}`}`.slice(0, 140) };
}
/** Puts a run's final result where the pull request shows it: the result block of the body (what a person wrote around it stays), the bracket of the title,
 *  the label, the loki/receipt status and the issue's comment. One result, written once: nothing here adds a second verdict. A pull request that shows a later
 *  run's result, or whose claim was taken over, keeps that run's: only the status of this run's own commit is set. Returns what could not be done. */
export async function publishResult(a: { r: RunResult; notes?: readonly string[]; repoDir: string; runDir: string; headSha: string; pinnedOrigin: string; env: NodeJS.ProcessEnv; scriptPath?: string }): Promise<string[]> {
  let theirs = false; // a later run owns what the pull request shows
  const out: string[] = [], url = a.r.pr_url ?? "", sh = a.scriptPath ?? DEFAULT_PUSH_SH, push = (args: string[]): number | null => { const rc = spawnBounded([sh, ...args], a.env).status; if (rc === 6) theirs = true; return rc; }; // 6: the push script's claim fence
  if (!isPrUrl(url)) return out;
  const view = spawnSync("gh", ["pr", "view", url, "--json", "title,body,headRefName,state"], { env: a.env, encoding: "utf8", timeout: prChildTimeoutMs(), killSignal: "SIGKILL" });
  const pr = ((): { title?: string; body?: string; headRefName?: string; state?: string } | null => { try { return view.status === 0 ? JSON.parse(view.stdout) as object : null; } catch { return null; } })(), body = pr ? withResultBlock(String(pr.body ?? ""), a.r, a.notes) : null, shown = RESULT_BEGIN.exec(String(pr?.body ?? ""))?.[1];
  if (body === null && shown) { theirs = true; out.push(`the pull request shows the result of ${shown}, so it was left as it is`); }
  else if (!pr) out.push("the pull request could not be read, so its result was not updated");
  else if (pr.state !== "OPEN") out.push(`the pull request is ${String(pr.state).toLowerCase()}, so its text was left as it is`);
  else if (body === null) out.push("the pull request no longer holds Loki's result, so its text was left as it is");
  else {
    const file = join(a.runDir, "pr-body.md"), bare = String(pr.title ?? "").replace(TITLE_HEAD, ""), title = reviewProfile(a.repoDir).title_form ? bare : `${titleHead(a.r.label)}${bare}`;
    writeFileSync(file, body); if (push(["pr-ready", a.repoDir, String(pr.headRefName ?? ""), file, url, "--keep-draft", "--title", title]) !== 0) out.push("the pull request kept its earlier result");
  }
  const sent = async (act: "status.set" | "comment.post", intent: string, target: string, args: string[], look: () => ActOutcome): Promise<boolean> => (await publish<true>({ run: a.r.run_id, runDir: a.runDir, step: "result", act, intent, target, check: () => (theirs && act !== "status.set" ? "a later run owns what the pull request shows" : null) /* the status is on this run's own commit */, send: () => { if (push(args) !== 0) throw new Error(`${act} failed`); return true; }, look, flush: fullFlush })).outcome === "done"; // the ledger: intent before, result after
  const st = receiptStatusOf(a.r); if (SHA_RE.test(a.headSha) && !(await sent("status.set", a.headSha, a.headSha.slice(0, 12), pushArgv({ cmd: "status", sha: a.headSha, ...st, context: "loki/receipt" }), () => "unknown"))) out.push("commit status loki/receipt not set");
  if (theirs) return out;
  if (process.env["LOKI_PR_LABEL"] !== "0") { const miss = applyLokiLabel({ label: a.r.label, url, runDir: a.runDir, env: a.env, timeoutMs: prChildTimeoutMs() }); if (miss) out.push(miss); }
  const note = join(a.runDir, "status-comment.md"), ref = ((): string | null => { try { const i = JSON.parse(readFileSync(join(a.runDir, "issue.json"), "utf8")) as { repo?: unknown; number?: unknown }; return typeof i.repo === "string" && Number.isInteger(i.number) ? `${i.repo}#${i.number as number}` : null; } catch { return null; } })();
  if (ref && existsSync(note)) { writeFileSync(note, (await import("../../util/run_outputs.ts")).issueStatusBody(a.r)); const seen = (): ActOutcome => { const r = spawnBounded([sh, "issue-comment", "--update", "--find", ref, note], a.env); return r.status !== 0 ? "unknown" : /^present$/m.test(r.stdout ?? "") ? "done" : "not_done"; }; if (!(await sent("comment.post", ref, ref, ["issue-comment", "--update", ref, note], seen))) out.push("the issue's comment kept its earlier result"); }
  return out;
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
  return { verdict: capped ? "NOT_PROVEN" : sealed, notProven: sealedNotes.includes(scope.reason!) ? [] : [reason], line: after ? `${line}The receipt was sealed before the pull request's target or branch changed: its label describes ${scope.measured_files ?? "an unknown number of"} files, not what this pull request would merge.\n` : line, scope };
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
const commitsSince = (repoDir: string, sha: string): number | null => { try { const n = Number(safeGit(repoDir, ["rev-list", "--count", `${sha}..HEAD`]).trim()); return Number.isInteger(n) ? n : null; } catch { return null; } };
export async function runPr(ctx: PrContext, signal: AbortSignal, opts: PrOptions = {}): Promise<StageResult> {
  if (signal.aborted) return { status: "failed", data: {}, reason: "aborted before pr started" };
  const pinnedOrigin = ctx.pinnedOrigin;
  if (!pinnedOrigin) return { status: "failed", data: {}, reason: "no pinned origin: refusing to push (Rule of Two)" };
  const seal = (ctx.outputs().seal ?? {}) as { verdict?: Verdict; not_proven?: string[]; receipt_path?: string; receipt_sha256?: string; signed?: boolean; route_line?: string; mutation_line?: string };
  // PUSH-SCAN: before anything leaves the machine, on every route that ends here (the live run, a resumed run, a publish of a finished run). A secret match
  // verify recorded refuses again; anything else is scanned now, a pass verify recorded included: the commit can hold what verify never saw (a restored
  // stash, the backstop commit). A scan that could not finish holds the label like a high-tier one: NOT PROVEN, a draft, the reason first. A file that only has
  // a secret-like name opens a draft and is one thing left for the person; the signed verdict stays.
  const sl = await import("./seal.ts"), vdone = ctx.outputs().verify as Record<string, unknown> | undefined, scanBase = (ctx.outputs().intake as { base_sha?: unknown } | undefined)?.base_sha ?? ctx.baseSha;
  const intakeNow = ctx.outputs().intake as Record<string, unknown> | undefined; let refused = sl.secretPushRefusal(vdone, ctx.runId, intakeNow), scanNote: string | null = null, scanGap = false;
  if (!refused) {
    const scan = await scanBeforePush({ repoDir: ctx.repoDir, base: typeof scanBase === "string" ? scanBase : null, ref: `refs/heads/${ctx.branch}`, branch: ctx.branch, secretScanShPath: opts.secretScanShPath });
    ctx.emit("test.result", "pr", scan.check); refused = scan.refusal && { ...scan.refusal, command: pushByHand(ctx.branch, ((intakeNow?.["continued_from"] as { branch?: string } | undefined)?.branch) ?? null) }; scanNote = scan.note; scanGap = scan.check.result === "not_run";
  }
  if (refused) return { status: "failed", data: { push_refused: refused }, reason: sl.secretPushLine(refused) };
  if (scanNote) process.stderr.write(pushScanNoteLine(scanNote, ctx.branch));
  const scopeGate = prScopeGate(ctx, seal.verdict ?? "NOT_PROVEN", seal.not_proven ?? [], (() => { try { return !!seal.receipt_path && "pr_base" in (JSON.parse(readFileSync(seal.receipt_path, "utf8")) as object); } catch { return false; } })()); // PR-BASE: the one call of the pre-open check; an unknown verdict is never treated as VERIFIED (fail-safe)
  const mg = prMergeGate(ctx.repoDir, ctx.runDir, `refs/heads/${ctx.branch}`, scopeGate.scope.target, seal.not_proven ?? []); // BASE-SYNC (#762): the target may have moved during the run; prScopeGate fetched it
  const sealedReceipt = (() => { try { return seal.receipt_path ? JSON.parse(readFileSync(seal.receipt_path, "utf8")) as Record<string, unknown> : null; } catch { return null; } })();
  let verdict: Verdict = (mg.hold || scanGap) && scopeGate.verdict === "VERIFIED" ? "NOT_PROVEN" : scopeGate.verdict;
  // The seal checked the merge with the target as it was then. A target that moved since holds the label: what was checked is not what would land.
  const movedNote: string[] = []; let movedHold: string | null = null;
  if (verdict === "VERIFIED") {
    const m = (await import("../merge_result.ts")).movedSinceSeal(ctx, sealedReceipt);
    const at = m ? `${m.target} moved from ${m.from.slice(0, 12)}${m.to ? ` to ${m.to.slice(0, 12)}` : ""} after the run was sealed` : "";
    if (m?.held) { movedHold = `the pull request target ${at}: ${m.held}, so the label holds only for the old target`; verdict = "NOT_PROVEN"; ctx.emit("pr.recheck", "pr", { held: movedHold }); }
    else if (m) movedNote.push(`- ${quoteSafe(`${m.target} could not be read again before this was opened: the label holds for it at ${m.from.slice(0, 12)}.`)}`);
  }
  const notProven = collapseNotProven([...(scanGap && !(seal.not_proven ?? []).includes(scanNote!) ? [scanNote!] : []), ...(movedHold ? [movedHold] : []), ...mg.notProven, ...scopeGate.notProven, ...(seal.not_proven ?? [])]); // FC-OUTCOME-FLOOD: display only; receipt.json keeps the full list
  const prScope = movedHold ? { ...scopeGate.scope, ok: false, reason: movedHold } : scopeGate.scope; // the one fact every later reader of this run takes the hold from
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
    // The truth is the branch on origin: this run's tip is pushed to it from the run branch, leased on the head the run started from. No local branch of that name is read or needed.
    let onTop = false; try { safeGit(ctx.repoDir, ["merge-base", "--is-ancestor", cont.head_sha, `refs/heads/${ctx.branch}`]); onTop = true; } catch { onTop = false; }
    if (!onTop) return { status: "failed", data: {}, reason: `continue: ${ctx.branch} is not built on the pull request's head ${cont.head_sha.slice(0, 12)}; nothing pushed, this run's work is on ${ctx.branch}` };
    pushBranch = cont.branch;
  }
  // CLAIM-FENCE (ADR-0007): a claimed run pushes its claim branch (loki/issue-<n>, or the continued draft's branch) leased on its own last pushed tip, as a
  // fast-forward; its local work branch keeps its name. A run branch that does not carry the claim commit releases the claim and publishes as before.
  const im = await import("../../commands/issues_run.ts").catch(() => null), held = im?.heldClaim(ctx.runDir) ?? null;
  let lease = cont?.head_sha, claim = held;
  if (held && cont) { if (held.mode === "continue" && held.branch === cont.branch) lease = held.tip; else claim = null; }
  const link = issueLink(ctx.runDir, verdict), added = cont ? commitsSince(ctx.repoDir, cont.head_sha) : null; // what this run did to the pull request it goes on with
  const goesOn = added === null ? "" : `- ${added === 0 ? `This run added no commit: it checked this pull request again as it was at ${cont!.head_sha.slice(0, 12)}.` : `This run added ${added} commit${added === 1 ? "" : "s"} on top of ${cont!.head_sha.slice(0, 12)} to settle what was open.`}`;
  const bodyFile = join(ctx.runDir, "pr-body.md");
  const beforeAfter = await beforeAfterBlock(ctx.repoDir, ctx.runDir, ((ctx.outputs().verify?.["changed_files"] ?? []) as unknown[]).map(String), ctx.baseSha, { signal, target: settingsTarget(ctx.outputs().intake) });
  const vo = ctx.outputs().verify as { checks?: unknown; pre_red_checks?: unknown } | undefined, failing = verdict === "FAILED" ? failedCheckNames(vo?.checks, Array.isArray(vo?.pre_red_checks) ? (vo.pre_red_checks as unknown[]).map(String) : []) : []; // FAILED-PR: the final verify's blocking failures
  const runEvents = ((): EventEnvelope[] => { try { return readEvents(join(ctx.repoDir, eventsRelPath(ctx.runId))); } catch { return []; } })();
  const intakeOut = ctx.outputs().intake as { base_sha?: unknown } | undefined, baseOf = typeof intakeOut?.base_sha === "string" && SHA_RE.test(intakeOut.base_sha) ? intakeOut.base_sha : null;
  const stat = ((): string => { try { return baseOf ? safeGit(ctx.repoDir, ["diff", "--shortstat", baseOf, ctx.headSha ?? "HEAD", "--", ".", ":(exclude).loki"]).trim() : ""; } catch { return ""; } })();
  const vchecks = (Array.isArray(vo?.checks) ? (vo.checks as { result?: unknown }[]) : []), vpass = vchecks.filter((c) => c.result === "pass").length, vfail = vchecks.filter((c) => c.result === "fail").length;
  const rerun = rerunCommand(ctx.runDir);
  const planEv = runEvents.findLast((e) => (e.type === "stage.completed" || e.type === "stage.skipped") && e.stage === "plan"), codeConflict = runEvents.some((e) => e.type === "stage.completed" && (e.stage === "implement" || e.stage === "fix") && typeof e.data["spec_conflict_reason"] === "string" && e.data["spec_conflict_reason"] !== "");
  const planStop = planEv?.type === "stage.completed" && !codeConflict && typeof planEv.data["spec_conflict_reason"] === "string" && (planEv.data["out_of_repo"] === true || planEv.data["question_blocked"] === true); // RELEASE A: stopped at the understand step, before any session changed code
  const usd = (sealedReceipt?.["cost"] as { usd?: unknown } | undefined)?.usd, heldRun = planStop ? { kind: planEv!.data["out_of_repo"] === true ? "not_here" as const : "question" as const, spentUsd: typeof usd === "number" ? usd : null, where: planEv!.data["out_of_repo"] === true ? String(planEv!.data["spec_conflict_reason"]).replace(/^out-of-repo:\s*/, "").replace(/[\r\n]+/g, " ").slice(0, 400) : null } : null;
  const question = stateHead({ verdict, runId: ctx.runId, question: conflictReasonOf(runEvents) ?? null, card: questionOf(runEvents), held: heldRun,
    done: [stat ? `${stat}, committed on ${ctx.branch}` : `the change is committed on ${ctx.branch}`, vchecks.length ? `checks Loki ran: ${vpass} passed, ${vfail} failed` : "no check result is recorded"], open: notProven });
  // THE RESULT as it stands when the pull request opens. The last check (stages/deep.ts) runs after this on GitHub, and its end writes the final one (publishResult).
  const last: LastCheck = !ctx.noDeep && (verdict === "VERIFIED" || verdict === "NOT_PROVEN") && !otherHost(pinnedOrigin) ? "running" : null, atPr = [...runEvents, { type: "pr.opened", stage: "pr", data: { draft } }, { type: "run.completed", stage: null, ts: new Date().toISOString(), data: { verdict, not_proven: scanNote && !notProven.includes(scanNote) ? [scanNote, ...notProven] : notProven, cost_usd: typeof usd === "number" ? usd : null } }], merge = readMergeState(ctx.runDir);
  const known = { prExists: true, prScopeOk: prScope.ok !== false, prScopeReason: prScope.reason ?? null }, dl0 = verdict === "NOT_PROVEN" ? displayLabel({ ...displayFactsOf(atPr, sealedReceipt, capHit ? "BUDGET_STOP" : verdict, merge), ...known }) : null;
  const advice: Record<string, ItemAdvice> | null = dl0 ? await endOfRunAdvice({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "pr", emit: (t, st, d) => ctx.emit(t as "judge", st as "pr" | null, d) }, dl0, notProven) : null; // JUDGE: the end-of-run advice replaces the fixed next step per open item (display only, null keeps the fixed sentences)
  const result = runResultOf({ runId: ctx.runId, events: atPr, receipt: sealedReceipt, mergeState: merge, last, facts: { ...known, ...(advice ? { advice } : {}) }, repoDir: ctx.repoDir });
  const brief = heldRun ? null : briefOf(planEv?.data["brief"]), asmIn = (ctx.outputs().intake as { assumptions?: unknown } | undefined)?.assumptions;
  // what rests on a private source (a linked ticket, a knowledge note) stays off a public repository, or one whose visibility cannot be read
  const restsOnPrivate = (a: unknown): boolean => PRIVATE_SAYS.some((w) => String(a).endsWith(`(evidence: ${w})`));
  const anyPrivate = (brief !== null && [brief.want, ...brief.done, ...brief.touches].some((p) => p.private)) || (Array.isArray(asmIn) && asmIn.some(restsOnPrivate));
  const publicly = anyPrivate && repoIsPublic(pinnedOrigin, pushEnv(ctx.repoDir, pinnedOrigin), prChildTimeoutMs()) !== false;
  const shared = publicly && Array.isArray(asmIn) ? asmIn.filter((a) => !restsOnPrivate(a)) : asmIn;
  const assumed = heldRun ? "" : assumedSection(shared, planEv?.data["understand"] as { outcome?: unknown; failure?: unknown } | undefined, rerun, { notProven }); // RELEASE A: never again for a choice the open items name (the same function writes HANDOFF.md); a held run asks its question instead
  const understood = brief ? briefMarkdown(brief, { quote: quoteSafe, assumedLines: false, share: publicly ? "public" : "private" }) : ""; // what was understood, each line with its mark and source; what was assumed follows it
  const scanLead = scanNote && !scanGap ? `**Check this before you merge**: ${quoteSafe(scanNote)}. This pull request is a draft for that reason.\n\n` : scanNote ? `**The security scan did not finish before this branch was pushed** (${quoteSafe(scanNote.replace(/^not run: security scan \(|\)$/g, ""))}). Check the diff for secrets before you merge.\n\n` : "";
  const rest = displayLabel({ ...displayFactsOf(atPr, sealedReceipt, capHit ? "BUDGET_STOP" : verdict, merge), ...known }).rest;
  const reading = baseOf ? readingInputs(ctx.repoDir, baseOf, ctx.headSha ?? "HEAD", notProven) : null;
  const order = reading ? readingOrder(...reading, readConcerns(ctx.runDir)) : null;
  const orderRows = reading ? readingRows(...reading) : [];
  if (orderRows.length) { ctx.emit("reading.order", "pr", { rows: orderRows.slice(0, 12).map(({ path, added, deleted, why }) => ({ path, added, deleted, why })), more: Math.max(0, orderRows.length - 12) }); } // display only: the same 12 and the same count as the pull request text
  const reach = baseOf ? recordReach(ctx.repoDir, ctx.runDir, baseOf, ctx.headSha ?? "HEAD", (d) => ctx.emit("estate.reach", "pr", d)) : null; // what the change reaches in the systems Loki reads
  const sameChange = (ctx.outputs().implement as { checks_only?: unknown } | undefined)?.checks_only === true ? im?.continuedWork(ctx.runDir)?.dir : undefined; // only open checks ran: the earlier run's shape stands
  const explained = reading && baseOf && !capHit ? await explainChange( // past a cap a person set, nothing more is bought
    { runDir: ctx.runDir, repoDir: ctx.repoDir, baseSha: baseOf, head: ctx.headSha ?? "HEAD", emit: (t, st, d) => ctx.emit(t as "judge", st as "pr" | null, d) },
    { asks: labelAsks(ctx.provider, ctx.outputs().intake, ctx.outputs().plan, ctx.repoDir).asks, files: reading[0], checks: (Array.isArray(vo?.checks) ? vo.checks as { name?: unknown; result?: unknown }[] : []).map((c) => ({ name: String(c.name), result: String(c.result) })), ...(sameChange !== undefined ? { from: sameChange } : {}) },
  ) : null;
  const how = explainSection(explained, baseOf ? changedRows(ctx.repoDir, baseOf, ctx.headSha ?? "HEAD") : [], order);
  const profile = reviewProfile(ctx.repoDir);
  const tipSigned = /^Signed-off-by:/m.test(((): string => { try { return safeGit(ctx.repoDir, ["log", "-1", "--format=%B", `refs/heads/${ctx.branch}`]); } catch { return ""; } })());
  const onto = scopeGate.scope.target.startsWith("origin/") ? scopeGate.scope.target.slice("origin/".length) : base ?? "<base branch>";
  const signLead = profile.sign_off && !tipSigned && !heldRun ? `${signOffSay(onto)}\n\n` : "";
  const env = pushEnv(ctx.repoDir, pinnedOrigin);
  // Loki's older open pull requests of this issue: which ones this one replaces is read before the text is written, so the ones that stay open are named in it
  const older = await im?.olderOwn({ repoDir: ctx.repoDir, runDir: ctx.runDir, branch: pushBranch, on: cont?.pr_url ?? null, replaces: !!im?.closeOlderOn(process.env) && result.label === "VERIFIED" && !draft /* one that is not proven never replaces one that is */, env }) ?? { close: [], leave: [] };
  // Only one that states it is not verified is closed; those left open with that result are named as such
  const unverified = new Set(im?.olderUnverified({ repoDir: ctx.repoDir, runDir: ctx.runDir, numbers: [...older.close, ...older.leave], env }) ?? []);
  const toClose = older.close.filter((n) => unverified.has(n)), left = [...older.leave, ...older.close.filter((n) => !unverified.has(n))];
  const nums = (l: number[]): string => l.map((n) => `#${n}`).join(", "), notVerified = left.filter((n) => unverified.has(n)), others = left.filter((n) => !unverified.has(n));
  const stillOpen = [notVerified.length ? `- Older pull requests of this issue that are not verified: ${nums(notVerified)} (left open).` : "", others.length ? `- Also open for this issue and left open: ${nums(others)}.` : ""].filter(Boolean).join("\n");
  // the Hub's address goes only on a pull request of a repository read as private
  const taken = String((ctx.outputs().intake as { task?: unknown } | undefined)?.task ?? ""), page = heldRun ? null : hubRunPage(process.env, ctx);
  // asked of the host only when there is a statement or an address to publish
  const stated = statedIn(taken, "request"), secret = !heldRun && (page !== null || stated.who !== null || stated.how !== null) && repoIsPublic(pinnedOrigin, env, prChildTimeoutMs()) === false;
  const effect = heldRun ? "" : `${effectSection(taken, secret ? page : null, secret)}\n\n`;
  writeFileSync(bodyFile, noLocalPaths(resultBody({ agreement: agreementSection(ctx.runDir), runId: ctx.runId, verdict, result, receipt: sealedReceipt, outputs: ctx.outputs(), rest, assumed: understood + assumed, lead: scanLead + mg.bodyLead + signLead, links: question + effect + partLink(String((ctx.outputs().intake as { task?: unknown } | undefined)?.task ?? ""), link + stackSection(process.env, base, link !== "", ctx.repoDir)), evidence: evidenceSection(seal.receipt_path) + beforeAfter, notes: [...movedNote, goesOn, stillOpen, scopeGate.line.trim(), specPrLine(process.env).trim()],
    sha: seal.receipt_sha256 ?? null, signed: typeof seal.signed === "boolean" ? seal.signed : null, route: typeof seal.route_line === "string" ? seal.route_line : null, template: readPrTemplate(ctx.repoDir), marker: aiMarkerLine({ runId: ctx.runId, provider: ctx.provider, model: ctx.model, agent: builderNameOf(runEvents) }), repoDir: ctx.repoDir, how, reach, since: sinceSection(runEvents), undo: undoLine(ctx.repoDir, baseOf, `refs/heads/${ctx.branch}`) }), ctx.repoDir), "utf8");
  const title = prTitle(verdict === "VERIFIED" && result.label !== verdict ? "NOT_PROVEN" : verdict, ctx.runDir, String((ctx.outputs().intake as { task?: unknown } | undefined)?.task ?? ""), failing, result.label, profile.title_form, reading?.[0].map((f) => f.path) ?? []); // PR-FIRST-1 prefix, FireLater#21 wording, FAILED-PR check label
  const scriptPath = opts.pushScriptPath ?? DEFAULT_PUSH_SH;
  const pushedSha = ((): string => { try { return safeGit(ctx.repoDir, ["rev-parse", "-q", "--verify", `refs/heads/${ctx.branch}^{commit}`]).trim(); } catch { return ""; } })();
  let fenceNote: string | null = null; // set by stillHeld below once the claimed branch moved off this run's tip; the ledger's check reads it
  const pr = await runPushPrLedgered({ repoDir: ctx.repoDir, branch: pushBranch, title, bodyFile, draft, pinnedOrigin, base, scriptPath, env, ...(lease ? { lease } : {}), ...(cont ? { src: `refs/heads/${ctx.branch}` } : {}) }, { run: ctx.runId, runDir: ctx.runDir, check: () => fenceNote, emit: (t, d) => ctx.emit(t as unknown as EventType, "pr", d) }); // the ledger records branch.push and pr.open; a resumed run looks at the remote first
  if (!pr.ok && pr.lost && claim) { im!.writeClaim(ctx.runDir, { ...claim, released: true }); } // lost: this run no longer holds it, so nothing releases or compares it later
  if (!pr.ok && pr.lost && cont) return { status: "failed", data: { claim_lost: true }, reason: `continue: ${cont.branch} changed on origin while this run worked (${/is at (\S+),/.exec(pr.reason)?.[1]?.slice(0, 12) ?? "another commit"}, this run started from ${cont.head_sha.slice(0, 12)}); nothing pushed, this run's work is on ${ctx.branch}` }; // the one deliberate stop (ADR-0007): what someone else pushed is never written over
  if (!pr.ok) return { status: "failed", data: { publish_class: pr.class ?? "other" }, reason: pr.reason + publishFallback(ctx.runDir, pushBranch, base) };
  const { url, localOk, existing } = pr;
  if (claim && lease && /^[0-9a-f]{40,64}$/.test(pushedSha)) im!.writeClaim(ctx.runDir, { ...claim, tip: pushedSha }); // the run's own last pushed tip: the lease of its next push
  // CLAIM-FENCE side effects (ADR-0007 item 2): before each pull request side effect the claimed branch is read again; once it moved off this run's
  // tip, the run was taken over and makes no further side effect. Read-then-act narrows the window, it does not close it; every side effect is idempotent.
  const stillHeld = (): boolean => {
    if (!claim || !lease || fenceNote) return fenceNote === null;
    const r = spawnBounded([scriptPath, "ref-tip", pushBranch], env), m = /^tip ([0-9a-f]{40,64})$/m.exec(r.stdout ?? ""), gone = r.status === 0 && /^absent$/m.test(r.stdout ?? "");
    if ((m && m[1] !== pushedSha) || gone) { fenceNote = `claim taken over after this run's push: ${pushBranch} is ${gone ? "gone" : `at ${m![1]!.slice(0, 12)}`}, not at this run's ${pushedSha.slice(0, 12)}; no further pull request side effect was made`; }
    return fenceNote === null;
  };
  const contNotes: string[] = []; // #687: the same pull request gets this run's body and title; a draft stays a draft until a run proves it
  if (cont && existing === true && !localOk && stillHeld()) { const rr = await refreshPr({ repoDir: ctx.repoDir, branch: pushBranch, bodyFile, url, pinnedOrigin, scriptPath, env, keepDraft: draft, title }); if (!rr.ok) contNotes.push(`the continued pull request kept its old body: ${rr.reason}`); }
  else if (cont && existing === false) contNotes.push(`the draft ${cont.pr_url} was no longer open, so this run opened ${url} from the same branch`);
  else if (!cont && existing === true && !localOk) { const rr = await refreshPr({ repoDir: ctx.repoDir, branch: pushBranch, bodyFile, url, pinnedOrigin, scriptPath, env, keepDraft: draft, title }); if (!rr.ok) contNotes.push(`the open pull request kept its old body: ${rr.reason}`); } // ADR-0007: the one pull request of this branch is rewritten at the end, never a second one
  if (draft && !localOk && !otherHost(pinnedOrigin)) recordRunDraft(ctx.runDir, url, pushBranch);
  ctx.emit("pr.opened", "pr", { url, draft, existing });
  if (toClose.length && im!.closeOlderOn(process.env) && !localOk && stillHeld()) {
    const said = await im!.closeOlder({ ctx: { run: ctx.runId, runDir: ctx.runDir, check: () => fenceNote, emit: (t, d) => ctx.emit(t as unknown as EventType, "pr", d) }, repoDir: ctx.repoDir, numbers: toClose, newer: url, sh: im!.claimSh(ctx.repoDir, pinnedOrigin, { scriptPath, env }), env });
    for (const line of said) process.stderr.write(`loki: ${line}\n`);
  }
  const headSha = ctx.headSha ?? safeGit(ctx.repoDir, ["rev-parse", "HEAD"]).trim();
  const notProvenOut: string[] = [];
  const statusHost = otherHostFor(pinnedOrigin), statusCan = statusHost && !localOk ? await statusHost.can(pinnedOrigin, hostEnv(statusHost, env)) : null; // another host: the status goes through its adapter when it can say so
  if (!localOk && (!statusHost || statusCan?.setStatus === true) && SHA_RE.test(headSha) && stillHeld()) { // the result as a commit status on this head, so a branch rule can require it; a later push by anyone has none
    if (!(await runReceiptStatusLedgered({ repoDir: ctx.repoDir, sha: headSha, ...receiptStatusOf(result), pinnedOrigin, scriptPath, env }, { run: ctx.runId, runDir: ctx.runDir, check: () => fenceNote }))) notProvenOut.push("commit status loki/receipt not set"); // non-fatal: the pull request is open
  }
  // The open findings at their lines, and a reply on the threads of the closed ones, on the head this run pushed. A FAILED run's backstop commit can move lines, so it is done only on the sealed head.
  const rows = findingRows(sealedReceipt), closed = closedFindingRows(sealedReceipt), change = /\/(\d+)\/?$/.exec(url)?.[1];
  // A continued change: what the earlier run could not close goes with this run's closed findings, and the host is asked again even when there is nothing new.
  const before = cont?.continues?.run_id, stillOpenIds = new Set(openFindings(sealedReceipt).map((d) => d.id));
  const resolved = new Set<string>(); // threads an earlier run of this change resolved: one that is open again was opened by a person and stays theirs
  if (before && /^[A-Za-z0-9_-]+$/.test(before)) {
    const d = readEvents(join(dirname(ctx.runDir), before, "events.jsonl")).findLast((e) => e.type === "pr.findings")?.data;
    for (const key of ["settled", "settled_before"]) for (const id of Array.isArray(d?.[key]) ? (d[key] as unknown[]) : []) if (typeof id === "string") resolved.add(id);
    for (const x of ((d?.["unsettled"] ?? d?.["skipped"]) as { id?: unknown }[] | undefined) ?? []) {
      const id = x?.id;
      if (typeof id === "string" && !stillOpenIds.has(id) && !closed.some((c) => c.id === id)) closed.push({ id, text: "Closed: a later check of this change no longer finds it." });
    }
  }
  if ((rows.length || closed.length || cont) && change && !localOk && (verdict !== "FAILED" || sealedReceipt?.["head_sha"] === pushedSha) && stillHeld()) {
    const host = statusHost ?? (await import("../../integrations/github.ts")).githubAdapter(); // a host without the call changes nothing
    const at = await host.placeFindings?.({ repoDir: ctx.repoDir, pinnedOrigin, env: statusHost ? hostEnv(statusHost, env) : env, change, head: pushedSha, rows: rows.map((r) => ({ ...r, text: noLocalPaths(r.text, ctx.repoDir) })), ...(closed.length || cont ? { closed, leave: [...new Set([...stillOpenIds, ...resolved])] } : {}) });
    if (at?.ok) ctx.emit("pr.findings", "pr", { placed: at.value.placed, settled: at.value.settled, ...(resolved.size ? { settled_before: [...resolved] } : {}), skipped: at.value.skipped, unsettled: at.value.skipped.filter((x) => !rows.some((r) => r.id === x.id)) });
    const unplaced = at?.ok ? at.value.skipped.filter((x) => rows.some((r) => r.id === x.id)).length : 0, unsettled = at?.ok ? at.value.skipped.length - unplaced : 0;
    const miss = !at ? null : !at.ok ? at.reason : [unplaced ? `${unplaced} of ${rows.length} findings were not placed at a line and stay in the pull request text` : "", unsettled ? `${unsettled} threads of closed findings were left as they were` : ""].filter(Boolean).join("; ") || null;
    if (miss) process.stderr.write(`loki: ${miss}\n`);
  }
  const commentOn = receiptCommentOn(ctx.repoDir, baseOf ?? ctx.baseSha);
  const passport = await buildPassport(ctx.runDir, process.env, { anyVerdict: true, inFlight: true }); // the run is still publishing: no run.completed yet
  const unsigned = commentOn && !localOk ? unsignedReceiptNote(passport) : null; // a local origin has no pull request to comment on
  if (unsigned) { notProvenOut.push(unsigned); ctx.emit("receipt.unsigned", "pr", { reason: unsigned }); } // an unsigned comment is never silent (LOKI_PR_PASSPORT=0 included)
  const proofFolder = sealedReceipt ? buildProofFolder(ctx.runDir, sealedReceipt, passport, ctx.repoDir, undefined, result.label) : null; // #849: files beside the record, never on the branch
  const proofFiles = proofFolder ? proofFilesNote(proofFolder, ctx.runId) : null;
  const receiptComment = renderReceiptComment({
    proofFiles, verdict, draft, draftReason: draftReason(verdict, capHit), notProven: [...notProven, ...notProvenOut].map((l) => noLocalPaths(l, ctx.repoDir)), signed: typeof seal.signed === "boolean" ? seal.signed : null,
    receiptSha256: seal.receipt_sha256 ?? null, runId: ctx.runId, mutationProof: seal.mutation_line ?? null, display: result.label === verdict ? null : labelOf(result.label).words,
    passport,
    costUsd: typeof (sealedReceipt?.["cost"] as { usd?: unknown } | undefined)?.usd === "number" ? (sealedReceipt!["cost"] as { usd: number }).usd : null,
    publicRepo: localOk || otherHost(pinnedOrigin) ? null : repoIsPublic(pinnedOrigin, env, prChildTimeoutMs()),
  }); // the same items as the PR body (no new exposure), plus this stage's own commit-status misses
  if (!localOk && !otherHost(pinnedOrigin) && process.env["LOKI_PR_LABEL"] !== "0" && !isWaiting(result) && stillHeld()) { const miss = applyLokiLabel({ label: result.label, url, runDir: ctx.runDir, env, timeoutMs: prChildTimeoutMs() }); if (miss) notProvenOut.push(miss); } // the label on the pull request and the issue, once the result is final (the last check's end sets it otherwise); LOKI_PR_LABEL=0 opts out
  const commentMiss = !commentOn ? null : stillHeld() ? await postReceiptCommentLedgered({ scriptPath, env, runDir: ctx.runDir, url, timeoutMs: prChildTimeoutMs(), comment: receiptComment }) : "receipt comment not posted (the claim was taken over)";
  if (commentMiss) notProvenOut.push(commentMiss);
  if (proofOnPrOn(env) && !localOk && proofFolder && stillHeld()) {
    const p = await publishProof({ repoDir: ctx.repoDir, prUrl: url, headSha: pushedSha, folder: proofFolder, runId: ctx.runId, env });
    if (p.warning) notProvenOut.push(p.warning);
  }
  if (verdict !== "SPEC_CONFLICT" && stillHeld()) await (await import("../../integrations/writeback.ts")).writeBack({ phase: verdict === "FAILED" ? "failed" : "done", ...(verdict === "FAILED" ? { reason: `failing: ${failing.join(", ") || "see the receipt"}` } : {}), verdict: verdict === "VERIFIED" && result.label !== verdict ? "NOT_PROVEN" : verdict, prUrl: url, receiptSha256: seal.receipt_sha256 ?? null, task: String((ctx.outputs().intake as { task?: unknown } | undefined)?.task ?? "") }); // B6: opt-in, never throws; the verdict the pull request shows
  { const kl = await (await import("../../e10ext/knowledge_facts.ts")).deliverSeparateKnowledge({ repoDir: ctx.repoDir, runDir: ctx.runDir, runId: ctx.runId, workPrUrl: url, agent: builderNameOf(runEvents)?.split(" ")[1] ?? null, push: (branch, title, bodyFile, from) => runScannedPushPr({ repoDir: ctx.repoDir, branch, title, bodyFile, draft: false, pinnedOrigin, base, scriptPath, env, scanBase: from }) }); if (kl) process.stderr.write(`${kl}\n`); } // knowledge.delivery: separate-pr, its own pull request after the work one; never fails the run
  notProvenOut.push(...contNotes, ...(fenceNote ? [fenceNote] : []));
  if (scanNote && !(seal.not_proven ?? []).includes(scanNote)) notProvenOut.unshift(scanNote); // PUSH-SCAN: the result reads it from the run's last event
  if (scopeGate.notProven.length) notProvenOut.unshift(...scopeGate.notProven); // PR-BASE: the run's own not-proven list and console carry the reason too
  if (movedHold) notProvenOut.unshift(movedHold);
  return { status: "completed", data: { pr_url: url, draft, existing, pr_scope: prScope, ...(notProvenOut.length ? { not_proven: notProvenOut } : {}) } };
}
export const stage: Stage = {
  name: "pr", targetS: 15, limitS: 60, run: (ctx, signal) => runPr(ctx as PrContext, signal),
};
