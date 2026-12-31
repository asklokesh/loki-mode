// INTEL-1: export the Seal receipt as an in-toto Statement v1 inside a DSSE envelope, signed with the SAME
// Ed25519 receipt key (the key type DSSE expresses natively: PureEdDSA over the PAE bytes). Reads seal.ts only.
import { createHash, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { jsonTooDeep, kidOf, loadSigningKey, receiptShapeProblem, repeatedNameProblem, signingKeyProblem } from "../util/receipt_signer.ts";
import { maskOutbound } from "../util/redact.ts";
import { CHANGE_EVENT_REQUIRED } from "../engine10/types.ts";
import { readVerdict } from "../util/label_gate.ts";

export const DSSE_PAYLOAD_TYPE = "application/vnd.in-toto+json";
export const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
export const PREDICATE_TYPE = "https://autonomi.dev/loki/receipt/v10";
export interface DsseEnvelope { payloadType: string; payload: string; signatures: { keyid: string; sig: string }[] }
/** DSSE v1 pre-authentication encoding: "DSSEv1" SP len(type) SP type SP len(body) SP body (lengths in bytes, decimal). */
export function pae(payloadType: string, body: Buffer): Buffer {
  const t = Buffer.from(payloadType, "utf8");
  return Buffer.concat([Buffer.from(`DSSEv1 ${t.length} `), t, Buffer.from(` ${body.length} `), body]);
}
/** Statement v1: subject is the commit and tree the receipt covers, predicate is the receipt body unchanged. */
export function buildStatement(receipt: Record<string, unknown>): Record<string, unknown> {
  const head = receipt["head_sha"], tree = receipt["tree"];
  if (typeof head !== "string" || !/^[0-9a-f]{40,64}$/.test(head)) throw new Error("receipt has no head_sha to use as the subject");
  const digest: Record<string, string> = { gitCommit: head };
  if (typeof tree === "string" && /^[0-9a-f]{40,64}$/.test(tree)) digest["gitTree"] = tree;
  return { _type: STATEMENT_TYPE, subject: [{ name: `git+commit:${head}`, digest }], predicateType: PREDICATE_TYPE, predicate: receipt };
}
export function signEnvelope(receipt: Record<string, unknown>, priv: KeyObject, kid: string): DsseEnvelope {
  return signStatement(buildStatement(receipt), priv, kid);
}
/** Any in-toto Statement in a DSSE envelope, signed with the receipt key over PAE. signEnvelope (the receipt) and the C1 attestation both go through here. */
export function signStatement(statement: Record<string, unknown>, priv: KeyObject, kid: string): DsseEnvelope {
  const body = Buffer.from(JSON.stringify(statement), "utf8");
  return {
    payloadType: DSSE_PAYLOAD_TYPE,
    payload: body.toString("base64"),
    signatures: [{ keyid: kid, sig: sign(null, pae(DSSE_PAYLOAD_TYPE, body), priv).toString("base64") }],
  };
}
export const isEnvelope = (x: unknown): x is DsseEnvelope => !!x && typeof x === "object" && typeof (x as DsseEnvelope).payloadType === "string" && typeof (x as DsseEnvelope).payload === "string" && Array.isArray((x as DsseEnvelope).signatures);

export type EnvelopeCheck = { ok: true; receipt: Record<string, unknown>; kid: string } | { ok: false; unchecked?: boolean; reason: string };
/** Checks the signature over PAE (key chosen by keyid; threshold of one: any one good signature verifies; when no signature has a known keyid the result is UNCHECKED, never tried against other keys; a known key with a bad signature is TAMPERED), then the statement shape and subject binding. */
export function verifyEnvelope(env: DsseEnvelope, pubFor: (kid: string) => KeyObject | undefined): EnvelopeCheck {
  const sc = verifyStatementSig(env, pubFor);
  if (!sc.ok) return sc;
  const st = sc.statement, kid = sc.kid;
  if (st["predicateType"] !== PREDICATE_TYPE) return { ok: false, reason: `unexpected predicateType: ${String(st["predicateType"])}` };
  if (jsonTooDeep(st)) return { ok: false, unchecked: true, reason: "DSSE payload cannot be hashed (nested too deeply)" }; // signed but hostile: damaged, not tampered; checked before the receipt hash
  const receipt = st["predicate"] as Record<string, unknown> | undefined;
  if (!receipt || typeof receipt !== "object") return { ok: false, reason: "statement has no predicate" };
  const dig = ((st["subject"] as { digest?: Record<string, unknown> }[] | undefined)?.[0]?.digest) ?? {};
  if (dig["gitCommit"] !== receipt["head_sha"] || (dig["gitTree"] !== undefined && dig["gitTree"] !== receipt["tree"])) return { ok: false, reason: "subject digest does not match the receipt head_sha/tree" };
  return { ok: true, receipt, kid };
}
export type StatementCheck = { ok: true; statement: Record<string, unknown>; kid: string } | { ok: false; unchecked?: boolean; reason: string };
/** The DSSE signature and Statement v1 shape only, for any predicate type: the receipt envelope and the C1 attestation share it. */
export function verifyStatementSig(env: DsseEnvelope, pubFor: (kid: string) => KeyObject | undefined): StatementCheck {
  // N1 (re-review): DSSE defines payloadType, payload and signatures[{keyid, sig}]; anything else sits outside the signature, so it is refused, never
  // shown. Checked here, not in isEnvelope, which dispatches files: an envelope with an extra key still reaches this verifier and is answered here.
  const extra = Object.keys(env).find((k) => k !== "payloadType" && k !== "payload" && k !== "signatures") ?? env.signatures.flatMap((x) => (x && typeof x === "object" ? Object.keys(x) : [])).find((k) => k !== "keyid" && k !== "sig");
  if (extra !== undefined) return { ok: false, reason: `the DSSE envelope holds a key DSSE does not define: ${JSON.stringify(extra)}` };
  if (env.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, reason: `unexpected payloadType: ${env.payloadType}` };
  const body = Buffer.from(env.payload, "base64");
  let unknown = "", kid = "", known = 0;
  for (const s of env.signatures) {
    if (!s || typeof s.keyid !== "string" || typeof s.sig !== "string") continue;
    const pub = pubFor(s.keyid);
    if (!pub) { unknown ||= s.keyid; continue; }
    known++;
    if (verify(null, pae(env.payloadType, body), pub, Buffer.from(s.sig, "base64"))) { kid = s.keyid; break; }
  }
  if (!kid) return unknown && known === 0 ? { ok: false, unchecked: true, reason: `no key for keyid ${unknown} on this machine (use --pubkey FILE)` } : { ok: false, reason: "DSSE signature does not verify" };
  let st: Record<string, unknown>;
  try { st = JSON.parse(body.toString("utf8")); } catch { return { ok: false, reason: "payload is not JSON" }; }
  if (!st || typeof st !== "object" || Array.isArray(st) || st["_type"] !== STATEMENT_TYPE) return { ok: false, reason: "payload is not an in-toto Statement v1" }; // S1: a signed null, array or scalar payload no longer throws
  return { ok: true, statement: st, kid };
}
/** The run outcome of a parsed receipt or DSSE envelope, as the label rule reads it today (a stored VERIFIED with a reviewer finding open reads NOT PROVEN); "UNREADABLE" when it cannot be read. */
export function outcomeOf(j: Record<string, unknown>): string {
  try { return readVerdict(isEnvelope(j) ? (JSON.parse(Buffer.from(j.payload, "base64").toString()) as { predicate: Record<string, unknown> }).predicate : j).verdict; } catch { return "UNREADABLE"; } // the one reader of a stored word (util/label_gate.ts): VERIFIED stands only while no reviewer finding is open
}
/** A receipt found by run id must describe that run: an envelope's predicate.run_id, or a plain receipt's own run_id (seal always writes one), equals the id. */
export function envelopeRunIdProblem(j: Record<string, unknown>, runId: string): string | null {
  if (receiptShapeProblem(j)) return null; // a null, non-object or over-nested file is damaged, not a copy: the verifier's shape gate reports it as could-not-check (2), never TAMPERED
  if (!isEnvelope(j)) {
    if (j["schema"] !== "loki.v10.receipt/1" && j["schema"] !== "loki.v10.group/1") return null; // other kinds fail the verifier's own schema gate
    const own = j["run_id"];
    return own === runId ? null : typeof own === "string" ? `receipt run_id ${JSON.stringify(own)} does not match run id ${JSON.stringify(runId)}: a receipt copied from another run is not proof for this one` : `receipt has no run_id, which seal always writes, so it cannot be bound to run id ${JSON.stringify(runId)}`;
  }
  let id: unknown;
  try { id = (JSON.parse(Buffer.from(j.payload, "base64").toString()) as { predicate?: { run_id?: unknown } }).predicate?.run_id; } catch { return "envelope payload is not readable"; }
  return id === runId ? null : `envelope predicate.run_id ${JSON.stringify(id)} does not match run id ${JSON.stringify(runId)}`;
}
export interface DsseVerifyDeps {
  pubFor: (kid: string) => KeyObject | undefined;
  hash: (receipt: Record<string, unknown>) => string; // the receipt's own receipt_sha256 recomputation, injected so this module never imports seal.ts or verify_cmd.ts
  attest: (jwt: string, hash: string) => { status: "verified" | "tampered" | "unchecked"; reason: string | null };
}
/** A DSSE envelope is VERIFIED only if its signature, the embedded receipt hash and the receipt's own Ed25519 attestation all hold. events.jsonl is not part of the envelope. */
export function verifyDsseReceipt(env: DsseEnvelope, d: DsseVerifyDeps): { verdict: "VERIFIED" | "TAMPERED" | "UNCHECKED"; reasons: string[]; receiptSha256?: string } {
  const c = verifyEnvelope(env, d.pubFor);
  if (!c.ok) return { verdict: c.unchecked ? "UNCHECKED" : "TAMPERED", reasons: [c.reason] };
  const computed = d.hash(c.receipt);
  if (c.receipt["receipt_sha256"] !== computed) return { verdict: "TAMPERED", reasons: [`receipt_sha256 mismatch: recorded ${JSON.stringify(c.receipt["receipt_sha256"])}, computed ${computed}`] };
  const jwt = (c.receipt["verification"] as { jwt?: unknown } | undefined)?.jwt;
  const o = typeof jwt === "string" ? d.attest(jwt, computed) : { status: "tampered" as const, reason: "receipt carries no attestation" };
  if (o.status !== "verified") return { verdict: o.status === "tampered" ? "TAMPERED" : "UNCHECKED", reasons: [o.reason ?? "attestation invalid"] };
  return { verdict: "VERIFIED", reasons: [], receiptSha256: computed };
}
/** run-id path guard: the problem string when the file under a run id is an envelope for another run, else null (unreadable files are left to the verifier). */
export function runIdGuard(receiptPath: string, runId: string): string | null {
  try { return envelopeRunIdProblem(JSON.parse(readFileSync(receiptPath, "utf8")), runId); } catch { return null; }
}
export interface ExportArgs {
  receiptPath: string; runId: string | null; // runId is set only when the receipt was found by run id
  deps: { read?: (p: string) => string };
  verify: (path: string, deps: { read?: (p: string) => string }) => Promise<{ verdict: string }>;
  key: KeyObject | null; kidOf: (pub: KeyObject) => string;
}
/** `loki verify --export-dsse`: reads the receipt ONCE, verifies those bytes (the override is scoped to the top-level path so group sub-receipts read their own files), signs those same bytes.
 *  Prints the envelope and returns the exit code; refusals write only to stderr. Only a verified VERIFIED or ALREADY_SATISFIED receipt is exported. */
export async function exportDsseReceipt(a: ExportArgs): Promise<number> {
  const fail = (rc: number, m: string): number => (process.stderr.write(`loki verify --export-dsse: ${m}\n`), rc);
  const rd = a.deps.read ?? ((p: string) => readFileSync(p, "utf8"));
  let text: string;
  try { text = rd(a.receiptPath); } catch { return fail(2, `receipt not found: ${a.receiptPath}`); }
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(text); } catch { return fail(2, "receipt.json is not valid JSON"); }
  const mismatch = a.runId === null ? null : envelopeRunIdProblem(parsed, a.runId);
  if (mismatch) return fail(1, mismatch);
  if (isEnvelope(parsed)) return fail(1, "the input is already a DSSE envelope; export takes a receipt, not an envelope");
  const r = await a.verify(a.receiptPath, { ...a.deps, read: (p) => (p === a.receiptPath ? text : rd(p)) });
  if (!a.key) return fail(66, signingKeyProblem() ?? "no signing key found (set LOKI_RECEIPT_SIGNING_KEY_FILE)");
  if (r.verdict !== "VERIFIED") return fail(r.verdict === "TAMPERED" ? 1 : 2, `receipt is ${r.verdict}; refusing to export`);
  const outcome = outcomeOf(parsed);
  const why = readVerdict(parsed).why;
  if (outcome !== "VERIFIED" && outcome !== "ALREADY_SATISFIED") return fail(4, `run outcome is ${outcome}${why ? ` (${why})` : ""}, only VERIFIED or ALREADY_SATISFIED receipts are exported; refusing to export`);
  const signer = a.kidOf(createPublicKey(a.key)), rk = (parsed["verification"] as { kid?: unknown } | undefined)?.kid;
  if (rk !== signer) process.stderr.write(`loki verify --export-dsse: note: receipt kid ${String(rk)} differs from the current signing key ${signer}; the envelope keyid is the current key (the retired private key is not available), the receipt attestation stays under the receipt kid\n`);
  try { process.stdout.write(`${JSON.stringify(signEnvelope(parsed, a.key, signer))}\n`); return 0; } catch (e) { return fail(2, (e as Error).message); }
}

