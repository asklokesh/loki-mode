// Whether an ingested event log is intact, run on every rebuild of a run's row. Pure: no db. The Hub holds a run's events and never its receipt.json, so it
// reads the parts of `loki verify` that need only the log, through the engine's own functions: the seal chain (util/seal_drift.ts verifyLogSeals), what may be
// resumed (util/run_outputs.ts isResumableDone) and the keys (util/receipt_signer.ts). TAMPERED means positive evidence of forgery, loss or edit. The engine
// redacts before it hashes, so a log whose bytes no longer match its seal is TAMPERED, one rewritten by redaction included.
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { DEFECT_TODO } from "../../../../loki-ts/src/engine10/hold_labels.ts";
import { currentLabel, type EventEnvelope } from "../../../../loki-ts/src/engine10/types.ts";
import { kidOf, loadSigningKey, signingKeyProblem } from "../../../../loki-ts/src/util/receipt_signer.ts";
import { isCancelDone, isResumableDone } from "../../../../loki-ts/src/util/run_outputs.ts";
import { answeredBlockedBetween, isAnsweredResume, verifyLogSeals } from "../../../../loki-ts/src/util/seal_drift.ts";

export interface RunIntegrity {
  /** Positive evidence of forgery, loss or edit. Always shown as TAMPERED. */
  tampered: boolean;
  /** A VERIFIED claim backed by a signed receipt.sealed and a sealing line, with a log that could be checked. False means unattested (shown UNVERIFIED). */
  attested: boolean;
  /** The sealing line's signature was verified against a configured public key. False: shape and hash chain only. */
  sig_checked: boolean;
  reasons: string[];
}
export type KeyResolver = ((kid: string) => KeyObject | undefined) & { configured?: boolean; strict?: boolean; reason?: string; fingerprint?: string };

/** Counted in every row's fingerprint: raise it when a rule below changes, and the next start judges every stored run again (runs.ts recomputeLegacy). */
const RULES = 2;
/** Outcomes that claim success: each needs a signed seal, exactly like VERIFIED. */
export const SUCCESS_VERDICTS: ReadonlySet<string> = new Set(["VERIFIED", "ALREADY_SATISFIED"]);
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

const pemList = (raw: string | undefined): KeyObject[] => (raw ?? "").split(":").map((f) => f.trim()).filter(Boolean).flatMap((f) => {
  try { const k = createPublicKey(readFileSync(f)); return k.asymmetricKeyType === "ed25519" ? [k] : []; } catch { return []; }
});
/** A public Ed25519 key from a reported JWK, rebuilt from x alone; null for anything else, a private part included. */
function jwkKey(j: { kty: string; crv: string; x: string }): KeyObject | null {
  if (!j || j.kty !== "OKP" || j.crv !== "Ed25519" || typeof j.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(j.x) || "d" in j) return null;
  try {
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: j.x }, format: "jwk" });
  } catch {
    return null;
  }
}
/** Whose key a kid is without asking the runners: "own" (the local signer or a retired one), "listed" (LOKI_CP_RECEIPT_PUBKEYS), else null. */
export function hubKeyKind(kid: string): "own" | "listed" | null {
  const own = loadSigningKey(false);
  const mine = [...(own ? [createPublicKey(own)] : []), ...pemList(process.env["LOKI_RECEIPT_RETIRED_PUBKEYS"])];
  if (mine.some((k) => kidOf(k) === kid)) return "own";
  return pemList(process.env["LOKI_CP_RECEIPT_PUBKEYS"]).some((k) => kidOf(k) === kid) ? "listed" : null;
}
/** Verification keys by kid: the local signer's public half, LOKI_RECEIPT_RETIRED_PUBKEYS (trusted, as `loki verify` honours them) and
 *  LOKI_CP_RECEIPT_PUBKEYS (colon-separated Ed25519 public PEM files for keys from elsewhere). Unreadable or non-Ed25519 files are skipped.
 *  `extra` is the public JWKs of the runner keys the owner trusted (changes.ts hubKeys), so those need no PEM file here; one whose kid is not its key's is skipped.
 *  `strict` is true only when LOKI_CP_RECEIPT_PUBKEYS names at least one usable key: then an unknown kid is TAMPERED (the operator declared the key set).
 *  With only implicit keys an unknown kid (CI, another machine, a rotation) is NOT CHECKED, as `loki verify` treats it. */
