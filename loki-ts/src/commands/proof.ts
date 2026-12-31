// `loki receipt` (alias `loki proof`): the signed receipt of a run.
//
// A 'loki start' run seals .loki/runs/<run id>/receipt.json. Every subcommand
// here takes that run id and reads that receipt; there is no other kind of
// receipt. An id with no receipt (a proof id from a release before Loki 10, a
// typo) gets one line saying receipts are named by run id and how to list them.
//
// The bin/loki shim routes `loki receipt` and `loki proof` here when bun is
// installed; the bash cmd_proof (autonomy/loki) hands these subcommands to this
// file and keeps only releases, passport and chain.

import { readRecord } from "../util/atomic.ts";
import { receiptUsd } from "../providers/provider_cost.ts";
import { cpSync, existsSync, mkdirSync, readdirSync, statSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { lokiDir } from "../util/paths.ts";
import { allRunDirs } from "../util/repo_record.ts";
import { runOwnerAlive } from "../util/run_pid.ts";
import { run } from "../util/shell.ts";
import { summarize } from "./run_status.ts";
import { BOLD, GREEN, NC, RED, YELLOW } from "../util/colors.ts";
import { main as verifyRunMain, verifyEnvelopeWith, verifyReceipt } from "../engine10/verify_cmd.ts";
import { fold, onlyUnmetered, readEvents, runCostUsd } from "../engine10/events.ts";
import { currentLabel, type EventEnvelope } from "../engine10/types.ts";
import { isEnvelope, outcomeOf, runIdGuard } from "../features/receipt_dsse.ts";
import { readVerdict } from "../util/label_gate.ts";
import { buildAuditBundle, buildPassport, buildReceiptBundle, commitsInRange, receiptsInRange } from "../util/receipt_bundle.ts";
import { runSecureScan } from "../util/secure_scan.ts";
import { buildProofFolder, cardFacts, passportsIn } from "../util/receipt_surface.ts";
import { takePubkey } from "../engine10/keys_cmd.ts";
import { labelWords } from "../engine10/output.ts";
import { kidOf, parseOnce } from "../util/receipt_signer.ts";
import { slugOnHost } from "../util/code_host.ts";
import { readOriginUrl } from "../util/engine_origin.ts";
import { RUN_TRAILER_FORMAT, runTrailerIds, safeGitSpawn } from "../util/safe_git.ts";
import { stripInvisible } from "../util/redact.ts";
import { CARD_SHOW_DEFAULT, cardOf, cardPlain, cardSvg, cardText, type CardCheck, type CardShow, type ReceiptCard } from "../util/receipt_card.ts";
import { cardPdf } from "../util/receipt_card_pdf.ts";

const HELP = `${BOLD}loki receipt${NC} (also loki proof) - the signed proof of a run

Usage: loki receipt <subcommand> [args]

A 'loki start' run writes its signed receipt to .loki/runs/<run-id>/receipt.json.
Every subcommand below takes that run id; 'loki receipt list' shows them.

Subcommands:
  key                  Print the public key that signs receipts (JWK + kid), the
                       same output as 'loki keys export'; check a receipt with it:
                       loki verify --pubkey <file> <run-id>
  list [--json]        List the runs in .loki/runs/ and their receipts (run id, sealed time, verdict, cost)
  show [<run-id>] [--json]
                       Check the receipt as 'loki verify <run-id>' does; --json prints it;
                       with no run id, the newest sealed receipt in this folder
  verify <run-id> [options]
                       'loki verify <run-id>': the signature, the event log and the
                       run's own verdict. Options are loki verify's (--pubkey <file>,
                       --explain, --json, --max-age, --allow-unsigned). Exit 0 verified,
                       1 tampered, 2 could not check, 3 unsigned, 4 the run did not
                       verify, 64 usage, 66 no receipt for that id
  verify --pr <url> --pubkey <file> [--json]
                       Check the signed receipt comment on a pull request against a key
                       you were given: who signed it, and that it is for the current head.
                       Loki runs nothing again (that is 'loki verify-pr'). Exit: 0 signed
                       by that key, current head; 4 the same, label not verified; 1 does
                       not check; 2 cannot be decided; 64 usage
  open <run-id>        Open the receipt file
  share <run-id>       Publish the receipt bundle (receipt, event log, public key,
                       VERIFY.md) as a GitHub Gist after a secret scan (opt-in)
  files <run-id> [--out <dir>]
                       Write the proof as files a reviewer opens: the readable page, the signed
                       statement, the pictures the run sealed and the app proof's recordings. Never
                       on the branch; --out copies the folder to a new or empty one (a CI workflow
                       uploads it as an artifact)
  md <run-id>          Paste-able Markdown summary for a PR comment or Slack
  line <path>:<n>      Which run wrote this line of code: its receipt, the request and the run's
                       acceptance lines, each met or unmet (git blame and the commit's Loki-Run
                       trailer, else the receipt comment of the pull request in its subject)
  card <run-id> [--out <dir>] [--no-repo] [--no-ask] [--no-cost]
                       Print the run's receipt card and write it as card.svg, card-tall.svg,
                       card.pdf and card.md, to share where you like; each --no- option leaves a
                       part out. Nothing is uploaded (default folder ./loki-card-<run-id>)
  bundle <run-id>      Write a portable receipt bundle for offline verification
                       [--out <dir>] (default ./loki-bundle-<run-id>)
  bundle --audit <from>..<to>
                       One .tgz with every run receipt whose head commit is in the range,
                       an index.csv (run_id,commit,verdict,date) and a verify.sh that
                       cross-checks the index against the signed receipts and prints key ids
                       (pin with --expect-kid)
                       [--out <file.tgz>] (default ./loki-audit-<from>..<to>.tgz). Evidence
                       export only; it makes no certification claim.
                       [--attest] (either form) adds attestation.dsse.json and the AI-BOM it
                       references per run: one signed evidence bundle over the sealed log; with
                       --audit, verify.sh then requires one for every run it lists

Options for 'share':
  --yes                Skip the confirmation prompt
  --public             Create a PUBLIC gist, visible to anyone with the URL
  --private            Create a secret gist (default: secret; accepted for compatibility)
  --dry-run            Run the secret scan and list what would be published; publishes
                       nothing. Exit 0 clean, 1 when the scan blocks

LOKI_ATTEST=1 writes attestation.dsse.json beside each sealed run's receipt (off by default).
`;

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function pad(s: string, w: number): string {
  return s.length >= w ? s : s + " ".repeat(w - s.length);
}

/**
 * The receipt of run <id>, or the exit code after one line on stderr: no id is
 * usage; an id with no receipt (an old proof id, a typo) says receipts are named
 * by run id now and how to list them.
 */
function receiptOr(id: string | undefined, usageCode: number, missingCode: number): string | number {
  if (!id) {
    process.stderr.write(`${RED}Missing run id.${NC} List receipts with: loki receipt list\n`);
    return usageCode;
  }
  const rp = runReceiptPath(id);
  if (rp) return rp;
  process.stderr.write(`No receipt for run ${id}. Receipts are named by run id now (.loki/runs/<run id>/receipt.json); list them with: loki receipt list\n`);
  return missingCode;
}

/** A receipt as it reads today beside the word it was sealed with: the one receipt reader of the command line. `line` is set only when it was sealed
 *  VERIFIED and reads lower. `why` can quote a reviewer, from a file anyone may write: it is kept to one plain line of 300 characters. */
export function sealedRead(j: Record<string, unknown>): { verdict: string; sealed_as: string | null; why: string | null; line: string | null; is_verified: boolean } {
  try {
    const p = (isEnvelope(j) ? (JSON.parse(Buffer.from(j.payload, "base64").toString()) as { predicate: Record<string, unknown> }).predicate : j) as Record<string, unknown>;
    const verdict = outcomeOf(j);
    const sealed_as = typeof p["verdict"] === "string" ? p["verdict"] : null;
    const raw = readVerdict(p).why;
    const why = raw === null ? null : raw.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").trim().slice(0, 300);
    const lower = sealed_as === "VERIFIED" && verdict !== "VERIFIED" && verdict !== "UNREADABLE";
    return { verdict, sealed_as, why, is_verified: verdict === "VERIFIED", line: lower ? `Sealed VERIFIED, reads NOT PROVEN under today's rule${why ? `: ${why}` : "."}` : null };
  } catch {
    return { verdict: "UNREADABLE", sealed_as: null, why: null, line: null, is_verified: false };
  }
}

/** A run folder with an event log and no receipt. RUNNING while `loki status` would call it running, else UNCHECKED: a run still at work has not lost its receipt. */
function bareRow(dir: string, id: string): ReceiptRow {
  let events: EventEnvelope[] = [];
  try { events = readEvents(join(dir, id, "events.jsonl")); } catch { /* cannot be read: listed, with no cost */ }
  const going = runOwnerAlive(join(dir, id)) || (events.length > 0 && summarize(id, events, dir, Date.now()).outcome === "running");
  const f = fold(events), end = events.findLastIndex((e) => e.type === "run.completed"), resumed = events.findLastIndex((e) => e.type === "run.resumed");
  const done = end > resumed && !f.run.tampered ? events[end]!.data["cost_usd"] : null; // the order the Hub reads a run's cost in (control-plane server/runs.ts)
  return { id, verdict: going ? "RUNNING" : "UNCHECKED", sealed: null, sealed_higher: null, cost_usd: typeof done === "number" && Number.isFinite(done) && done >= 0 && !(done === 0 && onlyUnmetered(events)) ? done : runCostUsd(events, f.run.tampered, lokiDir()) };
}

/** This project's Loki 10 runs (.loki/runs/<run id>), newest first: the sealed receipt of each, or a row that says it has none. */
type ReceiptRow = { id: string; verdict: string | null; sealed: string | null; sealed_higher: string | null; cost_usd: number | null };
function receiptRows(): ReceiptRow[] {
  const dir = join(lokiDir(), "runs");
  let names: string[] = [];
  try { names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
  catch (e) { // no runs folder is no receipts; a folder that cannot be read is not
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    process.stderr.write(`loki receipt: stopped: ${dir} cannot be read (${code}). Nothing was changed. Check that you own it and can read it, then run this again.\n`);
    process.exit(2);
  }
  const rows: { at: string; row: ReceiptRow }[] = [];
  for (const id of names) {
    const rp = join(dir, id, "receipt.json");
    if (!existsSync(rp)) {
      let at: string;
      try { at = statSync(join(dir, id, "events.jsonl")).mtime.toISOString(); } catch { continue; } // neither file: not a run
      rows.push({ at, row: bareRow(dir, id) });
      continue;
    }
    const read = readRecord(rp), d = read ?? {}; // a receipt that cannot be read is listed as UNCHECKED
    const today = read === null ? null : sealedRead(d);
    let sealed: string | null = null;
    try { sealed = statSync(rp).mtime.toISOString(); } catch { /* none */ }
    rows.push({ at: sealed ?? "", row: { id, verdict: today === null ? "UNCHECKED" : typeof d["verdict"] === "string" ? currentLabel(today.verdict) : null, sealed, sealed_higher: today?.line ?? null, cost_usd: receiptUsd(d["cost"]) } });
  }
  return rows.sort((x, y) => (x.at === y.at ? (x.row.id < y.row.id ? 1 : -1) : x.at < y.at ? 1 : -1)).map((r) => r.row);
}

function listProofs(asJson = false): number {
  const rows = receiptRows();
  if (asJson) { process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`); return 0; }
  if (rows.length === 0) {
    process.stdout.write(`${YELLOW}No receipts found.${NC} A 'loki start' run seals one at .loki/runs/<run id>/receipt.json.\n`);
    return 0;
  }
  process.stdout.write(`${pad("RUN_ID", 34)}  ${pad("SEALED", 20)}  ${pad("VERDICT", 18)}  COST_USD\n`);
  for (const r of rows) {
    process.stdout.write(`${pad(r.id, 34)}  ${pad(r.sealed?.slice(0, 19) ?? (r.verdict === "RUNNING" ? "not sealed yet" : "no receipt"), 20)}  ${pad(r.verdict ?? "-", 18)}  ${r.cost_usd === null ? "cost not recorded" : r.cost_usd.toFixed(4)}\n`);
    if (r.sealed_higher) process.stdout.write(`    ${r.sealed_higher}\n`);
  }
  return 0;
}

/** `loki receipt show <run id>`: the sealed receipt through the same check `loki verify` runs; --json prints the receipt as stored. */
async function showProof(args: readonly string[]): Promise<number> {
  const asJson = args.includes("--json");
  const rp = receiptOr(args.find((a) => a !== "--json") ?? receiptRows().find((r) => r.sealed !== null)?.id, 2, 1); // no run id: the newest sealed receipt, in the order 'loki receipt list' prints
  if (typeof rp === "number") return rp;
  if (asJson) {
    process.stdout.write(readFileSync(rp, "utf8"));
    return 0;
  }
  const code = await verifyRunMain([basename(dirname(rp))]);
  try { // the publish that failed after the seal (engine10/stages/pr.ts writePublishRecord)
    const p = JSON.parse(readFileSync(join(dirname(rp), "receipt-publish.json"), "utf8")) as { class?: string; why?: string };
    process.stdout.write(`pull request: not opened (${p.class}): ${p.why}\n`);
  } catch { /* published, or never due */ }
  return code;
}

/** `loki receipt open <run id>`: hand the receipt file to the system opener (never from tests, CI or a non-TTY run). */
async function openProof(id: string | undefined): Promise<number> {
  const rp = receiptOr(id, 2, 1);
  if (typeof rp === "number") return rp;
  process.stdout.write(`${GREEN}Receipt: ${rp}${NC}\n`);
  // Bun.spawn cannot run the `command -v` builtin, so each opener is tried
  // directly: a missing binary surfaces as a spawn failure and the next is tried.
  if (browserOpenAllowed()) {
    for (const opener of ["open", "xdg-open", "start"]) {
      try {
        const r = await run([opener, rp], { timeoutMs: 5000 });
        if (r.exitCode === 0) return 0;
      } catch {
        /* opener not present; try the next one */
      }
    }
  }
  process.stdout.write(`Not opened (headless, test, or no opener). Check it with: loki verify ${basename(dirname(rp))}\n`);
  return 0;
}

// Mirror of loki_browser_allowed (autonomy/lib/browser-open.sh, S-103): never
// open a browser from tests, CI, or a non-TTY run. Keep the two in step.
function browserOpenAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.LOKI_NO_BROWSER === "1" || env.LOKI_NO_AUTO_OPEN === "1") return false;
  if (env.CI) return false;
  if (env.LOKI_TEST || env.BATS_VERSION || env.BATS_TEST_FILENAME || env.PYTEST_CURRENT_TEST) return false;
  return process.stdout.isTTY === true;
}

/** null when the input ended with no answer (no terminal, nothing piped). */
function confirm(question: string): Promise<boolean | null> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.once("close", () => resolve(null));
    rl.question(question, (answer) => {
      const a = answer.trim().toLowerCase();
      resolve(a === "y" || a === "yes"); // before close(), which would settle it as unanswered
      rl.close();
    });
  });
}

/**
 * `loki receipt md <run id>`: a short Markdown summary for a PR comment or Slack,
 * read from the receipt itself. The signature is checked first: a receipt that
 * does not verify prints only that, never its facts.
 */
async function mdProof(id: string | undefined): Promise<number> {
  const rp = receiptOr(id, 2, 1);
  if (typeof rp === "number") return rp;
  const runId = basename(dirname(rp));
  const bound = runIdGuard(rp, runId);
  const v = bound ? { verdict: "TAMPERED", reasons: [bound] } : await verifyReceipt(rp);
  if (v.verdict === "TAMPERED") {
    process.stdout.write(`**Loki receipt \`${runId}\`: TAMPERED** (${v.reasons.join("; ")})\n`);
    return 1;
  }
  const r = readRecord(rp);
  if (r === null) {
    process.stderr.write(`${RED}Receipt unreadable:${NC} ${rp}\n`);
    return 1;
  }
  const s = (k: string): string => (typeof r[k] === "string" ? (r[k] as string) : "");
  const checks = Array.isArray(r["checks"]) ? (r["checks"] as unknown[]).map(obj) : [];
  const count = (res: string): number => checks.filter((c) => c["result"] === res).length;
  const notProven = Array.isArray(r["not_proven"]) ? (r["not_proven"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const usd = receiptUsd(r["cost"]);
  const out: string[] = [];
  out.push(`**Loki receipt \`${runId}\`: ${s("verdict") ? currentLabel(outcomeOf(r)) : "verdict unknown"}** (signature ${v.verdict})`, "");
  const today = sealedRead(r);
  // the reason is outside text: inside a code span, with no backtick of its own, it notifies no one and runs no markup
  if (today.line) out.push(today.why ? `Sealed VERIFIED, reads NOT PROVEN under today's rule: \`${today.why.replace(/`/g, "")}\`` : today.line, "");
  if (s("base_sha") && s("head_sha")) out.push(`- Commits: \`${s("base_sha").slice(0, 12)}..${s("head_sha").slice(0, 12)}\``);
  if (checks.length) out.push(`- Checks: ${count("pass")} passed, ${count("fail")} failed, ${count("not_run")} not run`);
  if (notProven.length) out.push(`- Not proven: ${notProven.join("; ")}`);
  out.push(usd === null ? "- Cost: not recorded" : `- Cost: $${usd.toFixed(2)}`);
  out.push(`- Check it yourself: \`loki verify ${runId}\``);
  process.stdout.write(`${out.join("\n")}\n`);
  return 0;
}

// A run keeps its sealed receipt at .loki/runs/<id>/receipt.json.
// Returns that path only for a safe id with a receipt.
function runReceiptPath(id: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes("..")) return null;
  const p = join(lokiDir(), "runs", id, "receipt.json");
  return existsSync(p) ? p : null;
}

