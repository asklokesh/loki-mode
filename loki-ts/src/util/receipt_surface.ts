// GitHub receipt comment. The PR body already carries the same facts (e10ext/reviewer_body.ts).
// This is the short comment a reviewer sees without opening the body. No new receipt format.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pushArgv } from "../engine10/types.ts";
import { run } from "./shell.ts";
import type { Passport } from "./receipt_bundle.ts";

export interface ReceiptCommentInput {
  /** #760 F2: the display label and reason of a PARTIAL receipt ("READY FOR REVIEW (1 item to check)"); absent for every other verdict. */
  display?: string | null;
  verdict: string;
  draft: boolean;
  draftReason: string | null;
  notProven: readonly string[];
  receiptSha256: string | null;
  runId: string;
  /** Wall-on-the-old-tree line from seal, when mutation proof ran. Absent on older callers. */
  mutationProof?: string | null;
  /** Proof passport (DSSE envelope + public JWK) for a VERIFIED run; a `missing` reason is printed as a plain "not signed" line. Absent: nothing is added. */
  passport?: Passport | null;
  /** ADR-0007 section 2: the run's cost in USD, printed only when publicRepo is false (a private repository); null or absent prints nothing. */
  costUsd?: number | null;
  /** true public, false private, null unknown. Cost is shown only for a repository known to be private. */
  publicRepo?: boolean | null;
}

/** The hidden line that keys a receipt comment to its run (ADR-0007 section 2): the push script edits the one comment carrying it, so a
 *  later push of the same run updates its comment and another run on the same pull request gets its own. The run id is limited to
 *  characters that are safe in a jq string and a grep -F needle; any other id gets no line and the comment falls back to one per pull request. */
export const RUN_MARK_RE = /^<!-- loki-receipt-run: ([A-Za-z0-9._-]{1,128}) -->$/m;
export const runMarkLine = (runId: string): string | null => (/^[A-Za-z0-9._-]{1,128}$/.test(runId) ? `<!-- loki-receipt-run: ${runId} -->` : null);
export const runIdOfComment = (body: string): string | null => RUN_MARK_RE.exec(body.replace(/\r\n?/g, "\n"))?.[1] ?? null;

/** The last lines of a run. Same facts as the receipt: verdict, money, time, checks the harness ran, fail-to-pass, hash. A null dollar amount is "not measured", never $0. */
export function renderProofCard(i: {
  verdict: string;
  usd: number | null;
  wallS: number;
  checks: number;
  mutationProof: string | null;
  sha: string | null;
  tampered?: boolean;
}): string {
  const verdict = i.tampered ? "TAMPERED" : i.verdict;
  const cost = i.usd == null ? "cost not measured" : `$${i.usd.toFixed(2)}`;
  const secs = Number.isFinite(i.wallS) && i.wallS >= 0 ? Math.round(i.wallS) : 0;
  const n = Number.isFinite(i.checks) && i.checks > 0 ? Math.floor(i.checks) : 0;
  const proof = i.mutationProof ?? "fail-to-pass: no proof line on the receipt";
  const sha = i.sha ? `sha256:${i.sha}` : "receipt not sealed";
  return [`LOKI ${verdict}`, `${cost} in ${secs}s, ${n} checks run outside the model`, proof, sha].join("\n");
}

/** AWE knobs (LOKI_AWE_DIFF_EARLY, LOKI_AWE_PROOF_CARD, LOKI_AWE_LIVE_COST): presentation only, on by default, "0" turns one off. */
export const aweOn = (name: "LOKI_AWE_DIFF_EARLY" | "LOKI_AWE_PROOF_CARD" | "LOKI_AWE_LIVE_COST", env: NodeJS.ProcessEnv = process.env): boolean => (env[name] ?? "").trim() !== "0";

/** AWE-2: what the proof card says, read from receipt.json alone. `green` is true for a "yes" fail-then-pass proof whose every proving file passed in verify, or for an
 *  own proof (a proof-script step that fails in a copy without the change); a "no", an inconclusive proof with no own proof, or a receipt with no proof line ("not run") is never green. */