export function pubkeysFromEnv(extra: readonly { kid: string; jwk: { kty: string; crv: string; x: string }; name: string }[] = []): KeyResolver {
  const own = loadSigningKey(false), reason = own ? null : signingKeyProblem(), explicit = pemList(process.env["LOKI_CP_RECEIPT_PUBKEYS"]);
  const keys = [...(own ? [createPublicKey(own)] : []), ...pemList(process.env["LOKI_RECEIPT_RETIRED_PUBKEYS"]), ...explicit];
  for (const e of extra) {
    const k = jwkKey(e.jwk);
    if (k && kidOf(k) === e.kid && !keys.some((have) => kidOf(have) === e.kid)) keys.push(k);
  }
  const fn: KeyResolver = (kid) => keys.find((k) => kidOf(k) === kid);
  fn.configured = keys.length > 0;
  fn.strict = explicit.length > 0;
  if (reason) fn.reason = reason;
  fn.fingerprint = sha(`${RULES}|${keys.map(kidOf).sort().join(",")}${fn.strict ? "|strict" : ""}`).slice(0, 16); // the rules, key set and mode a row was judged under
  return fn;
}

// The engine writes JSON.stringify(envelope) in this key order, so a stored envelope re-serialises to the bytes it was hashed as.
const line = (e: EventEnvelope): string => JSON.stringify({ v: e.v, seq: e.seq, ts: e.ts, run: e.run, type: e.type, stage: e.stage, data: e.data });
const verdictOf = (e: EventEnvelope | undefined): string | null => (typeof e?.data["verdict"] === "string" ? e.data["verdict"].trim().toUpperCase() : null);

/** Where the run ended: its first run.completed that no resume continued, or -1 while it has none. A person's stop is continued by any later run.resumed,
 *  a question by an answered one; every other completion is final, so a verdict appended after it is never read. */
const endOf = (evs: readonly EventEnvelope[]): number =>
  evs.findIndex((e, i) => e.type === "run.completed" && !(isResumableDone(e) && evs.some((r, j) => j > i && r.type === "run.resumed" && (isCancelDone(e) || isAnsweredResume(r)))));
/** Events up to and including the line that seals the run's end; everything when it has none. Lines after that are unauthenticated. */
export function sealedPrefix(evs: readonly EventEnvelope[]): EventEnvelope[] {
  const end = endOf(evs);
  return end >= 0 && evs[end + 1]?.type === "log.sealed" ? evs.slice(0, end + 2) : [...evs];
}

/** The seq of the last seal an ending of the run carries: every line before it is signed. A stop that a person continued is such an ending until the run ends again, so what was
 *  decided after the resume counts once the run is sealed, and what was decided before the stop counts all along. Null when no ending is sealed. Takes a run's SEAL_TYPES lines in seq order. */
export const SEAL_TYPES = ["run.completed", "run.resumed", "receipt.sealed", "log.sealed"];
export function endSealSeq(evs: readonly EventEnvelope[]): number | null {
  const end = endOf(evs), upTo = end < 0 ? evs.length : end + 1;
  for (let i = upTo - 1; i >= 0; i--) if (evs[i]!.type === "run.completed" && evs[i + 1]?.type === "log.sealed" && evs[i + 1]!.seq === evs[i]!.seq + 1) return evs[i + 1]!.seq;
  return null;
}