// ---- C1 attestation bundle. One in-toto Statement v1 per change (spec/v1 statement, resource_descriptor and digest_set of
// github.com/in-toto/attestation, latest release v1.2.0), in a DSSE envelope signed with the receipt key through signStatement. The subject is the
// commit (gitCommit, gitTree) and the diff (sha256). The predicate type is Loki's own and claims no SLSA provenance conformance. Its predicate
// references by sha256 the signed receipt, the signed prefix of the event log, the AI-BOM, and lists the checks, the review, the policy decisions
// and approvals inside the signed log, the change id and the control-mapping rows (data/control-mapping.json) whose evidence is present.
// Digests, names, results and ids only: no reason or inputs text, task, prompt, environment value or source code is copied in.
// Written at seal only with LOKI_ATTEST=1 (contrib/index.ts) and after the fact by `loki proof bundle --attest` (util/receipt_bundle.ts).
export const ATTEST_FILE = "attestation.dsse.json";
export const ATTEST_PREDICATE_TYPE = "https://autonomi.dev/loki/attestation/v1";
export const ATTEST_AI_BOM = "ai-bom.cdx.json"; // contrib/ai_bom.ts AI_BOM_FILE: core never imports contrib/, so receipt-roundtrip C1 checks the two are equal
type Rec = Record<string, unknown>;
interface MappingRow { id: string; framework: string; control: string; controlText: string; evidence: string[]; supports: string; doesNotShow: string }
export interface ControlMapping { schema: string; statement: string; crossReferenceNote?: string; frameworks: { id: string; name: string; status: string; source: string; reason?: string }[]; rows: MappingRow[] }
export const MAPPING_FILE = "control-mapping.json";
/** Where the mapping is shipped and how its digest is made, as the bundle states it (S4): an auditor reproduces the digest with this command. */
export const MAPPING_SHIPPED_AS = "loki-ts/data/control-mapping.json";
export const MAPPING_DIGEST_OF = "sha256 of the file's bytes as shipped: shasum -a 256 loki-ts/data/control-mapping.json";
export type LoadedMapping = { mapping: ControlMapping; sha256: string } | { error: string };
/** The mapping file and the sha256 of its bytes, or why not. Read on first use only (N2): with LOKI_ATTEST unset nothing reads it, so a source tree
 *  missing the file breaks no command. */