export interface ProofCard { green: boolean; state: "shown" | "not shown" | "not run"; why: string; before: { file: string; lines: string[]; after: string; step?: true }[]; notProven: string[]; notProvenMore: number }
const MAX_CARD_NOT_PROVEN = 8;
export function proofCardOf(receipt: Record<string, unknown> | null | undefined): ProofCard {
  const r = receipt ?? {}, outcome = r["mutation_outcome"], line = typeof r["mutation_proof"] === "string" ? (r["mutation_proof"] as string) : "";
  const checks = Array.isArray(r["checks"]) ? (r["checks"] as { name?: unknown; result?: unknown }[]) : [];
  const np = (Array.isArray(r["not_proven"]) ? (r["not_proven"] as unknown[]) : []).filter((x): x is string => typeof x === "string").map((x) => x.replace(/[\x00-\x1f\x7f]+/g, " ").trim()).filter(Boolean);
  const notProven = np.slice(0, MAX_CARD_NOT_PROVEN), notProvenMore = Math.max(0, np.length - MAX_CARD_NOT_PROVEN);
  const afterOf = (file: string): string => { const c = checks.find((k) => typeof k.name === "string" && k.name.endsWith(`:${file}`)); return typeof c?.result === "string" ? c.result : "not recorded"; };
  const rows = (Array.isArray(r["mutation_before"]) ? (r["mutation_before"] as { file?: unknown; lines?: unknown }[]) : []).filter((b) => typeof b.file === "string").map((b) => ({ file: b.file as string, lines: (Array.isArray(b.lines) ? b.lines : []).filter((l): l is string => typeof l === "string"), after: afterOf(b.file as string) }));
  const reason = /\(([^()]*)\)\s*$/.exec(line)?.[1];
  if (outcome === "yes" && rows.length > 0 && rows.every((b) => b.after === "pass")) return { green: true, state: "shown", why: "", before: rows, notProven, notProvenMore };
  const own = r["own_proof"] as { ok?: unknown; steps?: unknown; before?: unknown } | undefined, ownSteps = own?.ok === true && Array.isArray(own.steps) ? own.steps.filter((s): s is string => typeof s === "string") : [], ownLines = new Map((Array.isArray(own?.before) ? (own!.before as { step?: unknown; lines?: unknown }[]) : []).filter((b) => typeof b.step === "string").map((b) => [b.step as string, (Array.isArray(b.lines) ? b.lines : []).filter((l): l is string => typeof l === "string")]));
  if (ownSteps.length > 0) return { green: true, state: "shown", why: "", before: ownSteps.slice(0, 5).map((s) => ({ file: s, lines: ownLines.get(s) ?? [], after: "pass", step: true as const })), notProven, notProvenMore };
  if (outcome === "yes") return { green: false, state: "not run", why: rows.length === 0 ? "the receipt names no test file for the proof" : "a proving test did not pass after the change", before: [], notProven, notProvenMore };
  if (outcome === "no") return { green: false, state: "not shown", why: "the new tests also pass on your old code, so they do not show the fix", before: [], notProven, notProvenMore };
  return { green: false, state: "not run", why: receipt == null ? "no trusted receipt was sealed" : outcome === "inconclusive" ? `inconclusive${reason ? `: ${reason}` : ""}` : "the fail-then-pass proof runs only on a VERIFIED run", before: [], notProven, notProvenMore };
}
/** receipt.json at a sealed path, or null when absent or unreadable (the card then reads "not run"). */
export function readReceiptAt(path: unknown): Record<string, unknown> | null {
  if (typeof path !== "string" || !path) return null;
  try { const r: unknown = JSON.parse(readFileSync(path, "utf8")); return typeof r === "object" && r !== null && !Array.isArray(r) ? (r as Record<string, unknown>) : null; } catch { return null; }
}
/** One Before line: a proof-script step that fails in a copy without the change, or a test file that fails on the base code. */
export const proofRowLead = (b: { file: string; lines: string[]; step?: true }, base: string): string => (b.step ? `proof step ${b.file} fails in a copy of the checkout without the change` : `${b.file} fails on ${base}`) + (b.lines.length ? (b.step ? ", with:" : " with:") : " (output line not recorded)");
/** D48 default output: the proof card as one line (yes/no plus the proving test files); the full card prints under --verbose. */
export function renderAweProofLine(c: ProofCard): string {
  const files = c.before.map((b) => b.file), named = files.slice(0, 2).join(", ") + (files.length > 2 ? ` +${files.length - 2} more` : "");
  if (c.green && c.before.every((b) => b.step)) return `Proof: yes, proof step ${named} fails without the change and passes with it`;
  return c.green ? `Proof: yes, ${named} fails on your code and passes after the change` : c.state === "not shown" ? `Proof: no (${c.why})` : `Proof: not run (${c.why})`;
}
/** Terminal proof card, printed after the summary. Green (when color is on) only for a shown proof. */
export function renderAweProofCard(c: ProofCard, color = false): string {
  const g = (s: string): string => (color && c.green ? `\x1b[32m${s}\x1b[0m` : s);
  const L = [c.green ? `Proof: ${g("fail-then-pass shown")}` : `Proof: ${c.state} (${c.why})`];
  for (const b of c.before) { L.push(`  Before: ${proofRowLead(b, "your code")}`, ...b.lines.map((l) => `    ${l}`), b.step ? "  After: passes on the change" : "  After: passes"); }
  L.push(c.notProven.length ? "Not proven:" : "Not proven: none listed on the receipt", ...c.notProven.map((n) => `  - ${n}`), ...(c.notProvenMore ? [`  - (+${c.notProvenMore} more in receipt.json)`] : []));
  return L.join("\n");
}

