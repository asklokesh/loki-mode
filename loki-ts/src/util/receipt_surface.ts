// The receipt comment: the signed record of a run on its pull request. The result itself is in the pull request body (engine10/pr_body.ts) and is not said again here.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { pageRe } from "./code_host.ts";
import { cardOf, cardSvg, cardText, type CardCheck, type CardFacts } from "./receipt_card.ts";
import { cardPdf } from "./receipt_card_pdf.ts";
import { maskOutbound } from "./redact.ts";
import { outcomeOf, runIdGuard } from "../features/receipt_dsse.ts";
import { readEvents } from "../engine10/events.ts";
import { resultOfRun } from "./run_outputs.ts";
import { receiptUsd } from "../providers/provider_cost.ts";
import { taskTitle } from "./term_width.ts";
import type { Passport } from "./receipt_bundle.ts"; import { noLocalPaths, quoteSafe } from "../engine10/hold_labels.ts"; import { signedLine } from "../engine10/pr_body.ts";
import { checkScreens, evidenceKind, sha256File, type EvidenceScreen } from "../features/visual_evidence.ts";

export interface ReceiptCommentInput {
  /** The label a person sees where it differs from the signed outcome ("TESTED"); absent when they are the same. */
  display?: string | null;
  verdict: string;
  draft: boolean;
  draftReason: string | null;
  notProven: readonly string[];
  receiptSha256: string | null;
  runId: string;
  /** Wall-on-the-old-tree line from seal, when mutation proof ran. Absent on older callers. */
  mutationProof?: string | null;
  /** Whether the run's receipt carries a signature (the seal's own word). */
  signed?: boolean | null;
  /** A copy of the signed record (DSSE envelope + public JWK); `missing` says why this comment carries none, which never means the record is not signed. */
  passport?: Passport | null;
  /** ADR-0007 section 2: the run's cost in USD, printed only when publicRepo is false (a private repository); null or absent prints nothing. */
  costUsd?: number | null;
  /** true public, false private, null unknown. Cost is shown only for a repository known to be private. */
  publicRepo?: boolean | null;
  /** Where the proof page, the signed statement and the pictures are, from proofFilesNote; absent when the run made none. */
  proofFiles?: string[] | null;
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
  const cost = i.usd == null ? "cost not recorded" : `$${i.usd.toFixed(2)}`;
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

/** The receipt comment. Its "- Outcome:" line is the signed one, read by a later start (commands/issues_run.ts); what a person does next is in the body. */
export function renderReceiptComment(i: ReceiptCommentInput): string {
  const mark = runMarkLine(i.runId), cost = i.publicRepo === false && typeof i.costUsd === "number" && Number.isFinite(i.costUsd) ? `- Cost: $${i.costUsd.toFixed(2)}` : null;
  return [
    "<!-- loki-receipt -->", // first line: engine10-push.sh issue-comment exempts only a body that starts with it
    ...(mark ? [mark] : []),
    "## The record of this Loki run",
    `The result is at the top of this pull request. ${signedLine(i.runId, i.receiptSha256, i.signed ?? (i.passport && !("missing" in i.passport) ? true : null))}`,
    "",
    `- Outcome: ${i.verdict}${i.display ? `, shown as ${i.display}` : ""}${i.draft ? ` (draft${i.draftReason && !i.draftReason.startsWith("verdict ") ? `: ${i.draftReason}` : ""})` : ""}`,
    ...(cost ? [cost] : []),
    ...(i.notProven.length ? ["", `<details><summary>Recorded as not shown by this run (${i.notProven.length})</summary>`, "", ...i.notProven.slice(0, 20).map((p) => `- ${quoteSafe(p)}`), ...(i.notProven.length > 20 ? [`- and ${i.notProven.length - 20} more in the record`] : []), "", "</details>", ""] : []),
    ...(i.proofFiles?.length ? ["", "### The proof as files", ...i.proofFiles, ""] : []),
    ...passportLines(i.passport),
    ...(i.publicRepo === true && i.passport && !("missing" in i.passport) ? ["- Note: the signed envelope above is the whole receipt, so it includes this run's cost figures (the summary above leaves them out). To keep them off this public repository, set `receipts.pr_comment: false` in loki.yaml on the default branch."] : []), // ADR-0007 section 2: the summary omits cost on a public repository; the signed payload is never changed
    "",
  ].join("\n");
}

const DSSE_MARK = "<!-- loki-passport:dsse -->", JWK_MARK = "<!-- loki-passport:jwk -->";
function passportBlock(mark: string, file: string, body: string): string[] {
  return [mark, `<details><summary>${file}</summary>`, "", "```json", body, "```", "", "</details>"];
}
/** The one not-proven line (and receipt.unsigned reason) of a receipt comment that carries no copy of the signed record; null when it carries one. */
export function unsignedReceiptNote(p: Passport): string | null {
  return "missing" in p ? `the receipt comment carries no copy of the signed record: ${p.missing}` : null;
}
function passportLines(p: Passport | null | undefined): string[] {
  if (!p) return [];
  if ("missing" in p) return [`This comment carries no copy of the record: ${p.missing.startsWith("receipt holds local paths") ? "it names folders of the machine the run worked on, and those stay there" : p.missing}.`];
  const record = p.verdict !== undefined && p.verdict !== "VERIFIED" && p.verdict !== "ALREADY_SATISFIED";
  return [
    "### A copy to check on another machine",
    ...(record ? ["It shows what the run reported, not that the change works."] : []),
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
  return pageRe("pull", true).exec(url)?.[2] ?? null;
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

/** postReceiptComment through the action ledger (intent before, result after) when the run is named. */
export async function postReceiptCommentLedgered(a: Parameters<typeof postReceiptComment>[0]): Promise<string | null> {
  const { actCtxOf, commentUpdateAct } = await import("../engine10/acts.ts");
  const num = prNumberFromUrl(a.url), ctx = num ? actCtxOf(dirname(dirname(dirname(a.runDir))), a.env) : null;
  if (!num || !ctx || ctx.runDir !== a.runDir) return postReceiptComment(a);
  let miss: string | null = null;
  const r = await commentUpdateAct(ctx, { step: "receipt", target: a.url, body: a.comment,
    send: () => { miss = postReceiptComment(a); if (miss) throw new Error(miss); } });
  return r.outcome === "done" ? null : miss ?? `receipt comment not posted (${r.why})`;
}

/** The first line of the comment releases before 12 posted for their last check; pr_lessons.ts reads such a comment as Loki's own, never as a request. */
export const DEEP_COMMENT_LEAD = "## Loki deep verify: ";

/** #849: the proof of a run as files a reviewer opens, never committed to the branch. A folder beside the receipt (PROOF_DIR): the readable page, the signed statement
 *  (the passport's two files), the receipt card of a checked receipt (card.svg, card.pdf), the pictures and videos the run sealed (the receipt's own hash-checked list), and the app proof's recordings, which no signature covers and the
 *  page says so. A browser trace is never copied: it holds request headers and page contents in the clear, and masking does not reach inside it;
 *  a file that is a link, is outside the run, is over PROOF_FILE_MAX or would pass PROOF_TOTAL_MAX is left out and said so on the page. The page is masked like every
 *  other text of a run. Pixels are not masked: a picture is what the run sealed. How the folder reaches a reviewer: in CI the workflow's own upload step (proofFilesNote),
 *  anywhere else the files stay with the run, because a pull request takes no file from the token Loki holds. */
export const PROOF_DIR = "proof", PROOF_PAGE = "loki-proof.md", PROOF_FILE_MAX = 10 * 1024 * 1024, PROOF_TOTAL_MAX = 60 * 1024 * 1024;
export interface ProofFolder { dir: string; files: string[]; pictures: number; left: string[]; card?: string }
const linkOrMissing = (p: string): boolean => { try { return lstatSync(p).isSymbolicLink(); } catch { return true; } };
/** A regular file at runDir/rel with no link in any part of the path. */
const plainFile = (runDir: string, rel: string): boolean => {
  if (isAbsolute(rel) || normalize(rel).startsWith("..")) return false;
  let cur = runDir;
  for (const seg of normalize(rel).split("/")) { cur = join(cur, seg); if (linkOrMissing(cur)) return false; }
  try { return lstatSync(cur).isFile(); } catch { return false; }
};
const flat = (rel: string): string => rel.replace(/[^A-Za-z0-9._-]+/g, "_");

interface ProofFile { rel: string; sha256: string; sealed: boolean }
/** Text of the repository, a check or a model on the page: quoteSafe, and no picture loaded from an address it names. */
const pageText = (t: string): string => quoteSafe(t).replace(/!\[/g, "!\u200b[");
/** Pure: the readable page. `shown` are the folder-relative files of pictures and recordings, with their sha256 and whether the signed record holds that hash. */
export function renderProofPage(i: { runId: string; receipt: Record<string, unknown> | null; passport: Passport | null | undefined; shown: readonly ProofFile[]; left: readonly string[]; repoDir?: string }): string {
  const r = i.receipt ?? {}, card = proofCardOf(i.receipt), verdict = typeof r["verdict"] === "string" ? (r["verdict"] as string) : "no sealed receipt";
  const sha = typeof r["receipt_sha256"] === "string" ? (r["receipt_sha256"] as string) : null;
  const rows = card.before.flatMap((b) => [`- ${b.step ? "step" : "test"} ${pageText(b.file)}: ${b.after === "pass" ? "failed before the change and passes after it" : `after the change: ${b.after}`}`, ...b.lines.slice(0, 3).map((l) => `  - before the change: ${pageText(l)}`)]);
  const hashOf = (f: ProofFile): string => (f.sealed ? `(sha256:${f.sha256}, in the run's record)` : `(sha256:${f.sha256}, a recording of the app proof; the run's record does not hold this hash)`);
  const pics = i.shown.map((f) => (evidenceKind(f.rel) === "screenshot" ? `![${f.rel}](${f.rel})\n\n${f.rel} ${hashOf(f)}` : `[${f.rel}](${f.rel}) ${hashOf(f)}`));
  const p = i.passport && !("missing" in i.passport) ? i.passport : null;
  const text = [
    `# Loki proof for run ${i.runId}`, "",
    `Result: ${pageText(verdict)}${p ? "" : ", as the run wrote it down; no signed copy is in this folder"}. ${sha ? `The record's digest is sha256:${sha}.` : "No record was sealed."}`, "",
    "## Shown", "",
    card.state === "shown" ? `The change was shown to work by a check that fails without it and passes with it.` : `Not shown: ${pageText(card.why || "the proof did not run")}.`,
    ...rows, "",
    "## Not proven", "",
    ...(card.notProven.length ? [...card.notProven.map((x) => `- ${pageText(x)}`), ...(card.notProvenMore ? [`- and ${card.notProvenMore} more in the record`] : [])] : ["Nothing is recorded as not proven."]), "",
    "## Pictures and recordings", "",
    ...(pics.length ? pics.flatMap((x) => [x, ""]) : ["This folder holds none."]),
    ...(i.left.length ? ["", "Left out of this folder:", ...i.left.map((x) => `- ${pageText(x)}`), ""] : []),
    "## The signed statement", "",
    ...(p ? [`The signed record is receipt.dsse.json and the public key is pubkey.jwk, in this folder. Check them with \`loki verify --pubkey pubkey.jwk receipt.dsse.json\`.`, `Key id: ${p.kid}. Commit: ${p.head}.`] : [`This folder holds no copy of the signed record${i.passport && "missing" in i.passport ? `: ${i.passport.missing}` : ""}. The run's own receipt is the record: \`loki verify ${i.runId}\`.`]), "",
  ].join("\n");
  return noLocalPaths(text, i.repoDir);
}

/** The card's check when the caller gave none. A held passport exists only after buildPassport verified the signature; the run id is bound here. Else null: not checked. */
function heldCheck(runDir: string, receipt: Record<string, unknown>, passport: Passport | null | undefined): CardCheck | null {
  if (!passport || "missing" in passport || !plainFile(runDir, "receipt.json")) return null;
  const bound = runIdGuard(join(runDir, "receipt.json"), basename(runDir)); // the folder's name, never the id the receipt gives itself
  const sha = typeof receipt["receipt_sha256"] === "string" ? (receipt["receipt_sha256"] as string) : null;
  return { integrity: bound ? "TAMPERED" : "VERIFIED", outcome: outcomeOf(receipt), receipt_sha256: sha, kid: passport.kid };
}

/** What a run's receipt and event log say for its card. A part that neither holds is null, and the card leaves its row out. A caller hands over a receipt only when its check found it whole. */
export function cardFacts(runDir: string, runId: string, receipt: Record<string, unknown> | null, final?: string | null): CardFacts {
  const r = receipt ?? {};
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
  const rows = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : []);
  // A check that was red before the change, or that the repository itself skips, says nothing of this change: the first is counted by itself, the second not at all.
  const all = rows(r["checks"]), before = all.filter((c) => c["result"] === "fail" && c["pre_red"] === true), checks = all.filter((c) => !before.includes(c) && !(c["result"] === "not_run" && c["repo_skipped"] === true)), lines = rows(r["issue_acceptance"]);
  const wall = (r["time"] as { wall_s?: unknown } | undefined)?.wall_s, usd = receiptUsd(r["cost"]);
  let ask: string | null = null, ended: string | null = null, now: string | null = final ?? null;
  try {
    const events = receipt ? readEvents(join(runDir, "events.jsonl")) : [];
    const intake = events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data as Record<string, unknown> | undefined;
    const title = str(intake?.["title"]), task = str(intake?.["task"]);
    ask = title ?? (task ? taskTitle(task) : null);
    ended = events.findLast((e) => e.type === "run.completed")?.ts ?? null;
    if (ended && !now) now = resultOfRun(runDir, runId)?.label ?? null;
  } catch { /* a log that cannot be read leaves both rows out */ }
  return {
    run_id: runId, repo: str(r["repo"]), ask, files_changed: null, ended_at: ended, shown_as: now,
    promises: lines.length ? { met: lines.filter((l) => l["status"] === "met").length, total: lines.length } : null,
    checks: checks.length ? { passed: checks.filter((c) => c["result"] === "pass").length, total: checks.length, before: before.length } : null,
    seconds: typeof wall === "number" && Number.isFinite(wall) ? wall : null,
    cost_usd: usd, cost_known: usd !== null, signed_as: str(r["verdict"]), loki_version: str(r["loki_version"]),
  };
}

/** card.svg and card.pdf in the folder. A card that cannot be made costs only the card, and is said in `left`. */
function writeCard(out: ProofFolder, runDir: string, runId: string, receipt: Record<string, unknown> | null, check: CardCheck | null, repoDir?: string, final?: string | null): void {
  if (!receipt || !check) return void out.left.push("no card: the receipt was not checked here");
  const names = ["card.svg", "card.pdf"] as const;
  try {
    const whole = check.integrity === "VERIFIED" || check.integrity === "UNSIGNED";
    const card = cardOf(cardFacts(runDir, runId, whole ? receipt : null, whole ? final : null), check, { cost: false }); // the folder does not know whether the repository is private
    writeFileSync(join(out.dir, names[0]), cardSvg(card, "wide"));
    writeFileSync(join(out.dir, names[1]), cardPdf(card, check.receipt_sha256));
    out.card = noLocalPaths(maskOutbound(cardText(card)), repoDir);
    out.files.unshift(...names);
  } catch {
    for (const name of names) rmSync(join(out.dir, name), { force: true });
    out.left.push("no card: it could not be drawn");
  }
}

/** Writes the folder for a sealed run. Never throws: a failure is one line in `left` and no folder. */
export function buildProofFolder(runDir: string, receipt: Record<string, unknown> | null, passport: Passport | null | undefined, repoDir?: string, check?: CardCheck | null, final?: string | null): ProofFolder {
  const dir = join(runDir, PROOF_DIR), out: ProofFolder = { dir, files: [], pictures: 0, left: [] };
  try {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(join(dir, "evidence"), { recursive: true });
    const shown: ProofFile[] = [];
    let total = 0;
    const take = (rel: string, sha: string | null): void => {
      const src = join(runDir, rel);
      if (evidenceKind(rel) === "trace") return void out.left.push(`${rel} is a browser trace, which can hold request headers and page contents, so it stays with the run`);
      if (!plainFile(runDir, rel)) return void out.left.push(`${rel} is not a plain file inside the run`);
      let size = 0;
      try { size = lstatSync(src).size; } catch { return void out.left.push(`${rel} could not be read`); }
      if (size > PROOF_FILE_MAX) return void out.left.push(`${rel} is over ${PROOF_FILE_MAX / 1024 / 1024} MB`);
      if (total + size > PROOF_TOTAL_MAX) return void out.left.push(`${rel} would pass the ${PROOF_TOTAL_MAX / 1024 / 1024} MB the folder holds`);
      const name = flat(rel), to = `evidence/${shown.some((f) => f.rel === `evidence/${name}`) ? `${shown.length + 1}-${name}` : name}`; // two paths can flatten to one name
      copyFileSync(src, join(dir, to));
      total += size;
      shown.push({ rel: to, sha256: sha ?? sha256File(src), sealed: sha !== null });
    };
    const screens = receipt?.["evidence_screens"];
    if (screens !== undefined) {
      const bad = checkScreens(runDir, screens);
      if (bad) out.left.push(`the sealed pictures were not copied: ${bad}`);
      else for (const s of screens as EvidenceScreen[]) take(s.path, s.sha256);
    }
    try {
      const ap = JSON.parse(readFileSync(join(runDir, "app-proof.json"), "utf8")) as { lines?: { local?: { recording?: unknown }; live?: { recording?: unknown } | null }[] };
      const recs = new Set((Array.isArray(ap.lines) ? ap.lines : []).flatMap((l) => [l.local?.recording, l.live?.recording]).filter((x): x is string => typeof x === "string" && /^app-proof\/line-\d+\.(?:local|live)\.webm$/.test(x))); // the names features/app_proof.ts gives its recordings, nothing else
      for (const rel of recs) take(rel, null);
    } catch { /* no app proof for this run */ }
    out.pictures = shown.length;
    if (passport && !("missing" in passport)) {
      writeFileSync(join(dir, "receipt.dsse.json"), passport.envelope);
      writeFileSync(join(dir, "pubkey.jwk"), passport.jwk);
      out.files.push("receipt.dsse.json", "pubkey.jwk");
    }
    const runId = typeof receipt?.["run_id"] === "string" ? (receipt["run_id"] as string) : join(runDir).split("/").pop() ?? "";
    writeCard(out, runDir, runId, receipt, check ?? (receipt ? heldCheck(runDir, receipt, passport) : null), repoDir, final);
    writeFileSync(join(dir, PROOF_PAGE), `${renderProofPage({ runId, receipt, passport, shown, left: out.left, ...(repoDir ? { repoDir } : {}) })}\n`);
    out.files.unshift(PROOF_PAGE);
    out.files.push(...shown.map((f) => f.rel));
    return out;
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    return { dir, files: [], pictures: 0, left: [`the proof folder could not be written: ${e instanceof Error ? e.message.slice(0, 120) : "unknown error"}`] };
  }
}

/** The workflow artifact a reader can open, when LOKI_PROOF_ARTIFACT and the workflow's own variables name one. */
function proofLink(env: NodeJS.ProcessEnv): { art: string; url: string } | null {
  const art = (env["LOKI_PROOF_ARTIFACT"] ?? "").trim(), repo = env["GITHUB_REPOSITORY"] ?? "", id = env["GITHUB_RUN_ID"] ?? "", server = env["GITHUB_SERVER_URL"] ?? "";
  return /^[A-Za-z0-9._-]{1,80}$/.test(art) && /^[\w.-]+\/[\w.-]+$/.test(repo) && /^\d+$/.test(id) && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(server) ? { art, url: `${server}/${repo}/actions/runs/${id}` } : null;
}

/** The comment's lines about the folder. In a workflow of the person's own that runs `loki start` and uploads the folder, LOKI_PROOF_ARTIFACT names that artifact
 *  (docs/PROOF-PASSPORT.md) and the comment links the run's files; anywhere else it says plainly that nothing is attached and where the files are read. loki-issue-to-pr.yml
 *  runs with --no-pr, so it posts no such comment: its pull request body has the link. */
export function proofFilesNote(f: ProofFolder, runId: string, env: NodeJS.ProcessEnv = process.env): string[] | null {
  if (f.files.length === 0) return f.left.length ? [`No proof files were made: ${f.left[0]}.`] : null;
  const what = `the proof page, ${f.files.includes("card.svg") ? "the receipt card (card.svg and card.pdf), " : ""}${f.files.includes("receipt.dsse.json") ? "the signed statement" : "no signed statement"} and ${f.pictures} picture${f.pictures === 1 ? "" : "s or recordings"}`;
  const link = proofLink(env);
  const lines = link
    ? [`Files: ${what} are in the artifact "${link.art}" of [this workflow run](${link.url}).`]
    : [`Files: ${what} were written by this run, but this pull request takes no file from the token the run used, so none is attached. \`loki receipt files ${runId}\` lists them on the machine that ran it.`];
  const card = (f.card ?? "").split("\n").slice(1).filter((l) => l.trim()).map(pageText); // the first line is the card's own marker
  return [...lines, ...card, ...f.left.slice(0, 5).map((l) => `Left out: ${pageText(l)}.`)];
}

export const PROOF_ITEM = "Loki proof";
export const PROOF_MARK = "<!-- loki-proof";
/** The switch named "Publish the proof on the pull request": LOKI_PROOF_ON_PR=1, off unless set. */
export const proofOnPrOn = (env: NodeJS.ProcessEnv = process.env): boolean => (env["LOKI_PROOF_ON_PR"] ?? "").trim() === "1";
const COMMENT_MAX = 65_000; // what the host takes in one comment
const ENTRY_RE = /^<!-- loki-proof-entry head=([0-9a-f]{40}) result=([A-Za-z][A-Za-z ]{0,30}) -->$/;
interface ProofEntry { head: string; result: string; pictures: string | null }

/** The entries of an earlier proof comment. That body is outside text: only full-line matches are read, and every carried line is rebuilt from the captured parts. */
function entriesOf(body: string): ProofEntry[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n"), out: ProofEntry[] = [];
  let open: ProofEntry | null = null;
  for (const line of lines) {
    const mark = ENTRY_RE.exec(line);
    if (mark) {
      open = { head: mark[1]!, result: mark[2]!, pictures: null };
      const { head } = open;
      if (!out.some((e) => e.head === head)) out.push(open);
      continue;
    }
    if (!open) continue;
    const linked = /^Pictures: (\d+), in the artifact "([A-Za-z0-9._-]{1,80})" of \[this workflow run\]\((https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+)\)\.$/.exec(line);
    const loose = /^Pictures and recordings: (\d+) were made/.exec(line);
    if (linked) open.pictures = `Pictures: ${linked[1]}, in the artifact "${linked[2]}" of [this workflow run](${linked[3]}).`;
    else if (line === "Pictures and recordings: none were made.") open.pictures = null; // the last match counts: Loki's own line stands below the outside text, which can hold one that reads like it
    else if (loose) open.pictures = `Pictures and recordings: ${loose[1]} were made and are not attached.`;
  }
  // a comment written before entries had marks holds one head, named on its first line
  const old = out.length ? null : /^<!-- loki-proof(?: run=[A-Za-z0-9._-]{1,128})? head=([0-9a-f]{40}) -->$/.exec(lines[0] ?? "");
  return old ? [{ head: old[1]!, result: "not stated", pictures: null }] : out;
}

const entryMark = (head: string, result: string): string => `<!-- loki-proof-entry head=${head} result=${result} -->`;
const folded = (e: ProofEntry): string => [entryMark(e.head, e.result), `<details><summary>Commit ${e.head.slice(0, 12)}: ${e.result}</summary>`, "", `Commit: ${e.head}`, `Result: ${e.result}`, ...(e.pictures ? [e.pictures] : []), "", "</details>", ""].join("\n");

/** The open entry, then the earlier ones folded, newest first, as many as the host takes; the rest are counted. */
function withEarlier(open: string, earlier: readonly ProofEntry[]): string {
  if (earlier.length === 0) return open;
  const title = `${open}\nEarlier commits on this pull request:\n\n`;
  const note = (n: number): string => `${n} earlier commit${n === 1 ? " is" : "s are"} not listed here: the comment is full.\n`;
  const blocks = earlier.map(folded);
  let body = title, kept = 0;
  for (const block of blocks) {
    const rest = blocks.length - kept - 1;
    if (body.length + block.length + 1 + (rest ? note(rest).length : 0) > COMMENT_MAX) break;
    body += `${block}\n`;
    kept++;
  }
  return kept === blocks.length ? body : `${body}${note(blocks.length - kept)}`;
}

/** Outside text in the proof comment: masked, no folder of this machine, no picture, no hidden mark another reader of comments would take as its own, no link into a folder the reader does not have. */
const proofText = (t: string, repoDir: string): string =>
  noLocalPaths(maskOutbound(t), repoDir).replace(/<!--/g, "<!\u200b--").replace(/!?\[([^\]\n]*)\]\((?!https:)[^)\n]*\)/g, "$1").replace(/!\[/g, "!\u200b[").replace(/<img/gi, "<\u200bimg");

function proofBody(o: { repoDir: string; headSha: string; folder: ProofFolder; runId: string }, env: NodeJS.ProcessEnv, withRecord: boolean, earlier: readonly ProofEntry[]): string {
  const { folder, repoDir } = o, run = /^[A-Za-z0-9._-]{1,128}$/.test(o.runId) ? o.runId : "";
  const read = (name: string): string | null => (folder.files.includes(name) && plainFile(folder.dir, name) ? readFileSync(join(folder.dir, name), "utf8") : null);
  const page = folder.files.find((f) => f.endsWith(".md"));
  const said = folder.card ? folder.card.split("\n").slice(1).filter((l) => l.trim()).map(pageText) : [page ? (read(page) ?? "") : ""];
  const link = proofLink(env);
  let recs = 0;
  try {
    recs = readdirSync(join(folder.dir, "evidence")).filter((n) => /^(?:\d+-)?app-proof_line-\d+\.(?:local|live)\.webm$/.test(n)).length;
  } catch { /* no evidence folder: no recording */ }
  const pics = folder.pictures - recs;
  const at = link ? `in the artifact "${link.art}" of [this workflow run](${link.url}).` : "";
  const files = folder.pictures === 0 ? ["Pictures and recordings: none were made."]
    : link ? [...(pics > 0 ? [`Pictures: ${pics}, ${at}`] : []), ...(recs > 0 ? [`Recording: ${at}`] : [])]
      : [`Pictures and recordings: ${folder.pictures} were made and are not attached: a comment takes no file from the token the run used. \`loki receipt files ${run}\` lists them on the machine that ran it.`];
  const result = /^\*\*Loki receipt: ([A-Z][A-Z ]{0,30})\*\*$/.exec(folder.card?.split("\n")[1] ?? "")?.[1] ?? "not stated";
  const text = proofText([...said, "", ...files, ...folder.left.slice(0, 5).map((l) => `Left out: ${pageText(l)}.`)].join("\n"), repoDir);
  // the entry mark is added after proofText, which breaks a mark in outside text
  const head = [`${PROOF_MARK}${run ? ` run=${run}` : ""} head=${o.headSha} -->`, `## ${PROOF_ITEM}`, "", entryMark(o.headSha, result), `Commit: ${o.headSha}`, ""];
  const envelope = read("receipt.dsse.json"), jwk = read("pubkey.jwk");
  const record = !withRecord || envelope === null || jwk === null ? [] : ["", "Save the two blocks below as receipt.dsse.json and pubkey.jwk, then run `loki verify --pubkey pubkey.jwk receipt.dsse.json`.", "",
    ...passportBlock("", "receipt.dsse.json", envelope).slice(1), ...passportBlock("", "pubkey.jwk", jwk).slice(1)]; // no passport mark: only a receipt comment is read back as a receipt
  const whole = [...head, text, ...record, ""].join("\n");
  return withEarlier(record.length && whole.length > COMMENT_MAX ? [...head, text, "", "The signed record is too long for a comment. It is in the receipt comment and in the run's folder.", ""].join("\n") : whole, earlier);
}

/** One comment on the pull request, titled PROOF_ITEM, with one entry per head commit: the person's own gh writes over the comment that carries PROOF_MARK
 *  and is by gh's own login. Nothing is written when the pull request's head is no longer headSha. A failure is a warning, never a throw. */
export async function publishProof(o: { repoDir: string; prUrl: string; headSha: string; folder: ProofFolder; runId: string; env?: NodeJS.ProcessEnv; gh?: (args: readonly string[]) => { status: number | null; stdout: string } }): Promise<{ published: boolean; warning: string | null }> {
  const no = (warning: string): { published: boolean; warning: string } => ({ published: false, warning });
  try {
    const env = o.env ?? process.env;
    let stderr = "";
    const gh = o.gh ?? ((args: readonly string[]) => {
      const r = spawnSync("gh", args as string[], { cwd: o.repoDir, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
      stderr = r.stderr ?? "";
      return { status: r.status, stdout: r.stdout ?? "" };
    });
    const m = pageRe("pull", true, env).exec(o.prUrl);
    if (!m) return no("Loki proof not published: this pull request is not on a host gh can write to.");
    const { stopMarkerPath } = await import("../commands/control.ts");
    if (existsSync(stopMarkerPath(env))) return no("Loki proof not published: Stop everything is in force on this machine.");
    const [, repo, num] = m, host = new URL(o.prUrl).host;
    const get = (path: string, ...rest: string[]): string | null => {
      const r = gh(["api", "--method", "GET", "--hostname", host, path, ...rest]);
      return r.status === 0 ? r.stdout.trim() : null;
    };
    const unread = "Loki proof not published: the pull request could not be read with gh.";
    const me = get("user", "--jq", ".login");
    if (!me) return no("Loki proof not published: gh is not signed in as a person here (a workflow's own token is not one).");
    const listed = get(`repos/${repo}/issues/${num}/comments?per_page=100`, "--paginate", "--jq", `.[] | select((.body // "") | startswith("${PROOF_MARK}")) | "\\(.id) \\(.user.login)"`);
    if (listed === null) return no(unread);
    const own = listed.split("\n").map((l) => l.split(" ")).filter(([id, login]) => /^\d+$/.test(id ?? "") && login === me).map(([id]) => id!);
    const prior = own[0] ? get(`repos/${repo}/issues/comments/${own[0]}`, "--jq", ".body") : "";
    if (prior === null) return no(unread); // never write over what could not be read
    const earlier = entriesOf(prior).filter((e) => e.head !== o.headSha);
    // the signed record holds the run's cost, so a repository that keeps the receipt comment off keeps the record off this one too
    const body = proofBody(o, env, (await import("./receipt_record.ts")).receiptCommentOn(o.repoDir, o.headSha), earlier);
    // asked last, after the earlier comment was read: when a newer head was pushed and proved in between, this one writes nothing over it
    const now = get(`repos/${repo}/pulls/${num}`, "--jq", ".head.sha");
    if (!now) return no(unread);
    if (now !== o.headSha) return no(`Loki proof not published: the pull request's head is now ${now.slice(0, 12)}, and this proof is of ${o.headSha.slice(0, 12)}.`);
    const file = join(o.runId ? dirname(o.folder.dir) : o.folder.dir, "proof-comment.json");
    writeFileSync(file, JSON.stringify({ body }), "utf8");
    let miss: string | null = null;
    const write = (method: string, path: string, ...rest: string[]): void => {
      const r = gh(["api", "--method", method, "--hostname", host, path, ...rest]);
      if (r.status === 0) return;
      const why = stderr.split("\n").map((l) => l.trim()).find(Boolean);
      miss = `Loki proof not published (exit ${r.status ?? "unknown"}${why ? `: ${maskOutbound(why.slice(0, 160))}` : ""}).`;
      throw new Error(miss);
    };
    const send = (): void => {
      const [first, ...others] = own;
      if (!first) return write("POST", `repos/${repo}/issues/${num}/comments`, "--input", file);
      write("PATCH", `repos/${repo}/issues/comments/${first}`, "--input", file);
      for (const id of others) write("DELETE", `repos/${repo}/issues/comments/${id}`);
    };
    const { actCtxOf, commentUpdateAct } = await import("../engine10/acts.ts");
    const ctx = actCtxOf(o.repoDir, env);
    if (!ctx) send();
    else {
      const r = await commentUpdateAct(ctx, { step: "proof", target: o.prUrl, body, send });
      if (r.outcome !== "done") return no(miss ?? `Loki proof not published (${r.why}).`);
    }
    return { published: true, warning: null };
  } catch (e) {
    const why = e instanceof Error ? e.message : "unknown error";
    return no(why.startsWith("Loki proof not published") ? why : `Loki proof not published (${maskOutbound(why.slice(0, 160))}).`);
  }
}
