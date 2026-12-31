// The two statements signed with the machine's receipt key besides the receipt: a pull request check run outside a GitHub workflow, and a planted run.
// Only the holder of the key vouches for either. docs/STATEMENT-SPEC.md says the fields and the steps.
// New file: features/receipt_dsse.ts holds the receipt and the evidence bundle only, and features/pr_statement.ts the statement a workflow signs.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { PlantedRow } from "../commands/verify_pr_planted.ts";
import type { VerifyPrResult } from "../commands/verify_pr.ts";
import { buildPrStatement, type RunContext } from "../features/pr_statement.ts";
import { ATTEST_FILE, isEnvelope, STATEMENT_TYPE, verifyStatementSig, type DsseEnvelope } from "../features/receipt_dsse.ts";
import { printable, type ExplainRec } from "../util/check_result.ts";
import { canonicalJson, jsonTooDeep, kidOf, repeatedNameProblem } from "../util/receipt_signer.ts";
import { isVerifyRunId } from "../verify/command.ts";
import { getVersion } from "../version.ts";
import { takePubkey } from "./keys_cmd.ts";
import { LABEL_DEFINITION_VERSION } from "./types.ts";

export const PR_KEY_PREDICATE_TYPE = "https://autonomi.dev/loki/pr-check-key/v1";
export const PLANTED_PREDICATE_TYPE = "https://autonomi.dev/loki/planted/v1";
const PR_KEY_SCHEMA = "loki.pr-check-key/1", PLANTED_SCHEMA = "loki.planted/1";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** The pull request check's statement without what only a workflow can state (its provenance and its log). Null when a commit is not known, or the check could not run: there is no label to sign. */
export function keyCheckStatement(res: VerifyPrResult, resultBytes: string): Rec | null {
  if (res.blocked || !res.head || !res.base) return null;
  // Only the repository and the number of the context reach the predicate; the rest of it went into the provenance, which is dropped here.
  const ctx = { repo: res.pr.repo, prNumber: res.pr.number } as RunContext;
  const st = buildPrStatement(res, resultBytes, ctx, "none") as Rec;
  const { provenance: _provenance, log: _log, ...p } = st["predicate"] as Rec;
  const pull_request = res.pr.host === undefined ? p["pull_request"] : { ...(p["pull_request"] as Rec), host: res.pr.host };
  return { ...st, predicateType: PR_KEY_PREDICATE_TYPE, predicate: { ...p, schema: PR_KEY_SCHEMA, pull_request } };
}

export interface PlantedRun {
  repository: string; host: string | null; started_at: string; ended_at: string | null; complete: boolean;
  pull_requests: readonly number[]; not_made: number | null; rows: readonly Omit<PlantedRow, "reason" | "seconds">[];
}

export function plantedStatement(run: PlantedRun): Rec {
  // Named field by field: a whole PlantedRow passed in must not carry its reason text into what is passed on.
  const rows = run.rows.map(({ pr, id, kind, file, lines, wrong, suite, check }) => ({ pr, id, kind, file, lines, wrong, suite, check }));
  const { repository, host, started_at, ended_at, complete, pull_requests, not_made } = run;
  return {
    _type: STATEMENT_TYPE,
    subject: [{ name: `planted:${repository}`, digest: { sha256: sha256(canonicalJson(rows)) } }],
    predicateType: PLANTED_PREDICATE_TYPE,
    predicate: { schema: PLANTED_SCHEMA, loki_version: getVersion(), repository, host, started_at, ended_at, complete, pull_requests, not_made, rows },
  };
}

/** The file read once, when it is an envelope whose payload is one of the two kinds. Anything else is another reader's. */
function ownEnvelope(path: string): { env: DsseEnvelope; text: string; type: string } | null {
  try {
    if (!statSync(path).isFile()) return null;
    const text = readFileSync(path, "utf8"), env = JSON.parse(text) as unknown;
    if (!isEnvelope(env)) return null;
    const st = JSON.parse(Buffer.from(env.payload, "base64").toString("utf8")) as unknown;
    const type = isRec(st) ? st["predicateType"] : undefined;
    return type === PR_KEY_PREDICATE_TYPE || type === PLANTED_PREDICATE_TYPE ? { env, text, type } : null;
  } catch {
    return null;
  }
}

const said = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? printable(String(v)) : v === true ? "yes" : v === false ? "no" : "unknown");

/** How many of `rows` answer yes, with the rows that give no answer said beside it and never counted as no. */
function count(rows: readonly Rec[], ask: (r: Rec) => boolean | null): string {
  const answers = rows.map(ask), unknown = answers.filter((a) => a === null).length;
  if (unknown > 0 && unknown === rows.length) return "unknown";
  return `${answers.filter((a) => a === true).length}${unknown > 0 ? ` (unknown for ${unknown} more)` : ""}`;
}

function plantedLines(p: Rec, rows: readonly Rec[]): string[] {
  const wrong = rows.filter((r) => r["wrong"] === true);
  const wrongSaid = count(rows, (r) => (typeof r["wrong"] === "boolean" ? r["wrong"] : null));
  const of = (ask: (r: Rec) => boolean | null): string => (wrongSaid === "unknown" ? "unknown" : count(wrong, ask));
  // a copy the check did not judge is neither passed nor not passed
  const judged = (r: Rec): boolean => r["check"] === "verified" || r["check"] === "failed" || r["check"] === "unproven";
  return [
    `repository: ${said(p["repository"])}`,
    `host: ${said(p["host"])}`,
    `started: ${said(p["started_at"])}`,
    `ended: ${said(p["ended_at"])}`,
    `complete: ${said(p["complete"])}`,
    `pull requests: ${Array.isArray(p["pull_requests"]) ? p["pull_requests"].map(said).join(", ") : "unknown"}`,
    `copies not made: ${said(p["not_made"])}`,
    `copies judged: ${rows.length}`,
    `wrong: ${wrongSaid}`,
    `  passed by the tests: ${of((r) => (r["suite"] === "pass" ? true : r["suite"] === "fail" ? false : null))}`,
    `  passed by the check: ${of((r) => (judged(r) ? r["check"] === "verified" : null))}`,
    `  not judged: ${of((r) => !judged(r))}`,
  ];
}