/** Structured PR comment: outcome, receipt hash, verify command, PROVEN vs NOT PROVEN. */
export function renderReceiptComment(i: ReceiptCommentInput): string {
  const proven = i.verdict === "VERIFIED" && !i.draft
    ? "PROVEN: sealed verdict VERIFIED"
    : `PROVEN: no verified claim (verdict ${i.verdict})`;
  const items = i.notProven.length > 0 ? i.notProven.map((p) => `- ${p}`) : ["- none"];
  const mark = runMarkLine(i.runId), cost = i.publicRepo === false && typeof i.costUsd === "number" && Number.isFinite(i.costUsd) ? `- Cost: $${i.costUsd.toFixed(2)}` : null;
  return [
    "<!-- loki-receipt -->", // first line: engine10-push.sh issue-comment exempts only a body that starts with it
    ...(mark ? [mark] : []),
    "## Loki receipt",
    `- Outcome: ${i.verdict}${i.draft ? ` (DRAFT${i.draftReason ? `: ${i.draftReason}` : ""})` : ""}${i.display ? `; shown as ${i.display}` : ""}`, // #760 F2: the display label beside the signed verdict, never in place of it
    `- Receipt: ${i.receiptSha256 ? `sha256:${i.receiptSha256}` : "not sealed"}`,
    `- Verify: \`loki verify ${i.runId}\``,
    ...(cost ? [cost] : []),
    `- ${proven}`,
    ...(i.mutationProof ? [`- Proof: ${i.mutationProof}`] : []),
    "## NOT PROVEN",
    ...items,
    ...passportLines(i.passport),
    ...(i.publicRepo === true && i.passport && !("missing" in i.passport) ? ["- Note: the signed envelope above is the whole receipt, so it includes this run's cost figures (the summary above leaves them out). To keep them off this public repository, set `receipts.pr_comment: false` in loki.yaml on the default branch."] : []), // ADR-0007 section 2: the summary omits cost on a public repository; the signed payload is never changed
    "",
  ].join("\n");
}

const DSSE_MARK = "<!-- loki-passport:dsse -->", JWK_MARK = "<!-- loki-passport:jwk -->";
function passportBlock(mark: string, file: string, body: string): string[] {
  return [mark, `<details><summary>${file}</summary>`, "", "```json", body, "```", "", "</details>"];
}
/** The one not-proven line (and receipt.unsigned reason) of a receipt comment that carries no signed envelope; null when it carries one. */
export function unsignedReceiptNote(p: Passport): string | null {
  return "missing" in p ? `receipt comment not signed: ${p.missing}` : null;
}
function passportLines(p: Passport | null | undefined): string[] {
  if (!p) return [];
  if ("missing" in p) return ["## Not signed", `- This receipt is not signed, so anyone checking it reads it as unverified. Why: ${p.missing}`];
  const record = p.verdict !== undefined && p.verdict !== "VERIFIED" && p.verdict !== "ALREADY_SATISFIED";
  return [
    record ? "## Signed run record" : "## Proof passport",
    ...(record ? [`This is the signed record of a ${p.verdict} run. It shows what the run reported, not that the change works.`] : []),
    "Save the two blocks below as receipt.dsse.json and pubkey.jwk, then run `loki verify --pubkey pubkey.jwk receipt.dsse.json`. Check that the key id is one you trust and the commit is this PR's head.",
    `- Key id: ${p.kid}`,
    `- Commit: ${p.head}`,
    ...passportBlock(DSSE_MARK, "receipt.dsse.json", p.envelope),
    ...passportBlock(JWK_MARK, "pubkey.jwk", p.jwk),
  ];
}