export function verifyRunIntegrity(evs: readonly EventEnvelope[], opts: { pubkeyFor?: KeyResolver } = {}): RunIntegrity {
  const bad: string[] = [], end = endOf(evs), lines = evs.map(line), at = (type: string): number[] => evs.flatMap((e, i) => (e.type === type ? [i] : []));
  const receipts = at("receipt.sealed"), seals = at("log.sealed"), signed = receipts.some((i) => evs[i]!.data["signed"] === true), keyed = signed || seals.length > 0, sealed = end >= 0 && evs[end + 1]?.type === "log.sealed";
  if (end >= 0 || receipts.length > 0) { // a live run may still be missing a batch; once it claims an end, every seq must be present
    const gap = evs.findIndex((e, i) => e.seq !== i);
    if (gap >= 0) bad.push(`event log has a seq gap, duplicate or missing start at position ${gap} (seq ${evs[gap]!.seq})`);
  }
  if (evs.some((e) => e.type === "tamper.detected")) bad.push("the supervisor detected events.jsonl being modified during the run");
  for (const i of receipts) if (!/^[0-9a-f]{64}$/.test(String(evs[i]!.data["receipt_sha256"]))) bad.push(`receipt.sealed at seq ${evs[i]!.seq} has no valid receipt_sha256`);
  // `loki verify` holds only a signed log to these rules: a run sealed on a machine with no key has no seal lines, and a later receipt in it is not a forgery
  if (keyed && receipts.some((s, k) => k > 0 && !answeredBlockedBetween(evs, receipts[k - 1]!, s))) bad.push("more than one receipt.sealed without an answered question between them; a run seals one receipt");
  if (end >= 0) {
    if (evs.slice(end + (sealed ? 2 : 1)).some((e) => e.type === "run.completed" || (keyed && (e.type === "receipt.sealed" || e.type === "log.sealed" || typeof e.data["verdict"] === "string")))) bad.push("a verdict or a seal after the run's end is unauthenticated");
    if (signed && !sealed) bad.push("signed receipt but no log.sealed line after run.completed");
  }
  const kid = seals.length ? evs[seals[0]!]!.data["kid"] : undefined, pub = typeof kid === "string" ? opts.pubkeyFor?.(kid) : undefined;
  if (seals.some((i) => evs[i]!.data["kid"] !== kid) || receipts.some((i) => seals.length && typeof evs[i]!.data["kid"] === "string" && evs[i]!.data["kid"] !== kid)) bad.push("the log's seals and its receipt name different keys");
  else if (pub) { const why = verifyLogSeals(`${lines.join("\n")}\n`, evs, { kid, given: pub, expectSeal: true, sealLast: true }); if (why) bad.push(why); }
  else if (seals.length && opts.pubkeyFor?.strict) bad.push(`log.sealed kid ${String(kid)} has no configured public key`);
  else if (seals.length && evs.some((e, i) => e.type === "run.completed" && evs[i + 1]?.type !== "log.sealed")) bad.push("a run.completed line is not followed by its log.sealed line: the seal was removed, or the end was added later");
  else for (const i of seals) { // a key this server does not hold: each seal must still hash every line before it
    const d = evs[i]!.data;
    if (d["tampered"] !== false || typeof d["sig"] !== "string" || Buffer.from(d["sig"], "base64url").length !== 64 || d["events_sha256"] !== sha(`${lines.slice(0, i).join("\n")}\n`)) bad.push(`the log.sealed line at seq ${evs[i]!.seq} records a tamper or does not match the lines before it`);
  }
  // a success needs a receipt sealed before it, for the same verdict
  const claim = end >= 0 ? verdictOf(evs[end]) : null, success = claim !== null && SUCCESS_VERDICTS.has(claim);
  if (success && !receipts.some((i) => i < end && verdictOf(evs[i]) === claim)) bad.push(`run.completed claims ${claim} but no receipt sealed before it says so`);
  return { tampered: bad.length > 0, attested: !bad.length && (!success || (signed && sealed)), sig_checked: !bad.length && !!pub, reasons: bad };
}

export interface RowWords { verdict: string | null; tampered: boolean | number; attested?: boolean | number | null; sig_checked?: boolean | number | null; reread?: string | null }
export interface Lowered { sentence: string; why: string; todo: string }
export interface ReadResult { word: string | null; lowered: Lowered | null }
const LOWERED = /^sealed VERIFIED( by Loki [^;]+)?; reads NOT PROVEN under today's rule(?:: ([\s\S]*))?$/;

/** The stored reread sentence (hold_labels.ts displayFactsOf, unreadable.ts) as the three lines a person reads. */
function loweredOf(reread: string): Lowered {
  const m = LOWERED.exec(reread);
  const sentence = `This run was sealed VERIFIED${m?.[1] ?? ""} and reads NOT PROVEN under today's rule.`;
  if (m) return { sentence, why: m[2] || "a reviewer finding is still open", todo: m[2] ? "Run loki start on this task again" : DEFECT_TODO };
  return { sentence, why: reread.replace(/^[^;]*; /, ""), todo: "Run loki start on this task again" };
}

/** The one reader of a run's row (FC-08). `word`: TAMPERED when the log failed integrity. When it is not attested, a success claim shows UNVERIFIED and any other verdict carries
 *  an "(unattested)" marker. An attested success whose seal no key checked shows "<verdict> (signature not checked)"; plain VERIFIED only for a signature-checked run.
 *  sig_checked undefined (older captures) reads as checked; null (a stored row nobody evaluated) reads as unattested and as not checked. `lowered`: the row was lowered under today's rule, and why. */
export function readResult(r: RowWords): ReadResult {
  if (r.tampered === true || r.tampered === 1) return { word: "TAMPERED", lowered: null };
  const lowered = typeof r.reread === "string" && r.reread !== "" ? loweredOf(r.reread) : null;
  const said = typeof r.verdict === "string" ? currentLabel(r.verdict) : null; // a run an older Loki sent keeps its word in the database
  const word = (): string | null => {
    if (said === null) return r.verdict;
    const v = said.trim().toUpperCase();
    if (r.attested === false || r.attested === 0 || r.attested === null) return SUCCESS_VERDICTS.has(v) ? "UNVERIFIED" : `${said} (unattested)`;
    if (SUCCESS_VERDICTS.has(v)) return r.sig_checked === false || r.sig_checked === 0 || r.sig_checked === null ? `${v} (signature not checked)` : v;
    return said;
  };
  return { word: word(), lowered };
}
