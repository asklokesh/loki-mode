// Per-repo failure-signature log, stored in the E-18 per-repo cache dir
// (engine10/cache.ts, ENGINE.md section 13). Moved out of engine10/cache.ts to keep the core under its
// line cap. Reads never throw: missing or corrupt = empty.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { safeGit } from "./safe_git.ts";

export interface FailureSignature {
  signature: string;
  count: number;
  sample: string;
}
function failuresPath(dir: string): string {
  return resolve(dir, "failures.jsonl");
}
/** Appends one failure-signature record per group, one JSON object per line. */
export function recordFailures(dir: string, groups: readonly FailureSignature[]): void {
  if (groups.length === 0) return;
  mkdirSync(dir, { recursive: true });
  const lines = `${groups.map((g) => JSON.stringify(g)).join("\n")}\n`;
  // O_APPEND write: no read-modify-write window, so concurrent runs cannot drop each other's lines.
  appendFileSync(failuresPath(dir), lines);
}

/** P12-11 (FC-REQ): cross-run failure fingerprints, append-only, bounded. Extends this module (flaky.json holds
 *  only a deduped path set, failures.jsonl holds aggregate signatures; neither keeps a per-run row). Best effort:
 *  a concurrent append between the bounding read and the rename can lose a row. */
export const FINGERPRINT_MAX = 200;
export interface FingerprintRow { readonly ts: string; readonly run: string; readonly cls: string; readonly fp: string; readonly name: string; readonly tree?: string }
export function failureFingerprint(cls: string, name: string): string {
  return createHash("sha256").update(`${cls}\0${name}`).digest("hex").slice(0, 16);
}
export function readFingerprints(dir: string): FingerprintRow[] {
  const p = resolve(dir, "fingerprints.jsonl");
  if (!existsSync(p)) return [];
  try {
    return readFileSync(p, "utf8").split("\n").filter((l) => l.trim() !== "").flatMap((l) => {
      try {
        const r = JSON.parse(l) as FingerprintRow;
        return typeof r?.fp === "string" ? [r] : [];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}
/** Appends one row per string name; never throws. Returns the accepted names. */
export function recordFingerprints(dir: string, runId: string, cls: string, names: unknown, tree = ""): string[] {
  const list = Array.isArray(names) ? names.filter((n): n is string => typeof n === "string" && n !== "") : [];
  if (list.length === 0) return list;
  try {
    const p = resolve(dir, "fingerprints.jsonl");
    mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString();
    appendFileSync(p, `${list.map((name) => JSON.stringify({ ts, run: runId, cls, fp: failureFingerprint(cls, name), name, ...(tree !== "" ? { tree } : {}) })).join("\n")}\n`);
    const rows = readFingerprints(dir);
    if (rows.length > FINGERPRINT_MAX) {
      const tmpP = `${p}.${process.pid}.tmp`;
      writeFileSync(tmpP, `${rows.slice(-FINGERPRINT_MAX).map((r) => JSON.stringify(r)).join("\n")}\n`);
      renameSync(tmpP, p);
    }
  } catch {
    /* best effort */
  }
  return list;
}
/** P12-11b: rerun evidence for decideRecovery. Only a flaky row recorded against THIS tree id counts (verify reruns on one tree, so the row's tree is both the failing and passing tree). Rows without a tree, or from another tree, prove nothing. */
export function cleanTreeId(cwd: string): string {
  try {
    const st = safeGit(cwd, ["status", "--porcelain", "--untracked-files=all"]);
    if (st.split("\n").some((l) => l.trim() !== "" && !/^.. "?\.loki\//.test(l))) return "";
    return safeGit(cwd, ["rev-parse", "HEAD^{tree}"]).trim();
  } catch { return ""; }
}
/** FC-LINT-PRE-RED: the one definition of a blocking failure: result "fail" and not excused by verify's pre_red_checks (the check also fails on base). */
export const isBlockingFail = (c: unknown, preRed: readonly string[] = []): boolean => !!c && typeof c === "object" && (c as { result?: unknown }).result === "fail" && !preRed.includes(String((c as { name?: unknown }).name));
/** Q17-03: names of verify checks whose result is "fail" (flaky and not_run excluded; FC-LINT-PRE-RED: checks in preRed excluded). Junk input gives []. */
export function failedCheckNames(checks: unknown, preRed: readonly string[] = []): string[] {
  if (!Array.isArray(checks)) return [];
  return checks.flatMap((c) => (isBlockingFail(c, preRed) && typeof (c as { name?: unknown }).name === "string" ? [(c as { name: string }).name] : []));
}