/** The passports a comment body carries, in order. Render and parse live here so they cannot drift apart. */
export function passportsIn(body: string): { envelope: string; jwk: string | null }[] {
  const grab = (mark: string, from: number): { text: string; end: number } | null => {
    const at = body.indexOf(mark, from);
    if (at < 0) return null;
    const m = /```json\r?\n([\s\S]*?)\r?\n```/.exec(body.slice(at + mark.length));
    return m ? { text: m[1]!.trim(), end: at + mark.length + m.index + m[0].length } : null;
  };
  const out: { envelope: string; jwk: string | null }[] = [];
  for (let from = 0; ;) {
    const e = grab(DSSE_MARK, from);
    if (!e) break;
    const nextDsse = body.indexOf(DSSE_MARK, e.end), j = grab(JWK_MARK, e.end);
    out.push({ envelope: e.text, jwk: j && (nextDsse < 0 || body.indexOf(JWK_MARK, e.end) < nextDsse) ? j.text : null });
    from = e.end;
  }
  return out;
}

/** GitHub PR number from a push-pr URL. Local and GitLab URLs return null (no comment). */
export function prNumberFromUrl(url: string): string | null {
  const m = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)$/.exec(url);
  return m?.[1] ?? null;
}

/**
 * Upsert the receipt comment through engine10-push.sh issue-comment --update, keyed on the
 * <!-- loki-receipt --> marker, so a re-run or resume on the same PR edits one comment.
 * Returns null when there is nothing to post or the post succeeded.
 * Returns a NOT PROVEN line (with the exit status and first stderr line) when the post failed. Never throws.
 */
export function postReceiptComment(a: {
  scriptPath: string;
  env: NodeJS.ProcessEnv;
  runDir: string;
  url: string;
  comment: string;
  timeoutMs: number;
}): string | null {
  const num = prNumberFromUrl(a.url);
  if (!num) return null;
  try {
    const file = join(a.runDir, "receipt-comment.md");
    writeFileSync(file, a.comment, "utf8");
    const r = spawnSync("bash", [a.scriptPath, "issue-comment", "--update", `#${num}`, file], {
      env: a.env,
      encoding: "utf8",
      timeout: a.timeoutMs,
      killSignal: "SIGKILL",
    });
    if (r.status === 0) return null;
    const why = (r.stderr ?? "").split("\n").map((l) => l.trim()).find(Boolean)?.slice(0, 160);
    return `receipt comment not posted (exit ${r.status ?? r.signal ?? "unknown"}${why ? `: ${why}` : ""})`;
  } catch {
    return "receipt comment not posted";
  }
}

/** PR number at the end of a push-pr URL (any host). Looser than prNumberFromUrl on purpose: the deep-verify comment accepts a non-github URL. */
const PR_NUMBER_RE = /\/pull\/(\d+)$/;
type CommentCheck = { name: string; cmd?: string; result: string; reason?: string; base_red?: boolean; base_matches?: string[]; secret_matches?: string[]; load_note?: string; attributed?: boolean; base_compare?: "not_measured" | "differs"; names_changed?: boolean };
/** DEEP-BLAME: a fail is the change's only when deep verify measured it so (attributed); a fail with no measured cause is listed for a person to look at, never as a failure of the change. */
const blamed = (c: CommentCheck): boolean => c.result === "fail" && c.base_red !== true && c.attributed === true, preExisting = (c: CommentCheck): boolean => c.result === "fail" && (c.base_red === true || (c.attributed !== true && c.base_compare === "differs"));
/** DEEP-BASE: a fail whose base could not be measured (deep verify tried: the run timed out, setup failed, or its dependencies could not be given to the base). */
const unknownCause = (c: CommentCheck): boolean => c.result === "fail" && !blamed(c) && !preExisting(c);