/** The check of a receipt file as a card reads it, in the order loki verify has: the run id first, then the signature, then the word the label rule reads in it today. */
async function cardCheck(rp: string): Promise<CardCheck> {
  const check: CardCheck = { integrity: "UNCHECKED", outcome: "UNREADABLE", receipt_sha256: null, kid: null };
  try {
    check.integrity = runIdGuard(rp, basename(dirname(rp))) ? "TAMPERED" : (await verifyReceipt(rp)).verdict;
    const r = readRecord(rp);
    if (r) {
      check.outcome = outcomeOf(r);
      check.receipt_sha256 = typeof r["receipt_sha256"] === "string" ? r["receipt_sha256"] : null;
    }
  } catch {
    check.integrity = "UNCHECKED";
  }
  return check;
}

/** The card of a run. A receipt that is not whole gives its label only: none of its numbers is repeated. */
async function runCard(rp: string, show: Partial<CardShow> = {}): Promise<{ card: ReceiptCard; check: CardCheck; sealed_higher: string | null }> {
  const check = await cardCheck(rp);
  const whole = check.integrity === "VERIFIED" || check.integrity === "UNSIGNED";
  return { card: cardOf(cardFacts(dirname(rp), basename(dirname(rp)), whole ? readRecord(rp) : null), check, show), check, sealed_higher: sealedRead(readRecord(rp) ?? {}).line };
}