export function readControlMapping(path: string): LoadedMapping {
  let bytes: Buffer;
  try { bytes = readFileSync(path); } catch (e) { return { error: `${MAPPING_FILE} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})` }; }
  try {
    const m = JSON.parse(bytes.toString("utf8")) as ControlMapping;
    if (!m || typeof m.schema !== "string" || typeof m.statement !== "string" || !Array.isArray(m.frameworks) || !Array.isArray(m.rows)) return { error: `${MAPPING_FILE} is not a control mapping` };
    return { mapping: m, sha256: sha256Hex(bytes) };
  } catch { return { error: `${MAPPING_FILE} is not valid JSON` }; }
}
// The same candidates as council/finding_schema.ts SCHEMA_DATA_DIR_CANDIDATES (src, dist, the Control Plane bundle); that module reads its own schema
// when imported, so it is not imported here.
const DATA_DIR_CANDIDATES: readonly (readonly string[])[] = [["..", "..", "data"], ["..", "data"], ["..", "..", "..", "loki-ts", "data"]];
let mappingCache: LoadedMapping | null = null;
export function loadControlMapping(): LoadedMapping {
  if (mappingCache) return mappingCache;
  const here = dirname(fileURLToPath(import.meta.url));
  const path = DATA_DIR_CANDIDATES.map((rel) => resolve(here, ...rel, MAPPING_FILE)).find((p) => existsSync(p));
  mappingCache = path ? readControlMapping(path) : { error: `${MAPPING_FILE} is not shipped next to this Loki` };
  return mappingCache;
}
/** The only framework status that may contribute rows. "source not read" (and any other or unknown status) contributes none: fail closed. */
export const MAPPED = "mapped";
const sha256Hex = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const HEX = /^[0-9a-f]{40,64}$/;
const isRec = (x: unknown): x is Rec => !!x && typeof x === "object" && !Array.isArray(x);
/** An id-like value (run id, change id, action, decision, approver, result) or null: never free text. */
const idOf = (x: unknown): string | null => (typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/.test(x) ? x : null);
/** A check name or review wording: printable, short, no control characters; anything else is withheld. */
const nameOf = (x: unknown): string | null => (typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._:@/+()[\]=,#-]{0,199}$/.test(x) ? x : x == null ? null : "(withheld)");
const HOME_PATH = /\/(?:Users|home)\/[^/\s"']+/g;
/** A Loki version as VERSION holds it (MAJOR.MINOR.PATCH, scripts/npm-dist-tags.sh), with an optional pre-release tag: the only generator.version
 *  a bundle may carry (re-review M2). getVersion() reads "unknown" when VERSION cannot be read; that Loki writes no bundle. */
export const PLAIN_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,63})?$/;
/** A key id is an RFC 7638 thumbprint in base64url (receipt_signer kidOf): it may start with "-" or "_", which idOf refuses. */
const kidOfJwt = (x: unknown): string | null => (typeof x === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(x) ? x : null);
const jwtKid = (jwt: unknown): string | null => { try { return typeof jwt === "string" ? kidOfJwt((JSON.parse(Buffer.from(jwt.split(".")[0]!, "base64url").toString()) as Rec)["kid"]) : null; } catch { return null; } };
const prefixDigest = (lines: readonly string[], n: number): string => sha256Hex(n > 0 ? lines.slice(0, n).join("\n") + "\n" : "");
/** Index of the first log.sealed that is not a checkpoint (the line before it is not receipt.sealed), or -1. */
const firstEndSeal = (ev: readonly (Rec | null)[]): number => ev.findIndex((e, k) => e?.["type"] === "log.sealed" && ev[k - 1]?.["type"] !== "receipt.sealed");
/** The change event types (engine10/types.ts, the one definition): any of them after a bundle's signed prefix is listed, never counted. */
const CHANGE_TYPES: readonly string[] = Object.keys(CHANGE_EVENT_REQUIRED);
/** The first end seal's index when the receipt carries log_seal, the seal sits at or after the receipt-bound prefix and hashes the lines before it
 *  (the receipt verifier checks its signature with every log.sealed in the chain), else null. */