/** What a red app check means, in words. */
const APP_WORDS: Readonly<Record<string, string>> = { "app boot": "The app does not start", "http probe": "The app does not answer its health check" };
/** The first line and the marker of the deep verify comment. The marker lets Loki's own comment (posted under the user's login) never be read as a request (pr_lessons.ts also leaves out comments earlier releases posted without it, by DEEP_COMMENT_LEAD). */
export const DEEP_COMMENT_LEAD = "## Loki deep verify: ", DEEP_COMMENT_MARK = "<!-- loki-deep-verify -->";
/** What the deep comment may say beyond its checks. base: how the base reads to a person ("main (d00e244)"), null when unknown. label: the display
 *  label the pull request body shows (pr-body.md), null when unknown; it is named only to say a new failure came after it, never to set the state. */
export interface DeepCommentFacts { base?: string | null; label?: string | null; verdict?: string | null } // verdict: the sealed receipt verdict (receipt.json)
/** Text from checks and the repository goes into the comment as one quoted line: no HTML (a comment marker inside it could be found by the
 *  marker lookups), no mentions, no closing keywords, at most 300 characters. */
const deepSafe = (t: string): string => {
  const one = t.replace(/[\r\n]+/g, " ").trim().replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/@(?=[A-Za-z0-9])/g, "@\u200b").replace(/\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s*:?\s+)(?=[\w./-]*#\d|https?:)/gi, "$1 -$2");
  return one.length > 300 ? `${one.slice(0, 297)}...` : one;
};
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const listOf = (xs: readonly string[], max = 5): string => (xs.length <= max ? xs.join(", ") : `${xs.slice(0, max).join(", ")} and ${xs.length - max} more`);
/** A NOT PROVEN line that only repeats a not_run check (its "not run: <name>" line or its harness load note) is that check, printed once. */
export function deepNotProvenOnce(checks: readonly CommentCheck[], notProven: readonly string[]): string[] {
  const notRun = checks.filter((c) => c.result === "not_run");
  const dup = (l: string): boolean => notRun.some((c) => l === `not run: ${c.name}` || l.startsWith(`not run: ${c.name} (`) || (c.load_note !== undefined && l === c.load_note));
  return [...new Set(notProven)].filter((l) => !dup(l));
}
/** The deep verify comment (#765): one plain sentence on what deep verify found for this change, then the items with what to do, then the raw
 *  check lines inside a collapsed Details section. A check whose every failing test already failed on the base (base_red) and a secret-like line
 *  that was already on the base (base_matches) are listed as already failing on the base, never as a failure of the change. A not-run check is
 *  printed once (its item carries the reason; Details leaves it out). The first line stays DEEP_COMMENT_LEAD plus the commit status state, and the marker is the last line (the push script keys on it). */