const CARD_USAGE = "Usage: loki receipt card <run-id> [--out <dir>] [--no-repo] [--no-ask] [--no-cost]\n";
/** `loki receipt card <run-id>`: prints what is on the card, then writes it as files. Nothing is uploaded. */
async function cardProof(argv: readonly string[]): Promise<number> {
  const show: CardShow = { ...CARD_SHOW_DEFAULT };
  const ids: string[] = [];
  let out: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") return (process.stdout.write(CARD_USAGE), 0);
    if (a === "--no-repo") show.repo = false;
    else if (a === "--no-ask") show.ask = false;
    else if (a === "--no-cost") show.cost = false;
    else if (a === "--out") {
      out = argv[++i] ?? "";
      if (!out || out.startsWith("-")) return (process.stderr.write(CARD_USAGE), 64);
    } else if (a.startsWith("-")) return (process.stderr.write(CARD_USAGE), 64);
    else ids.push(a);
  }
  if (ids.length !== 1) return (process.stderr.write(CARD_USAGE), 64);
  const rp = receiptOr(ids[0], 64, 66);
  if (typeof rp === "number") return rp;
  const to = resolve(out ?? `loki-card-${ids[0]}`);
  if (existsSync(to) && (!statSync(to).isDirectory() || readdirSync(to).length > 0)) {
    process.stderr.write(`${RED}No card:${NC} ${to} already exists and is not an empty folder; refusing to mix files in\n`);
    return 1;
  }
  const { card, check, sealed_higher } = await runCard(rp, show);
  process.stdout.write(`${cardPlain(card)}\n`);
  if (sealed_higher) process.stdout.write(`${sealed_higher}\n`);
  const files: [name: string, body: string | Uint8Array][] = [["card.svg", cardSvg(card, "wide")], ["card-tall.svg", cardSvg(card, "tall")], ["card.pdf", cardPdf(card, check.receipt_sha256)], ["card.md", cardText(card)]];
  mkdirSync(to, { recursive: true });
  for (const [name, body] of files) writeFileSync(join(to, name), body);
  process.stdout.write(`Written to ${to}: ${files.map(([name]) => name).join(", ")}. Nothing was uploaded.\nFor a PNG open this run's Record tab on the Hub and press Download image.\n`);
  return check.integrity === "TAMPERED" ? 1 : 0;
}