function endSealAt(r: Rec, lines: readonly string[], ev: readonly (Rec | null)[], nR: number): number | null {
  if (r["log_seal"] !== true) return null;
  const end = firstEndSeal(ev), ls = end > 0 ? ev[end] : null;
  return ls && end >= nR && isRec(ls["data"]) && ls["data"]["events_sha256"] === prefixDigest(lines, end) ? end : null;
}
/** The number of leading lines of the log that hash to `bound` (the receipt's events_sha256), the same walk checkEventLog makes; null when none does. */
function boundPrefix(lines: readonly string[], bound: string): number | null {
  const h = createHash("sha256");
  for (let i = 0; i < lines.length; i++) { if (h.copy().digest("hex") === bound) return i; h.update(lines[i] + "\n"); }
  return h.digest("hex") === bound ? lines.length : null;
}
export type AttestBuild = { ok: true; statement: Rec; kid: string } | { ok: false; error: string };
/** The attestation Statement for the sealed run in runDir. mode "seal" binds the prefix the signed receipt hashes (events_sha256): the hook runs before
 *  the supervisor writes log.sealed, and a log that already holds its end seal is refused. mode "export" binds the longer prefix the first signed end
 *  seal covers when the receipt has one (log_seal true) and the log seen reaches past it, so decisions recorded after the seal and before
 *  run.completed count too. The binding is a function of the files and linesSeen only: verify rebuilds it the same way and never reads it from the
 *  bundle (re-review M1). Pure read of the run dir; never writes. */