export function buildDeepCommentBody(checks: CommentCheck[], notProven: string[], statusState: "success" | "failure" | "error", facts: DeepCommentFacts = {}): string {
  const base = facts.base && facts.base.trim() ? deepSafe(facts.base) : "the base";
  const newFail = checks.filter(blamed), unknown = checks.filter(unknownCause), preRed = checks.filter(preExisting);
  const firstLine = unknown.length ? `Loki could not check whether this also fails without your change; ${unknown.every((c) => APP_WORDS[c.name]) ? "start the app" : `run ${listOf(unknown.filter((c) => !APP_WORDS[c.name]).map((c) => `\`${deepSafe(c.cmd ?? c.name)}\``))}`} on your default branch before you merge.` : null;
  const notRun = checks.filter((c) => c.result === "not_run"), onBase = checks.filter((c) => Array.isArray(c.base_matches) && c.base_matches.length > 0);
  const npOnce = deepNotProvenOnce(checks, notProven), unchecked = notRun.length + npOnce.length, already = preRed.length + onBase.length;
  const sentence = statusState === "error" && !unknown.length ? "Deep verify did not record a result for this change."
    : newFail.length ? `Deep verify found ${plural(newFail.length, "check that fails", "checks that fail")} because of this change${facts.label ? `; it ran after the pull request was labelled ${deepSafe(facts.label)}, so that label does not include ${newFail.length === 1 ? "it" : "them"}` : ""}.`
    : unknown.length ? `${plural(unknown.length, "check fails", "checks fail")} here (${deepSafe(listOf(unknown.map((c) => c.name)))}); deep verify found no failure shown to be caused by this change${unchecked ? `, and ${plural(unchecked, "thing", "things")} could not be checked` : ""}.`
    : `Deep verify found no new failure from this change${unchecked ? `, and ${plural(unchecked, "thing", "things")} could not be checked` : ""}.`;
  const baseLines = onBase.reduce((n, c) => n + c.base_matches!.length, 0);
  const pre = [preRed.length ? `${plural(preRed.length, "check was", "checks were")} already failing on ${base} before this change` : "", baseLines ? `${plural(baseLines, "secret-like line was", "secret-like lines were")} already on ${base}` : ""].filter(Boolean);
  const alsoLine = pre.length ? ` ${pre.join(", and ")[0]!.toUpperCase()}${pre.join(", and ").slice(1)}; these are listed below and are not caused by this change.` : "";
  const lines = [`${DEEP_COMMENT_LEAD}${statusState}`, "", ...(firstLine ? [firstLine, ""] : []), sentence + alsoLine];
  if (newFail.length) {
    lines.push("", "### Fails on this change");
    for (const c of newFail) {
      if (c.name === "security scan") lines.push(`- A possible secret was added${c.secret_matches?.length ? ` at ${deepSafe(listOf(c.secret_matches))}` : ` (${deepSafe(c.reason ?? "no location recorded")})`}. Remove it, or confirm it is not a secret, before you merge.`);
      else if (APP_WORDS[c.name]) lines.push(`- ${APP_WORDS[c.name]} with this change, and does on ${base} without it. Start the app on this branch and read its log.`);
      else lines.push(`- ${deepSafe(c.name)} fails on this change. Fix the failing tests listed under Details, or run loki start on this task again.`);
    }
  }
  if (unknown.length) {
    lines.push("", "### Fails here, not compared with the base");
    for (const c of unknown) lines.push(APP_WORDS[c.name] ? `- ${APP_WORDS[c.name]} here; Loki could not check whether it does on ${base}. Start the app on your default branch before you merge.` : `- ${deepSafe(c.name)} fails here; Loki could not check whether it also fails without this change (its run on ${base} did not complete).${c.names_changed === true ? " Its failure output names a file this change edits." : ""} Run \`${deepSafe(c.cmd ?? c.name)}\` on your default branch before you merge.`);
  }
  if (unchecked) {
    lines.push("", "### Not checked");
    for (const c of notRun) lines.push(`- ${deepSafe(c.name)} could not run${c.reason ? ` (${deepSafe(c.reason)})` : ""}. Run it yourself before you merge.`);
    for (const l of npOnce) lines.push(`- ${deepSafe(l).replace(/\.$/, "")}. Check it yourself before you merge.`);
  }
  if (already) {
    lines.push("", `### Already failing on ${base}`, "Not caused by this change; nothing to do for this pull request.");
    for (const c of preRed) lines.push(APP_WORDS[c.name] ? `- ${deepSafe(c.name)}: ${deepSafe(c.reason ?? "it fails without this change too")}. Loki tried both on the machine it runs on, so a missing service or image there can be the cause.` : `- ${deepSafe(c.name)}: already failing before this change (not caused by it); every failing test also failed on ${base}${c.base_red === true ? "" : ", some with other errors here"}.`);
    for (const c of onBase) lines.push(`- security scan: secret-like lines that were already on ${base} and that this change did not add: ${deepSafe(listOf(c.base_matches!))}.`);
  }
  // A not-run check is printed once, as its item under Not checked.
  const raw = checks.filter((c) => c.result !== "not_run").map((c) => `- ${preExisting(c) ? "already failing on base" : unknownCause(c) ? "fail, not compared with the base" : deepSafe(c.result)}: ${deepSafe(c.name)}${c.reason ? ` (${deepSafe(c.reason)})` : ""}`);
  lines.push("", "<details><summary>Details</summary>", "", "Checks:", ...(raw.length ? raw : ["- none"]), "", "Not proven:", ...(npOnce.length ? npOnce.map((n) => `- ${deepSafe(n)}`) : ["- none"]), "", "</details>");
  return `${lines.join("\n")}\n${DEEP_COMMENT_MARK}\n`;
}