// `loki receipt files <run-id> [--out <dir>]`: the proof folder of a sealed run (receipt_surface.ts buildProofFolder).
async function filesProof(argv: readonly string[]): Promise<number> {
  const oi = argv.indexOf("--out");
  const out = oi >= 0 ? argv[oi + 1] : undefined;
  const rest = argv.filter((_, i) => oi < 0 || (i !== oi && i !== oi + 1));
  if ((oi >= 0 && (out === undefined || out.startsWith("-"))) || rest.length !== 1) {
    process.stderr.write("Usage: loki receipt files <run-id> [--out <dir>]\n");
    return 64;
  }
  const rp = receiptOr(rest[0], 64, 66);
  if (typeof rp === "number") return rp;
  const runDir = dirname(rp);
  const bound = runIdGuard(rp, basename(runDir)); // same check as md: a changed or copied receipt gets no page that repeats its verdict
  const checked = bound ? { verdict: "TAMPERED", reasons: [bound] } : await verifyReceipt(rp);
  if (checked.verdict === "TAMPERED") {
    process.stderr.write(`${RED}No proof files:${NC} the receipt is TAMPERED (${checked.reasons.join("; ")})\n`);
    return 1;
  }
  const to = out === undefined ? null : resolve(out);
  if (to !== null && existsSync(to) && (!statSync(to).isDirectory() || readdirSync(to).length > 0)) {
    process.stderr.write(`${RED}No proof files:${NC} ${to} already exists and is not an empty folder; refusing to mix files in\n`);
    return 1;
  }
  const receipt = readRecord(rp); // null: the folder says there is no record
  const folder = buildProofFolder(runDir, receipt, await buildPassport(runDir, process.env, { anyVerdict: true }), undefined, receipt ? await cardCheck(rp) : null);
  if (folder.files.length === 0) {
    process.stderr.write(`${RED}No proof files:${NC} ${folder.left.join("; ") || "the run has no sealed record"}\n`);
    return 1;
  }
  let where = folder.dir;
  if (to !== null) {
    mkdirSync(to, { recursive: true });
    cpSync(folder.dir, to, { recursive: true });
    where = to;
  }
  process.stdout.write(`Proof files for ${rest[0]} in ${where}:\n${folder.files.map((f) => `  ${f}`).join("\n")}\n${folder.left.map((l) => `Left out: ${l}\n`).join("")}`);
  return 0;
}

// `loki receipt bundle <run-id> [--out <dir>]`: package a sealed run for verification elsewhere.
async function bundleProof(argv: readonly string[]): Promise<number> {
  let id = "";
  let out = "";
  let audit = "";
  let attest = false; // C1: --attest adds attestation.dsse.json (and the AI-BOM it references) per run
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--attest") attest = true;
    else if (a === "--audit") {
      audit = argv[++i] ?? "";
      if (!audit) {
        process.stderr.write(`${RED}--audit needs <from>..<to>.${NC}\n`);
        return 2;
      }
    } else if (a === "--out") {
      out = argv[++i] ?? "";
      if (!out) {
        process.stderr.write(`${RED}--out needs a directory.${NC}\n`);
        return 2;
      }
    } else if (a.startsWith("-")) {
      process.stderr.write(`${RED}Unknown option: ${a}${NC}\n`);
      return 1;
    } else id = a;
  }
  if (audit) {
    if (id) {
      process.stderr.write(`${RED}--audit takes a range, not a run id.${NC}\n`);
      return 2;
    }
    const range = commitsInRange(process.cwd(), audit);
    if (!range.ok) {
      process.stderr.write(`${RED}Audit bundle refused:${NC} ${range.error}\n`);
      return 2;
    }
    const outFile = resolve(out || join(process.cwd(), `loki-audit-${audit.replace(/[^A-Za-z0-9._-]/g, "_")}.tgz`));
    const { runs, unreadable } = receiptsInRange(allRunDirs(process.cwd(), lokiDir()), range.commits);
    if (unreadable.length > 0) {
      process.stderr.write(`${RED}Audit bundle refused:${NC} ${unreadable.length} run receipt(s) cannot be read or mapped to a commit, so the archive would silently omit them:\n${unreadable.map((u) => `  ${u.runId}: ${u.reason}`).join("\n")}\nFix or move those run directories, then retry.\n`);
      return 1;
    }
    const r = await buildAuditBundle(runs, range.commits, outFile, { attest });
    if (!r.ok) {
      process.stderr.write(`${RED}Audit bundle refused:${NC} ${r.error}\n`);
      return 1;
    }
    process.stdout.write(`${GREEN}Audit archive written: ${r.outDir}${NC} (${runs.length} receipts)\nSigning key id: ${r.kid}\nExtract it and run verify.sh (needs the Loki CLI) to re-check each receipt. Pass --expect-kid <id> with a key id you got from the signer out of band;\nwithout a pinned key id the check proves the archive is internally consistent only.\n`);
    return 0;
  }
  if (!id) {
    process.stderr.write(`${RED}Missing run id.${NC}\n`);
    return 2;
  }
  const rp = runReceiptPath(id);
  if (!rp) {
    process.stderr.write(`${RED}Run receipt not found: .loki/runs/${id}/receipt.json${NC}\n`);
    return 1;
  }
  const outDir = resolve(out || join(process.cwd(), `loki-bundle-${id}`));
  const r = await buildReceiptBundle(dirname(rp), outDir, { attest });
  if (!r.ok) {
    process.stderr.write(`${RED}Bundle refused:${NC} ${r.error}\n`);
    return 1;
  }
  process.stdout.write(`${GREEN}Bundle written: ${r.outDir}${NC}\nVerify elsewhere: see ${join(r.outDir, "VERIFY.md")}\n`);
  return 0;
}