export interface BuildOpts { mapping?: LoadedMapping; linesSeen?: number }
export function buildAttestation(runDir: string, mode: "seal" | "export", version: string, opts: BuildOpts = {}): AttestBuild {
  try { return buildAttestationInner(runDir, mode, version, opts); } catch (e) { return { ok: false, error: e instanceof Error ? e.message.split("\n")[0]! : "error" }; }
}
/** A file the bundle references: its bytes, or why not (missing, not a regular file, unreadable), naming it. */
function readRef(path: string, label: string): { bytes: Buffer } | { missing: string } | { unreadable: string } {
  let st;
  try { st = statSync(path); } catch { return { missing: `${label}, which it references, is missing` }; }
  if (!st.isFile()) return { missing: `${label} is not a regular file` };
  try { return { bytes: readFileSync(path) }; } catch (e) { return { unreadable: `${label} cannot be read (${(e as NodeJS.ErrnoException).code ?? "error"})` }; }
}
function buildAttestationInner(runDir: string, mode: "seal" | "export", version: string, opts: BuildOpts): AttestBuild {
  // S6: every copied name and id goes through the secret patterns (util/redact.ts maskOutbound) and a home-path mask; a value they change is kept
  // in its redacted form and counted. Approver identities (a login, an email) are not secrets and are copied as recorded.
  let redacted = 0;
  const mask = (v: string | null): string | null => { if (v === null || v === "(withheld)") return v; const m = maskOutbound(v).replace(HOME_PATH, "~"); if (m !== v) redacted++; return m; };
  const id = (x: unknown): string | null => mask(idOf(x)), name = (x: unknown): string | null => mask(nameOf(x));
  const loaded = opts.mapping ?? loadControlMapping();
  if ("error" in loaded) return { ok: false, error: loaded.error };
  const mapping = loaded.mapping;
  const bad = (error: string): AttestBuild => ({ ok: false, error });
  if (!PLAIN_VERSION.test(version)) return bad(`this Loki's version ${JSON.stringify(version.slice(0, 64))} is not a plain version string, so a bundle it signed could never verify`);
  let rbytes: Buffer, raw: string;
  try { rbytes = readFileSync(join(runDir, "receipt.json")); } catch { return bad("receipt.json is missing"); }
  let r: unknown;
  try { r = JSON.parse(rbytes.toString("utf8")); } catch { return bad("receipt.json is not valid JSON"); }
  if (!isRec(r) || isEnvelope(r) || r["schema"] !== "loki.v10.receipt/1") return bad("receipt.json is not a loki.v10.receipt/1 receipt");
  const head = r["head_sha"], tree = r["tree"], diff = r["diff_sha256"], rsha = r["receipt_sha256"], bound = r["events_sha256"];
  if (typeof head !== "string" || !HEX.test(head)) return bad("the receipt has no head_sha to use as the subject");
  if (typeof rsha !== "string" || !/^[0-9a-f]{64}$/.test(rsha) || typeof bound !== "string" || !/^[0-9a-f]{64}$/.test(bound)) return bad("the receipt has no receipt_sha256 or events_sha256");
  const kid = jwtKid((r["verification"] as Rec | undefined)?.["jwt"]);
  if (!kid) return bad("the receipt is unsigned; an attestation is built only over a signed receipt");
  try { raw = readFileSync(join(runDir, "events.jsonl"), "utf8"); } catch { return bad("events.jsonl is missing"); }
  const lines = raw.split("\n").filter((l) => l.trim() !== "");
  let n = boundPrefix(lines, bound), digest = bound, boundBy = "receipt.events_sha256";
  if (n === null) return bad("events.jsonl holds no prefix that hashes to the receipt's events_sha256");
  const ev = lines.map((l): Rec | null => { try { const x: unknown = JSON.parse(l); return isRec(x) ? x : null; } catch { return null; } });
  // The log is append-only, so an event recorded at build time stays at its seq; lines appended after the build are not part of this bundle.
  const seen = opts.linesSeen === undefined ? lines.length : opts.linesSeen;
  if (!Number.isInteger(seen) || seen < 0 || seen > lines.length) return bad(`events.jsonl holds ${lines.length} lines, fewer than the ${seen} the bundle saw`);
  // 7a: the first end seal (a log.sealed not right after receipt.sealed), as the Control Plane counts the signed log (integrity.ts sealedPrefix).
  const end = endSealAt(r, lines, ev, n);
  if (end !== null && seen > end) {
    if (mode === "seal") return bad("events.jsonl already holds the run's end seal; a bundle over it is built after the fact (loki proof bundle --attest)");
    n = end; digest = prefixDigest(lines, end); boundBy = "log.sealed";
  }
  if (seen < n) return bad(`events.jsonl holds ${lines.length} lines, fewer than the ${seen} the bundle saw`);
  if (ev.slice(0, n).some((e) => e === null)) return bad("the signed prefix of events.jsonl holds a line that is not a JSON object");
  let changeId: string | null = null;
  const decisions: Rec[] = [], approvals: Rec[] = [], unsigned: Rec[] = [];
  for (let i = 0; i < seen; i++) {
    const e = ev[i], t = e?.["type"], d = isRec(e?.["data"]) ? (e!["data"] as Rec) : {};
    if (i < n && t === "run.started" && changeId === null) changeId = id(d["change_id"]);
    if (i >= n) { if (typeof t === "string" && CHANGE_TYPES.includes(t)) unsigned.push({ seq: i, type: t }); continue; } // lesson 5: outside the signed prefix it is listed, never counted
    if (t !== "policy.decided" && t !== "approval.recorded") continue;
    const line = { seq: i, lineSha256: sha256Hex(lines[i]!), changeId: id(d["change_id"]), action: id(d["action"]), decision: id(d["decision"]) };
    if (t === "policy.decided") decisions.push({ ...line, policyRevision: id(d["policy_revision"]) });
    else approvals.push({ ...line, approver: id(d["approver"]), via: id(d["via"]) });
  }
  const bomPath = join(runDir, ATTEST_AI_BOM);
  const bomRef = existsSync(bomPath) ? readRef(bomPath, ATTEST_AI_BOM) : null;
  if (bomRef && !("bytes" in bomRef)) return bad("missing" in bomRef ? bomRef.missing : bomRef.unreadable);
  const aiBom = bomRef ? { name: ATTEST_AI_BOM, digest: { sha256: sha256Hex(bomRef.bytes) }, mediaType: "application/vnd.cyclonedx+json" } : null;
  const checks = (Array.isArray(r["checks"]) ? (r["checks"] as unknown[]) : []).map((c) => (isRec(c) ? { name: name(c["name"]), result: id(c["result"]), provenance: id(c["provenance"]) } : { name: null, result: null, provenance: null }));
  const rv = isRec(r["review"]) ? r["review"] : null, ran = typeof rv?.["ran"] === "string" ? (rv["ran"] as string) : null;
  const review = rv && ran && ran !== "none" && rv["level"] !== "not_run" ? { ran: name(ran), level: id(rv["level"]), findings: Array.isArray(rv["findings"]) ? rv["findings"].length : 0 } : null;
  const present = new Set(["signedReceipt", "eventLog"]);
  if (checks.some((c) => c.result === "pass" || c.result === "fail")) present.add("checks"); // a not_run check is no testing evidence
  if (review) present.add("codeReview");
  if (aiBom) present.add("aiBom");
  if (decisions.length > 0) present.add("policyDecisions");
  if (approvals.length > 0) present.add("approvals");
  const mappedIds = new Set(mapping.frameworks.filter((f) => f.status === MAPPED).map((f) => f.id));
  const rows = mapping.rows.filter((row) => mappedIds.has(row.framework) && row.evidence.every((k) => present.has(k)));
  const subject: Rec[] = [{ name: `git+commit:${head}`, digest: { gitCommit: head, ...(typeof tree === "string" && HEX.test(tree) ? { gitTree: tree } : {}) } }];
  if (typeof diff === "string" && /^[0-9a-f]{64}$/.test(diff)) subject.push({ name: "diff", digest: { sha256: diff } });
  const predicate = {
    runId: id(r["run_id"]), changeId, verdict: id(r["verdict"]), baseSha: typeof r["base_sha"] === "string" && HEX.test(r["base_sha"]) ? r["base_sha"] : null,
    receipt: { name: "receipt.json", digest: { sha256: sha256Hex(rbytes) }, annotations: { receiptSha256: rsha, kid } },
    eventLog: { name: `events.jsonl#lines=1-${n}`, digest: { sha256: digest }, annotations: { lines: n, linesSeen: seen, boundBy, digestOf: "sha256 of lines 1 to N of events.jsonl, each with its newline; not the whole file, which may grow after the seal" } }, // S7: in-toto defines digest as of the resource, so the resource named is the prefix
    aiBom, checks, review, policyDecisions: decisions, approvals, unsignedChangeEvents: unsigned, redacted,
    evidence: [...present].sort(),
    controls: {
      statement: mapping.statement,
      mapping: { name: MAPPING_SHIPPED_AS, schema: mapping.schema, digest: { sha256: loaded.sha256 }, annotations: { digestOf: MAPPING_DIGEST_OF } },
      frameworks: mapping.frameworks.map((f) => ({ id: f.id, name: f.name, source: f.source, status: f.status, ...(f.reason ? { reason: f.reason } : {}) })),
      rows: rows.map((x) => ({ id: x.id, framework: x.framework, control: x.control, controlText: x.controlText, evidence: x.evidence, supports: x.supports, doesNotShow: x.doesNotShow })), // NIST's own cross-references stay in the mapping file only
    },
    generator: { name: "loki-mode", version },
  };
  return { ok: true, kid, statement: { _type: STATEMENT_TYPE, subject, predicateType: ATTEST_PREDICATE_TYPE, predicate } };
}
/** The seal-time writer (contrib/index.ts, LOKI_ATTEST=1). Never throws and never changes the run: any failure is one stderr line and no file. */
export function writeAttestation(runDir: string, version: string, err: (m: string) => void = (m) => { process.stderr.write(m); }): boolean {
  try {
    const key = loadSigningKey(false);
    if (!key) { err("evidence bundle skipped: no receipt signing key on this machine\n"); return false; }
    const b = buildAttestation(runDir, "seal", version);
    if (!b.ok) { err(`evidence bundle skipped: ${b.error}\n`); return false; }
    const kid = kidOf(createPublicKey(key));
    if (kid !== b.kid) { err(`evidence bundle skipped: the receipt is signed by key ${b.kid}, the signing key here is ${kid}\n`); return false; }
    const path = join(runDir, ATTEST_FILE), tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(signStatement(b.statement, key, kid))}\n`);
    renameSync(tmp, path);
    return true;
  } catch (e) {
    err(`evidence bundle skipped: ${e instanceof Error ? e.message.split("\n")[0] : "error"}\n`);
    return false;
  }
}
/** True when the file at path is a DSSE envelope carrying a Loki attestation (dispatch for `loki verify FILE`); false for anything else, unreadable included. */
export function isAttestationFile(path: string): boolean {
  try { const j: unknown = JSON.parse(readFileSync(path, "utf8")); return isEnvelope(j) && (JSON.parse(Buffer.from(j.payload, "base64").toString("utf8")) as Rec)["predicateType"] === ATTEST_PREDICATE_TYPE; } catch { return false; }
}
/** "; no rows for <names> (source not read)" for every framework the bundle lists as not mapped; empty when there is none. */
const notRead = (fws: unknown[]): string => { const n = fws.filter((f) => isRec(f) && f["status"] !== MAPPED).map((f) => `${String((f as Rec)["name"])} (${String((f as Rec)["status"])})`); return n.length ? `; no rows, no coverage implied: ${n.join(", ")}` : ""; };
export interface AttestVerifyDeps {
  pubFor: (kid: string) => KeyObject | undefined;
  verifyReceipt: (path: string) => Promise<{ verdict: string; reasons: string[] }>; // verify_cmd.ts verifyReceipt, injected so this module never imports it
}
export type AttestVerdict = { verdict: "VERIFIED" | "TAMPERED" | "UNCHECKED"; reasons: string[]; summary?: string };
/** M1: every predicate key. All but controls and generator are rebuilt from the files and must be equal; controls must equal this verifier's own mapping
 *  when the bundle names the same mapping digest, else they are not checked and the verdict is UNCHECKED; generator is checked for shape (it is the signer's
 *  own version, which no verifier can rebuild). Any other key is refused. */
export const PREDICATE_KEYS = ["runId", "changeId", "verdict", "baseSha", "receipt", "eventLog", "aiBom", "checks", "review", "policyDecisions", "approvals", "unsignedChangeEvents", "redacted", "evidence", "controls", "generator"] as const;
const REBUILT = PREDICATE_KEYS.filter((k) => k !== "controls" && k !== "generator");
const STATEMENT_KEYS = ["_type", "subject", "predicateType", "predicate"];
/** Verifies an attestation and every file it names beside it. Fails closed: an unreadable, missing or altered file, a different signer, or a claim
 *  the files do not back is TAMPERED with the reason; an unknown signing key or a receipt that cannot be checked is UNCHECKED. */
export async function verifyAttestation(path: string, d: AttestVerifyDeps): Promise<AttestVerdict> {
  try { return await verifyAttestationInner(path, d); } catch (e) { return { verdict: "UNCHECKED", reasons: [`evidence bundle: could not be checked: ${e instanceof Error ? e.message.split("\n")[0] : "error"}`] }; } // S1: never a stack trace
}
async function verifyAttestationInner(path: string, d: AttestVerifyDeps): Promise<AttestVerdict> {
  const T = (m: string): AttestVerdict => ({ verdict: "TAMPERED", reasons: [`evidence bundle: ${m}`] });
  const U = (m: string): AttestVerdict => ({ verdict: "UNCHECKED", reasons: [`evidence bundle: ${m}`] });
  const self = readRef(path, path);
  if ("missing" in self) return U(existsSync(path) ? `${path} is not a regular file` : `not found: ${path}`);
  if ("unreadable" in self) return U(self.unreadable);
  let env: unknown;
  try { env = JSON.parse(self.bytes.toString("utf8")); } catch { return T("the file is not valid JSON"); }
  const twice = repeatedNameProblem(self.bytes.toString("utf8"), "the file"); if (twice) return T(twice);
  if (!isEnvelope(env)) return T("the file is not a DSSE envelope");
  const sc = verifyStatementSig(env, d.pubFor);
  if (!sc.ok) return sc.unchecked ? { verdict: "UNCHECKED", reasons: [`evidence bundle: ${sc.reason}`] } : T(sc.reason);
  const st = sc.statement;
  if (st["predicateType"] !== ATTEST_PREDICATE_TYPE) return T(`unexpected predicateType: ${String(st["predicateType"])}`);
  if (jsonTooDeep(st)) return { verdict: "UNCHECKED", reasons: ["evidence bundle: payload cannot be read (nested too deeply)"] };
  const extraTop = Object.keys(st).find((k) => !STATEMENT_KEYS.includes(k));
  if (extraTop !== undefined) return T(`unknown statement key ${JSON.stringify(extraTop)}`);
  const p = st["predicate"];
  if (!isRec(p)) return T("the statement has no usable predicate");
  const extra = Object.keys(p).find((k) => !(PREDICATE_KEYS as readonly string[]).includes(k));
  if (extra !== undefined) return T(`unknown predicate key ${extra}`);
  const absentKey = PREDICATE_KEYS.find((k) => !(k in p));
  if (absentKey !== undefined) return T(`the predicate has no ${absentKey}`);
  if (!isRec(p["receipt"]) || !isRec(p["eventLog"]) || !isRec(p["controls"])) return T("the statement has no usable predicate");
  const pr = p["receipt"] as Rec, pe = p["eventLog"] as Rec, pb = p["aiBom"];
  // The files are fixed names beside the attestation, never paths taken from the statement.
  if (pr["name"] !== "receipt.json" || typeof pe["name"] !== "string" || !/^events\.jsonl#lines=1-\d+$/.test(pe["name"]) || (pb !== null && (!isRec(pb) || pb["name"] !== ATTEST_AI_BOM))) return T("it names a file other than receipt.json, events.jsonl and ai-bom.cdx.json");
  const dir = dirname(path), rp = join(dir, "receipt.json"), ep = join(dir, "events.jsonl"), bp = join(dir, ATTEST_AI_BOM);
  const want = (x: Rec): unknown => (isRec(x["digest"]) ? x["digest"]["sha256"] : undefined);
  const fail = (x: { missing: string } | { unreadable: string }): AttestVerdict => ("missing" in x ? T(x.missing) : U(x.unreadable));
  const rref = readRef(rp, "receipt.json");
  if (!("bytes" in rref)) return fail(rref);
  const rsha = sha256Hex(rref.bytes);
  if (want(pr) !== rsha) return T(`receipt.json changed after the bundle was signed: attested sha256 ${String(want(pr))}, on disk ${rsha}`);
  const eref = readRef(ep, "events.jsonl");
  if (!("bytes" in eref)) return fail(eref);
  if (isRec(pb)) {
    const bref = readRef(bp, ATTEST_AI_BOM);
    if (!("bytes" in bref)) return fail(bref);
    const bsha = sha256Hex(bref.bytes);
    if (want(pb) !== bsha) return T(`${ATTEST_AI_BOM} changed after the bundle was signed: attested sha256 ${String(want(pb))}, on disk ${bsha}`);
  }
  const rv = await d.verifyReceipt(rp); // signature, events_sha256 binding, the signed log.sealed chain, run id: the receipt verifier, not a second copy of it
  if (rv.verdict !== "VERIFIED") return { verdict: rv.verdict === "TAMPERED" ? "TAMPERED" : "UNCHECKED", reasons: [`evidence bundle: the receipt beside it is ${rv.verdict}${rv.reasons.length ? `: ${rv.reasons.join("; ")}` : ""}`] };
  let r: Rec;
  try { r = JSON.parse(rref.bytes.toString("utf8")) as Rec; } catch { return T("receipt.json is not valid JSON"); }
  const rkid = jwtKid((r["verification"] as Rec | undefined)?.["jwt"]);
  if (rkid !== sc.kid) return T(`it is signed by key ${sc.kid}, the receipt by key ${String(rkid)}`);
  // M1 (re-review): the binding, the prefix and the listed events are never read from the bundle. Only linesSeen (how much of the log the bundle saw)
  // is taken from it, bounded by the file; the rebuild derives the binding from it and the files, and what lies past it is counted from disk below.
  const ann = isRec(pe["annotations"]) ? pe["annotations"] : {}, seenAt = ann["linesSeen"];
  const lines = eref.bytes.toString("utf8").split("\n").filter((l) => l.trim() !== "");
  if (typeof seenAt !== "number" || !Number.isInteger(seenAt) || seenAt < 0 || seenAt > lines.length) return T("events.jsonl is shorter than the log the bundle saw");
  const lm = loadControlMapping(); // without its own mapping this verifier still rebuilds and checks the evidence; the controls are then UNCHECKED below
  const re = buildAttestation(dir, "export", "0.0.0", { linesSeen: seenAt, mapping: "error" in lm ? { mapping: { schema: "", statement: "", frameworks: [], rows: [] }, sha256: "" } : lm });
  if (!re.ok) return T(`it cannot be rebuilt from the files beside it: ${re.error}`);
  const q = re.statement["predicate"] as Rec, qa = (q["eventLog"] as Rec)["annotations"] as Rec, n = qa["lines"] as number, boundBy = qa["boundBy"] as string;
  if (ann["boundBy"] !== boundBy) return T(`its eventLog.annotations.boundBy ${JSON.stringify(ann["boundBy"])} is not the binding the files show (${JSON.stringify(boundBy)})`);
  if (JSON.stringify(st["subject"]) !== JSON.stringify(re.statement["subject"])) return T("its subject (commit, tree, diff) does not match the receipt");
  for (const k of REBUILT) if (JSON.stringify(p[k]) !== JSON.stringify(q[k])) return T(`its ${k} does not match what the files beside it show`);
  const g = p["generator"];
  if (!isRec(g) || Object.keys(g).sort().join(",") !== "name,version" || g["name"] !== "loki-mode") return T("its generator is not { name: loki-mode, version }");
  // M2: no verifier can rebuild the signer's version, so its shape is enforced. A bundle over the receipt-bound prefix is written at seal or by a later
  // Loki (proof bundle --attest after an upgrade), so it names the loki_version the signed receipt records (seal.ts writes it) or a later one, never an
  // earlier one; any other bundle is reported as made by the Loki it names.
  const gv = g["version"], rlv = r["loki_version"];
  if (typeof gv !== "string" || !PLAIN_VERSION.test(gv)) return T(`its generator.version ${JSON.stringify(gv)} is not a plain version string`);
  const sealedBy = boundBy === "receipt.events_sha256" && typeof rlv === "string" ? rlv : null;
  if (sealedBy !== null && gv !== sealedBy && !(PLAIN_VERSION.test(sealedBy) && Bun.semver.order(gv, sealedBy) > 0)) return T(`its generator.version ${JSON.stringify(gv)} is not the loki_version ${JSON.stringify(sealedBy)} the signed receipt records, or a later one`);
  const madeBy = `made by Loki ${gv}${sealedBy === null ? "" : gv === sealedBy ? ", the version the signed receipt records" : `, later than the ${sealedBy} the signed receipt records`}`;
  const pc = p["controls"] as Rec, qc = q["controls"] as Rec, fws = Array.isArray(pc["frameworks"]) ? (pc["frameworks"] as unknown[]) : [], rows = Array.isArray(pc["rows"]) ? (pc["rows"] as unknown[]) : [];
  const theirs = isRec(pc["mapping"]) && isRec(pc["mapping"]["digest"]) ? pc["mapping"]["digest"]["sha256"] : undefined, ours = ((qc["mapping"] as Rec)["digest"] as Rec)["sha256"];
  if (theirs !== ours) return { verdict: "UNCHECKED", reasons: [`evidence bundle: the evidence checks passed (receipt, event log${isRec(pb) ? ", AI-BOM" : ""}), but its control mapping (${typeof theirs === "string" ? `sha256 ${theirs}` : "no digest"}) is unknown to this verifier (this Loki's is sha256 ${String(ours)}), so its control rows were not checked`.replace(/\(this Loki's is sha256 \)/, `(this verifier has no control mapping: ${"error" in lm ? lm.error : ""})`)] };
  for (const k of [...new Set([...Object.keys(pc), ...Object.keys(qc)])]) if (JSON.stringify(pc[k]) !== JSON.stringify(qc[k])) return T(`its controls.${k} does not match this verifier's control mapping`);
  // Lead ruling on M1: what the line says about decisions, approvals and change events is computed from the disk under the strongest signed prefix
  // verify itself validates (the first valid end seal when one exists, else the receipt-bound prefix), never from the bundle; the bundle is only checked
  // for consistency with it above. An auditor reading the line never sees fewer signed decisions than the log holds.
  const evs = lines.map((l): Rec | null => { try { const x: unknown = JSON.parse(l); return isRec(x) ? x : null; } catch { return null; } });
  const isChange = (e: Rec | null): boolean => typeof e?.["type"] === "string" && CHANGE_TYPES.includes(e["type"] as string);
  const nR = boundPrefix(lines, String(r["events_sha256"])), end = nR === null ? null : endSealAt(r, lines, evs, nR);
  const strong = Math.max(n, end ?? nR ?? n), strongBy = end !== null && end >= n ? "log.sealed" : "receipt.events_sha256";
  const onDisk = (t: string): number => evs.slice(0, strong).filter((e) => e?.["type"] === t).length;
  const dd = onDisk("policy.decided"), da = onDisk("approval.recorded");
  const nd = (q["policyDecisions"] as unknown[]).length, na = (q["approvals"] as unknown[]).length;
  const later = dd > nd || da > na ? `; ${dd - nd} decision(s) and ${da - na} approval(s) entered the signed log after this bundle was written, not counted by it` : "";
  // M3 (named limit): seal.ts takes events_sha256 before the sealed hook writes the AI-BOM and no event records it, so nothing signed shows one existed.
  const absent = [q["aiBom"] === null ? "no AI-BOM (cannot be told apart from one removed after sealing)" : "", q["review"] === null ? "no review" : "", (q["evidence"] as string[]).includes("checks") ? "" : "no executed check", dd === 0 ? "0 policy decisions" : "", da === 0 ? "0 approvals" : ""].filter(Boolean);
  // S5: what is missing is said every time. M1: what lies past the bundle's prefix is counted from the file on disk now: the change events it listed
  // (equal to disk, checked above) and those appended after it was written.
  const nu = (q["unsignedChangeEvents"] as unknown[]).length, more = evs.slice(seenAt).filter(isChange).length;
  return { verdict: "VERIFIED", reasons: [], summary: `evidence bundle: VERIFIED (kid ${sc.kid}, ${madeBy}); receipt, event log (${n} lines, bound by ${boundBy})${isRec(pb) ? ", AI-BOM" : ""} digests match; ${dd} policy decision(s) and ${da} approval(s) in the signed log on disk (lines 1-${strong}, bound by ${strongBy})${later}; ${rows.length} control row(s); absent: ${absent.length ? absent.join(", ") : "nothing"}; ${nu} change event(s) after its signed prefix listed, not counted; ${more} more since the bundle was written, not counted${notRead(fws)}` };
}