/** The loki/deep-verify status description in plain words (GitHub keeps 140 characters). Checks already failing on the base are named as such, never as failures.
 *  #683: a sealed receipt that is not VERIFIED (or ALREADY_SATISFIED) leads the description, so a green deep verify never sits beside a PARTIAL receipt without saying so. */
export function deepStatusDescription(checks: readonly CommentCheck[], statusState: "success" | "failure" | "error", receiptVerdict?: string | null): string {
  const lead = receiptVerdict && receiptVerdict !== "VERIFIED" && receiptVerdict !== "ALREADY_SATISFIED" ? `Receipt ${receiptVerdict}. ` : "";
  const nf = checks.filter(blamed).length, unk = checks.filter(unknownCause).length, pre = checks.filter(preExisting).length;
  const d = nf ? `Loki deep verify: ${plural(nf, "check fails", "checks fail")} on this change` : unk ? `${plural(unk, "check", "checks")} not compared with the base; run ${unk === 1 ? "it" : "them"} on your default branch before you merge (Loki deep verify)`
    : statusState === "error" ? "Loki deep verify: no result recorded"
    : `Loki deep verify: no new failure from this change${pre ? ` (${pre} already failing on the base)` : ""}`;
  return `${lead}${d}`.slice(0, 140);
}

/** Post the deep-verify comment and commit status through engine10-push.sh. headSha is "" when HEAD did not resolve to a full sha. Returns NOT PROVEN lines for each failed post. */
export async function postDeepResults(a: {
  scriptPath: string; extraEnv?: Record<string, string>; pinnedOrigin?: string; prUrl?: string; headSha: string;
  repoDir: string; runDir: string; checks: CommentCheck[]; notProven: string[]; statusState: "success" | "failure" | "error"; facts?: DeepCommentFacts;
}): Promise<string[]> {
  const out: string[] = [];
  if (!a.pinnedOrigin) {
    out.push("push refused: no pinned origin (Rule of Two)");
    return out;
  }
  const env = { ...process.env, ...a.extraEnv, _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: a.pinnedOrigin } as Record<string, string>;
  { const c = (await import("../commands/issues_run.ts").catch(() => null))?.heldClaim(a.runDir); if (c) env._LOKI_CLAIM_FENCE = `${c.branch} ${c.tip}`; } // CLAIM-FENCE (ADR-0007 item 2): the deep comment and status are made only while the claim is still this run's
  const prNumber = a.prUrl ? PR_NUMBER_RE.exec(a.prUrl)?.[1] : undefined;
  if (prNumber) {
    mkdirSync(a.runDir, { recursive: true });
    const bodyFile = join(a.runDir, "deep-comment.md");
    writeFileSync(bodyFile, buildDeepCommentBody(a.checks, a.notProven, a.statusState, a.facts), "utf8");
    // engine10-push.sh takes `comment [--update] <pr-number> <body-file>`; pushArgv "comment" does not match that contract. #765: --update edits the
    // one comment carrying DEEP_COMMENT_MARK in place (created when absent), so a second deep verify on the same pull request never posts again.
    const commentResult = await run(["bash", a.scriptPath, "comment", "--update", prNumber, bodyFile], { cwd: a.repoDir, env, timeoutMs: 30_000 });
    if (commentResult.exitCode !== 0) out.push(`deep comment not posted (engine10-push.sh exit ${commentResult.exitCode})`);
  } else {
    out.push("deep comment not posted (no PR number)");
  }
  if (a.headSha) {
    const statusResult = await run(["bash", a.scriptPath, ...pushArgv({ cmd: "status", sha: a.headSha, state: a.statusState, description: deepStatusDescription(a.checks, a.statusState, a.facts?.verdict) })], { cwd: a.repoDir, env, timeoutMs: 30_000 });
    if (statusResult.exitCode !== 0) out.push(`loki/deep-verify status not set (engine10-push.sh exit ${statusResult.exitCode})`);
  } else {
    out.push("loki/deep-verify status not set (HEAD sha not resolvable)");
  }
  return out;
}