// gh present and authenticated, else print why and return false.
async function ghReady(): Promise<boolean> {
  const ghCheck = await run(["gh", "--version"], { timeoutMs: 5000 }).catch(() => null); // no gh on PATH: the spawn itself throws
  if (ghCheck?.exitCode !== 0) {
    process.stderr.write(`${RED}gh CLI not found${NC}\n`);
    process.stderr.write("Install the GitHub CLI to publish a proof:\n");
    process.stderr.write("  brew install gh        # macOS\n");
    process.stderr.write("  sudo apt install gh    # Ubuntu/Debian\n");
    process.stderr.write("  https://cli.github.com # Other platforms\n");
    return false;
  }
  const ghAuth = await run(["gh", "auth", "status"], { timeoutMs: 10000 });
  if (ghAuth.exitCode !== 0) {
    process.stderr.write(`${RED}GitHub CLI not authenticated${NC}\n`);
    process.stderr.write("Run 'gh auth login' to authenticate, then try again.\n");
    return false;
  }
  return true;
}

// share: gist ONLY the bundle files (never the key or .loki tree).
async function shareRun(id: string, receiptPath: string, skipConfirm: boolean, visibility: string, dryRun = false): Promise<number> {
  if (!dryRun && !(await ghReady())) return 1;
  const dir = mkdtempSync(join(tmpdir(), "loki-proof-"));
  try {
    const bdir = join(dir, "bundle");
    const b = await buildReceiptBundle(dirname(receiptPath), bdir);
    if (!b.ok) {
      process.stderr.write(`${RED}Share refused:${NC} ${b.error}\n`);
      return 1;
    }
    const names = ["receipt.json", "events.jsonl", "pubkey.jwk", "VERIFY.md"], files = names.map((f) => join(bdir, f));
    const extra = readdirSync(bdir).filter((f) => !names.includes(f)); // screens and group/: a gist holds no folders, and verify fails without them
    if (extra.length > 0) {
      process.stderr.write(`${RED}Share refused:${NC} this run's receipt needs ${extra.join(", ")} beside it, and a gist cannot hold folders.\nWrite the whole bundle to send it another way: loki receipt bundle ${id} --out <dir>\n`);
      return 1;
    }
    const scan = await runSecureScan(bdir, { secretsEverywhere: true });
    if (!scan.ok || scan.findings.length > 0) {
      process.stderr.write(`${RED}Share refused:${NC} redaction scan ${scan.ok ? `found ${scan.findings.length} finding(s)` : `failed (${scan.error ?? "unknown"})`}\n`);
      for (const f of scan.findings) process.stderr.write(`  - ${f.file}:${f.line} ${f.rule}\n`);
      return 1;
    }
    if (dryRun) {
      process.stdout.write(`${BOLD}Dry run: run '${id}' bundle${NC}\n\nWould publish:\n`);
      for (const f of ["receipt.json", "events.jsonl", "pubkey.jwk (public key only)", "VERIFY.md"]) process.stdout.write(`  - ${f}\n`);
      process.stdout.write(`  - redaction scan: 0 findings\n\nDry run: nothing was published.\n`);
      return 0;
    }
    const visLabel = visibility === "" ? "secret" : "public";
    process.stdout.write(`${BOLD}Publishing run '${id}' bundle as a ${visLabel} GitHub Gist${NC}\n\nWhat will be shared:\n`);
    for (const f of ["receipt.json", "events.jsonl", "pubkey.jwk (public key only)", "VERIFY.md"]) process.stdout.write(`  - ${f}\n`);
    process.stdout.write(`  - redaction scan: 0 findings\n\n`);
    const yes = skipConfirm || (await confirm(`Publish this bundle to a ${visLabel} gist? [y/N] `));
    if (!yes) {
      process.stdout.write("Aborted. Nothing was published.\n");
      if (yes === false) return 0;
      process.stderr.write("No answer on the input; pass --yes to publish without a question.\n");
      return 1;
    }
    const args = ["gh", "gist", "create", ...files, "--desc", `Loki Mode receipt bundle ${id}`];
    if (visibility !== "") args.push(visibility);
    if (visibility === "--public") process.stderr.write(`${YELLOW}Warning: this gist is PUBLIC and visible to anyone with the URL.${NC}\n`);
    const res = await run(args, { timeoutMs: 60000 });
    if (res.exitCode !== 0) {
      process.stderr.write(`${RED}Failed to create gist${NC}\n${res.stdout}${res.stderr}\n`);
      return 1;
    }
    const url = res.stdout.trim();
    process.stdout.write(`${GREEN}Shared: ${url}${NC}\n`);
    const posted = await runCard(receiptPath);
    process.stdout.write(`\n${BOLD}Text to post with it${NC}:\n${cardPlain(posted.card)}`);
    if (posted.sealed_higher) process.stdout.write(`\n${posted.sealed_higher}\n`);
    return 0;
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

async function shareProof(argv: readonly string[]): Promise<number> {
  let id = "";
  let skipConfirm = false;
  let visibility = "";
  let dryRun = false;
  for (const a of argv) {
    if (a === "--help" || a === "-h") {
      process.stdout.write("Usage: loki receipt share <run-id> [--yes] [--public|--private] [--dry-run]\nPublish the run's receipt bundle as a GitHub Gist (secret by default) after a secret scan; see 'loki receipt --help'.\n");
      return 0;
    }
    if (a === "--yes" || a === "-y") skipConfirm = true;
    else if (a === "--private") visibility = "";
    else if (a === "--public") visibility = "--public";
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--hosted") {
      process.stderr.write("loki receipt share: --hosted published the old proof page and is removed; a run receipt is shared as a gist bundle (loki receipt share <run-id>). Nothing was published.\n");
      return 64;
    } else if (a.startsWith("-")) {
      process.stderr.write(`${RED}Unknown option: ${a}${NC}\n`);
      return 1;
    } else id = a;
  }
  const rp = receiptOr(id || undefined, 2, 1);
  if (typeof rp === "number") return rp;
  return shareRun(basename(dirname(rp)), rp, skipConfirm, visibility, dryRun);
}

const PR_USAGE = "Usage: loki receipt verify --pr <url | owner/repo#N> --pubkey <file> [--json]\n  Nothing was checked. Full help: loki receipt help\n";
/** Text from a pull request or a receipt is somebody else's: no control, escape or invisible characters, one line, bounded. */
const clean = (v: unknown): string => stripInvisible(String(v ?? "")).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").trim().slice(0, 200);
/**
 * `loki receipt verify --pr`: a supplier's receipt comment against the key they gave you. Read only, no model. Who wrote a comment
 * proves nothing, so only envelopes that key signed can speak; any other comment can neither pass nor block them.
 */
async function verifyPrReceipt(args: readonly string[]): Promise<number> {
  const usage = (why: string): number => (process.stderr.write(`loki receipt verify: ${why}\n${PR_USAGE}`), 64);
  let v: { pr?: string; pubkey?: string; json?: boolean };
  try { v = parseArgs({ args: [...args], options: { pr: { type: "string" }, pubkey: { type: "string" }, json: { type: "boolean" } } }).values; }
  catch { return usage("--pr takes only --pubkey <file> and --json"); }
  if (!v.pubkey) return usage("--pr needs --pubkey <file>, the key the supplier gave you. A key on this machine says nothing about who signed their receipt, and the key inside the comment can be anyone's, so neither is used.");
  const key = takePubkey(["--pubkey", v.pubkey]).pubkey;
  if (!key) return usage(`cannot read an Ed25519 public key from ${clean(v.pubkey)}`);
  const { parsePrRef } = await import("./verify_pr.ts");
  const ref = parsePrRef(v.pr ?? "");
  if (!ref) return usage("--pr wants https://github.com/owner/repo/pull/N or owner/repo#N (another server: set GH_HOST)");
  const host = ref.host ?? "github.com", url = `https://${host}/${ref.repo}/pull/${ref.number}`, kid = kidOf(key);
  const facts = { pr: url, outcome: "undecided" as "signed" | "does_not_check" | "undecided", reason: "", key_id: kid, head: null as string | null, receipt_head: null as string | null, repo: null as string | null, run_id: null as string | null, label: null as string | null };
  const end = (outcome: typeof facts.outcome, code: number, reason: string): number => {
    Object.assign(facts, { outcome, reason });
    if (v.json) process.stdout.write(`${JSON.stringify({ ...facts, exit_code: code }, null, 2)}\n`);
    else {
      const title = outcome === "signed" ? "SIGNED BY YOUR KEY, FOR THE CURRENT HEAD" : outcome === "does_not_check" ? "DOES NOT CHECK" : "CANNOT BE DECIDED";
      process.stdout.write(`${title}\n${reason}\nPull request: ${url}\nKey id: ${kid}\n`);
      if (outcome === "signed") process.stdout.write(`Head commit: ${facts.head}\nRepository: ${facts.repo}\nRun: ${facts.run_id}\nLabel in the receipt: ${facts.label}\n`);
      process.stdout.write(`This checks who signed the receipt. Loki did not run anything again; for that: loki verify-pr ${url}\n`);
    }
    return code;
  };
  const gh = (a: string[]): string | null => {
    const r = spawnSync("gh", a, { env: { ...process.env, GH_HOST: host }, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
  };
  let head = "", repos: string[] = [];
  try {
    const j = JSON.parse(gh(["api", `repos/${ref.repo}/pulls/${ref.number}`]) ?? "") as { head?: { sha?: unknown; repo?: { full_name?: unknown } | null }; base?: { repo?: { full_name?: unknown } | null } };
    head = typeof j.head?.sha === "string" && /^[0-9a-f]{40,64}$/.test(j.head.sha) ? j.head.sha : "";
    repos = [ref.repo, j.base?.repo?.full_name, j.head?.repo?.full_name].filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()); // a supplier's run may name their fork, where the branch lives
  } catch { head = ""; }
  if (!head) return end("undecided", 2, "The pull request could not be read with gh. Check that it exists, that gh is installed and signed in, and run this again.");
  facts.head = head;
  const raw = gh(["api", `repos/${ref.repo}/issues/${ref.number}/comments?per_page=100`, "--paginate", "--jq", '.[] | select(.body | contains("<!-- loki-receipt -->")) | .body | @json']);
  if (raw === null) return end("undecided", 2, "The comments on the pull request could not be read with gh.");
  const envelopes: string[] = [];
  let comments = 0;
  try {
    for (const l of raw.split("\n").filter(Boolean)) { comments++; envelopes.push(...passportsIn(String(JSON.parse(l))).map((p) => p.envelope)); }
  } catch { return end("undecided", 2, "The comments on the pull request could not be read: gh gave text that is not JSON."); }
  if (envelopes.length === 0) return end("undecided", 2, comments ? "The receipt comment holds no signed record that can be read." : "There is no receipt comment on this pull request.");
  // Every fact below is read from a payload only after its signature held under the given key.
  const signed: { head: string; repo: string; run: string; label: string }[] = [];
  let failed = "";
  for (const text of envelopes) {
    try {
      const e = parseOnce(text, "the envelope");
      if (!isEnvelope(e)) throw new Error("shape");
      const r = verifyEnvelopeWith(e, key);
      if (r.verdict !== "VERIFIED") { failed ||= r.verdict === "TAMPERED" ? `The signed record was changed: ${clean(r.reasons[0])}` : `It is not signed by the key you gave (${clean(r.reasons[0])})`; continue; }
      const p = (JSON.parse(Buffer.from(e.payload, "base64").toString("utf8")) as { predicate: Record<string, unknown> }).predicate;
      const named = typeof p["repo"] === "string" ? p["repo"] : "";
      signed.push({ head: clean(p["head_sha"]), repo: clean(/^[\w.-]+\/[\w.-]+$/.test(named) ? named : slugOnHost(named, { GH_HOST: host }) ?? named), run: clean(p["run_id"]), label: clean(labelWords(currentLabel(outcomeOf(e as unknown as Record<string, unknown>)))) });
    } catch { failed ||= "A signed record in the comment is not readable."; }
  }
  if (signed.length === 0) return end("does_not_check", 1, `${failed}.`.replace(/\.\.$/, "."));
  const here = signed.filter((s) => repos.includes(s.repo.toLowerCase()));
  if (here.length === 0) {
    const named = signed[0]!.repo;
    return named ? end("does_not_check", 1, `The receipt is signed by your key but is for the repository ${named}, not for this one.`) : end("undecided", 2, "The receipt is signed by your key but names no repository, so it cannot be tied to this pull request.");
  }
  const now = here.filter((s) => s.head === head);
  if (now.length === 0) {
    facts.receipt_head = here.at(-1)!.head;
    return end("undecided", 2, `The receipt is signed by your key but is for commit ${facts.receipt_head}, and the head of the pull request is now ${head}. What came after that commit is not covered.`);
  }
  if (new Set(now.map((s) => s.label)).size > 1) return end("undecided", 2, `There are ${now.length} receipts signed by your key for the head commit and they disagree.`);
  const got = now.at(-1)!;
  Object.assign(facts, { receipt_head: got.head, repo: got.repo, run_id: got.run, label: got.label });
  const good = got.label === labelWords("VERIFIED") || got.label === labelWords("ALREADY_SATISFIED");
  return end("signed", good ? 0 : 4, "The receipt on this pull request is signed by the key you gave and names this repository and the current head commit.");
}

const LINE_USAGE = "Usage: loki receipt line <path>:<n>\nWhich run wrote this line of code, the request it served and the run's acceptance lines. Read only, no model.\n";
type LineReceipt = { run_id: string; facts: Record<string, unknown>; integrity: string; outcome: string; request: string | null; pr: string | null; /** why nothing of the receipt is repeated */ withheld?: string };

/** The receipt of run <id> as this repository keeps it (its own runs and those of its worktrees), checked as `loki verify` checks it. */
async function storedLineReceipt(top: string, id: string): Promise<LineReceipt | null> {
  const dir = allRunDirs(top, process.env["LOKI_DIR"] ? lokiDir() : join(top, ".loki")).find((d) => basename(d) === id && existsSync(join(d, "receipt.json")));
  if (!dir) return null;
  const rp = join(dir, "receipt.json"), check = await cardCheck(rp), raw = readRecord(rp) ?? {};
  let facts = raw;
  try { if (isEnvelope(raw)) facts = obj((JSON.parse(Buffer.from(raw.payload, "base64").toString()) as { predicate?: unknown }).predicate); } catch { facts = {}; }
  const events = readEvents(join(dir, "events.jsonl")), issue = (await import("./issues_run.ts")).runIssue(dir);
  const title = events.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data["title"];
  const pr = events.findLast((e) => e.type === "run.completed")?.data["pr_url"];
  const request = issue ? `https://${process.env["GH_HOST"] ?? "github.com"}/${issue.repo}/issues/${issue.number}` : typeof title === "string" && title ? clean(title) : null;
  // a folder LOKI_DIR names may hold the runs of any repository
  const own = slugOnHost(readOriginUrl(top)), named = String(facts["repo"] ?? "");
  const theirs = process.env["LOKI_DIR"] && own && own.toLowerCase() !== (/^[\w.-]+\/[\w.-]+$/.test(named) ? named : slugOnHost(named))?.toLowerCase();
  const withheld = check.integrity === "TAMPERED" ? "Its receipt does not check" : theirs ? "Its receipt is not one of this repository but of another repository, or names none" : check.integrity === "UNCHECKED" ? "Its receipt could not be checked here" : null;
  return { run_id: id, facts, integrity: check.integrity, outcome: check.outcome, request, pr: typeof pr === "string" && pr ? clean(pr) : null, ...(withheld ? { withheld } : {}) };
}

/** The receipt comment of pull request #n. Anyone can write a comment, so only a record signed by a key on this machine, for this repository (and for the
 *  run the commit names, when it names one), is read. */
async function prLineReceipt(top: string, n: string, ids: readonly string[]): Promise<LineReceipt | null> {
  const gh = (a: string[]): string | null => {
    const r = spawnSync("gh", a, { cwd: top, env: process.env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
  };
  const raw = gh(["api", `repos/{owner}/{repo}/issues/${n}/comments?per_page=100`, "--paginate", "--jq", '.[] | select(.body | contains("<!-- loki-receipt -->")) | .body | @json']);
  if (!raw?.trim()) return null;
  const repo = gh(["api", "repos/{owner}/{repo}", "--jq", ".full_name"])?.trim().toLowerCase();
  let found: LineReceipt | null = null;
  for (const l of raw.split("\n").filter(Boolean)) {
    try {
      for (const p of passportsIn(String(JSON.parse(l)))) {
        const e = parseOnce(p.envelope, "the envelope");
        if (!isEnvelope(e) || verifyEnvelopeWith(e).verdict !== "VERIFIED") continue;
        const facts = obj((JSON.parse(Buffer.from(e.payload, "base64").toString("utf8")) as { predicate?: unknown }).predicate);
        const id = clean(facts["run_id"]), named = String(facts["repo"] ?? "");
        const slug = /^[\w.-]+\/[\w.-]+$/.test(named) ? named : slugOnHost(named, process.env);
        if (!repo || slug?.toLowerCase() !== repo || (ids.length > 0 && !ids.includes(id))) continue;
        found = { run_id: id, facts, integrity: "VERIFIED", outcome: outcomeOf(e as unknown as Record<string, unknown>), request: null, pr: `pull request #${n}` };
      }
    } catch { /* a comment that cannot be read says nothing */ }
  }
  return found;
}

function printLineReceipt(r: LineReceipt): void {
  const out = [`run: ${r.run_id}`, `receipt: ${r.integrity}`];
  if (r.withheld) out.push(`${r.withheld}, so nothing in it is repeated. See: loki verify ${r.run_id}`);
  else {
    const rows = Array.isArray(r.facts["issue_acceptance"]) ? r.facts["issue_acceptance"].map(obj) : [];
    out.push(`label: ${labelWords(currentLabel(r.outcome as Parameters<typeof currentLabel>[0]))}`);
    out.push(`request: ${r.request ?? "not on record here"}`);
    if (r.pr) out.push(`pull request: ${r.pr}`);
    out.push(rows.length ? "lines of the request, as the run read them:" : "lines of the request: the receipt lists none");
    for (const row of rows) out.push(`  ${row["status"] === "met" ? "met  " : "unmet"}  ${clean(row["line"])}`);
    out.push("This link is at the level of the run, not of this code line: it says which run and request wrote the line, not which of the lines above it serves.");
  }
  process.stdout.write(`${out.join("\n")}\n`);
}

/** `loki receipt line <path>:<n>`: git blame, the commit's Loki-Run trailer (else the pull request in a squash subject), then that run's receipt. */
async function lineProof(argv: readonly string[]): Promise<number> {
  if (argv[0] === "--help" || argv[0] === "-h") return (process.stdout.write(LINE_USAGE), 0);
  const m = argv.length === 1 ? /^(.+):([1-9]\d*)$/.exec(argv[0]!) : null;
  if (!m) return (process.stderr.write(LINE_USAGE), 64);
  const [, path, n] = m as unknown as [string, string, string];
  const cwd = process.cwd();
  const git = (args: string[]): { ok: boolean; out: string } => {
    const r = safeGitSpawn(cwd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return { ok: r.status === 0, out: typeof r.stdout === "string" ? r.stdout : "" };
  };
  const top = git(["rev-parse", "--show-toplevel"]).out.trim();
  if (!top) return (process.stderr.write("loki receipt line: this folder is not in a git repository\n"), 2);
  const uncommitted = (): number => (process.stdout.write(`${argv[0]}: this line is not committed yet, so no run can be named for it\n`), 0);
  const blame = git(["blame", "--porcelain", "--no-textconv", "-L", `${n},${n}`, "--", path]);
  if (!blame.ok) {
    if (existsSync(resolve(cwd, path)) && !git(["ls-files", "--error-unmatch", "--", path]).ok) return uncommitted();
    return (process.stderr.write(`loki receipt line: git cannot read line ${n} of ${path}\n`), 2);
  }
  const sha = blame.out.split(" ")[0]!;
  if (/^0+$/.test(sha)) return uncommitted();
  const [subject = "", trailers] = git(["log", "-1", `--format=%s%x1f${RUN_TRAILER_FORMAT}`, sha]).out.trim().split("\x1f");
  const ids = runTrailerIds(trailers).filter((id) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes(".."));
  process.stdout.write(`${argv[0]}\ncommit: ${sha.slice(0, 12)} ${clean(subject)}\n`);
  const found: LineReceipt[] = [];
  for (const id of ids) {
    const r = await storedLineReceipt(top, id);
    if (r) found.push(r);
  }
  const number = /\(#([1-9]\d*)\)$/.exec(subject)?.[1];
  if (found.length === 0 && number) {
    const r = await prLineReceipt(top, number, ids);
    if (r) found.push(r);
  }
  if (ids.length > 1) process.stdout.write(`This commit names ${ids.length} runs; which of them wrote the line is not on record.\n`);
  for (const r of found) printLineReceipt(r);
  for (const id of ids) if (!found.some((r) => r.run_id === id)) process.stdout.write(`run: ${id}\nIts receipt is not on this machine${number ? ` and was not read from pull request #${number}` : ""}.\n`);
  if (ids.length === 0 && found.length === 0) process.stdout.write("no Loki run on record wrote this line\n");
  return 0;
}

const VALUE_FLAGS = new Set(["--pubkey", "--max-age"]);
/**
 * `loki receipt verify <run id> [options]` is `loki verify <run id>`. It never
 * exits 0 without a verdict: no id, two ids or -h/--help are usage (64). The
 * old proof-page options (--jwks, --human) are refused, never dropped.
 */
async function verifyProof(args: readonly string[]): Promise<number> {
  const usage = "Usage: loki receipt verify <run-id> [--pubkey <file>] [--explain] [--json] [--max-age <dur>] [--allow-unsigned]\n  Nothing was checked. Full help: loki receipt help\n";
  if (args.some((a) => a === "-h" || a === "--help")) return (process.stderr.write(`${usage}${PR_USAGE}`), 64);
  if (args.some((a) => a === "--pr" || a.startsWith("--pr="))) return verifyPrReceipt(args);
  if (args.some((a) => a === "--jwks" || a.startsWith("--jwks=") || a === "--human")) {
    process.stderr.write("loki receipt verify: --jwks and --human checked the old proof pages and are removed; for a run receipt use --pubkey <file> (the key from loki receipt key) or --explain. Nothing was checked.\n");
    return 64;
  }
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (VALUE_FLAGS.has(a)) i++;
    else if (!a.startsWith("-")) pos.push(a);
  }
  if (pos.length > 1) return (process.stderr.write(`loki receipt verify takes one run id; got ${pos.length}.\n${usage}`), 64);
  const rp = receiptOr(pos[0], 64, 66);
  if (typeof rp === "number") return rp;
  return verifyRunMain(args);
}

export async function runProof(argv: readonly string[]): Promise<number> {
  const sub = argv[0];
  const rest = argv.slice(1);

  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    process.stdout.write(HELP);
    return sub === undefined ? 1 : 0;
  }

  switch (sub) {
    case "list":
      return listProofs(rest.includes("--json"));
    case "show":
      return showProof(rest);
    case "verify":
      return verifyProof(rest);
    case "line":
      return lineProof(rest);
    case "open":
      return openProof(rest[0]);
    case "share":
      return shareProof(rest);
    case "key": {
      // `loki receipt key` is `loki keys export` (engine10/keys_cmd.ts), the one place the public key is printed.
      if (rest[0] === "--help" || rest[0] === "-h") {
        process.stdout.write("Usage: loki receipt key\nPrint the receipt-signing PUBLIC key as a JWK with its kid (same as loki keys export).\nCheck a receipt with it: loki verify --pubkey <file> <receipt|run-id>\n");
        return 0;
      }
      return (await import("../engine10/keys_cmd.ts")).main(["export", ...rest]);
    }
    case "card":
      return cardProof(rest);
    case "badge":
      process.stderr.write("loki receipt badge is removed: its picture came from an outside image host. Use: loki receipt card <run-id>\n");
      return 64;
    case "bundle":
      return bundleProof(rest);
    case "md":
      return mdProof(rest[0]);
    case "files":
      return filesProof(rest);
    default:
      // releases, passport and chain live in the bash CLI; delegate rather than
      // reject so a subcommand that exists never reads "Unknown subcommand".
      return proofFallthroughToBash(sub, rest);
  }
}

// Exit code when the bash CLI never gave one (not found, spawn failed, killed
// by a signal).
function noBashResultCode(sub: string): number {
  // chain is a verifier: no result means could not check (2), never 1 (a stage failed).
  return sub === "chain" ? 2 : 1;
}

// Delegate an unrecognised `loki proof` subcommand to the bash CLI, which owns
// the full surface. Returns the child's exit code so a real failure stays a
// real failure rather than being flattened to 0.
function proofFallthroughToBash(sub: string, rest: string[]): number {
  const here = fileURLToPath(new URL(".", import.meta.url)); // .pathname keeps %20 for a space
  // dist/loki.js sits at loki-ts/dist/, src at loki-ts/src/commands/; walk up
  // until autonomy/loki is found so both layouts resolve.
  let dir = here;
  let bashCli = "";
  for (let i = 0; i < 6; i++) {
    const candidate = `${dir}/../autonomy/loki`.replace(/\/+/g, "/");
    try {
      if (require("node:fs").existsSync(candidate)) { bashCli = candidate; break; }
    } catch { /* fall through to the next parent */ }
    dir = `${dir}/..`;
  }
  if (!bashCli) {
    process.stderr.write(`${RED}Unknown subcommand: ${sub}${NC}\n`);
    process.stderr.write("Run 'loki receipt --help' for usage.\n");
    return noBashResultCode(sub);
  }
  // env is explicit: Bun's spawnSync does not pass on runtime edits to
  // process.env (LOKI_DIR / TARGET_DIR set in-process would be lost).
  const r = spawnSync("bash", [bashCli, "proof", sub, ...rest], {
    stdio: "inherit",
    env: process.env,
  });
  if (typeof r.status === "number") return r.status;
  return noBashResultCode(sub);
}