/** `loki verify --pubkey KEY FILE` for the two kinds. Null when no argument is a file of either. Exit: 0 it holds and passes, 1 it does not hold,
 *  2 it was not checked, 4 it holds and does not pass. */
export async function checkStatementCmd(args: readonly string[], rec: ExplainRec): Promise<number | null> {
  let found: ReturnType<typeof ownEnvelope> = null, file = "";
  for (let i = 0; i < args.length && found === null; i++) {
    const a = args[i]!;
    if (a === "--pubkey") { i++; continue; }
    // A run id asks for that run, and a run's own two files are always the receipt and its bundle: neither is read as one of these.
    if (a.startsWith("-") || isVerifyRunId(a) || basename(a) === "receipt.json" || basename(a) === ATTEST_FILE) continue;
    if ((found = ownEnvelope(a)) !== null) file = a;
  }
  if (found === null) return null;
  const usage = "Usage: loki verify --pubkey KEY FILE";
  // Any other option asks for a check these statements cannot answer: not checked, never a verdict about the file.
  if (process.env["LOKI_VERIFY_REQUIRE_EXOGENOUS"] === "1") return (process.stderr.write("loki verify: LOKI_VERIFY_REQUIRE_EXOGENOUS asks about a run receipt; this statement was not checked\n"), 2);
  const pk = takePubkey(args.filter((a) => a !== "--allow-unsigned"));
  if (pk.error || !pk.pubkey) return (process.stderr.write(`loki verify: ${pk.error ?? "name the signer's public key: a statement cannot vouch for its own key"}\n${usage}\n`), 2);
  const pub = pk.pubkey, kid = kidOf(pub);
  rec.keyKid = kid;
  const answer = (code: number, verdict: string, lines: readonly string[]): number => {
    rec.verdict = verdict;
    rec.reasons = code === 0 ? [] : [verdict];
    process.stdout.write(`statement: ${file}\nverdict: ${verdict}\n${lines.map((l) => `${l}\n`).join("")}`);
    return code;
  };
  const refuse = (why: string): number => answer(1, "TAMPERED", [`  ${why}`]);
  const twice = repeatedNameProblem(found.text, "the file") ?? repeatedNameProblem(Buffer.from(found.env.payload, "base64").toString("utf8"), "the payload");
  if (twice) return refuse(printable(twice));
  const sc = verifyStatementSig(found.env, (k) => (k === kid ? pub : undefined));
  if (!sc.ok) return sc.unchecked ? answer(2, "UNCHECKED", [`  ${printable(sc.reason)}`]) : refuse(printable(sc.reason));
  rec.signingKid = sc.kid;
  const st = sc.statement, p = st["predicate"], subject = st["subject"];
  if (jsonTooDeep(st)) return answer(2, "UNCHECKED", ["  the payload is nested too deeply to be hashed"]);
  const only = Array.isArray(subject) && subject.length === 1 && isRec(subject[0]) ? subject[0] : null;
  const digest = only && isRec(only["digest"]) ? only["digest"] : null;
  const signed = `signed by: the supplied key (kid ${kid}); only the holder of that key vouches for this`;
  if (found.type === PR_KEY_PREDICATE_TYPE) {
    if (!isRec(p) || p["schema"] !== PR_KEY_SCHEMA) return refuse(`the statement's schema is not ${PR_KEY_SCHEMA}`);
    const head = p["head"], pr = p["pull_request"];
    if (typeof head !== "string" || !/^[0-9a-f]{40,64}$/.test(head) || digest?.["gitCommit"] !== head) return refuse("the subject does not name the commit the statement says it checked");
    const label = typeof p["label"] === "string" ? printable(p["label"]) : "none";
    const lines = [
      `pull request: ${isRec(pr) ? `${pr["host"] === undefined ? "" : `${said(pr["host"])}/`}${said(pr["repository"])}#${said(pr["number"])}` : "unknown"}`,
      `commit: ${head} (base ${said(p["base"])})`,
      signed,
    ];
    if (p["label_definition_version"] !== LABEL_DEFINITION_VERSION) return answer(4, `NOT VERIFIED (the label definition is version ${said(p["label_definition_version"])}, and this Loki knows version ${LABEL_DEFINITION_VERSION})`, lines);
    if (p["label"] === "VERIFIED" && p["limit"] === null) return answer(0, "VERIFIED", lines);
    const limit = p["limit"] === null ? "" : `, limited: ${typeof p["limit"] === "string" ? printable(p["limit"]) : "in a way that cannot be read"}`;
    return answer(4, `NOT VERIFIED (the statement is genuine and its label is ${label}${limit})`, lines);
  }
  if (!isRec(p) || p["schema"] !== PLANTED_SCHEMA) return refuse(`the statement's schema is not ${PLANTED_SCHEMA}`);
  const rows = p["rows"];
  if (!Array.isArray(rows) || !rows.every(isRec)) return refuse("the statement holds no list of rows");
  if (only?.["name"] !== `planted:${String(p["repository"])}` || digest?.["sha256"] !== sha256(canonicalJson(rows))) return refuse("the subject does not match the rows");
  return answer(4, "NOT VERIFIED (a planted run carries no label)", [...plantedLines(p, rows), signed]);
}
