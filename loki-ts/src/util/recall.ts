// A check is found wrong: which merged changes had a label resting on it. Read only: no model, no network, nothing written, and no verdict changes.
// New file: provenance.ts records who made what a run keeps; this reads the run record and judges each stored proof again without the named check.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Candidate, type ProofBlock, proofBlock, readProof, whyNot } from "./label_gate.ts";
import { outcomeRows, pullIdentity, signatureOf, trustedKeys } from "./receipt_record.ts";
import { listRuns, recordDir, repoId } from "./repo_record.ts";

export interface RecallRow { run_id: string; pr_url: string | null; verdict: string | null; matched: string[]; signature: string; held_by?: string; why?: string }
export interface RecallAnswer { held: RecallRow[]; nothing: RecallRow[]; unknown: RecallRow[]; complete: boolean }

type Run = ReturnType<typeof listRuns>[number];
interface Read { text: string; receipt: Record<string, unknown> }

/** The run's receipt, where deliveredHeadOf looks: the record's copy of the run directory, else the run's own folder. */
function receiptFor(record: string, run: Run): Read | null {
  const tries = [run.end?.copy ? join(record, run.end.copy, "receipt.json") : null, run.start.path ? join(run.start.path, ".loki", "runs", run.start.run_id, "receipt.json") : null];
  for (const p of tries) {
    if (!p) continue;
    try {
      const text = readFileSync(p, "utf8"), receipt = JSON.parse(text) as unknown;
      if (receipt && typeof receipt === "object" && !Array.isArray(receipt)) return { text, receipt: receipt as Record<string, unknown> };
    } catch { /* next */ }
  }
  return null;
}

const candidatesOf = (p: ProofBlock | null): Candidate[] => (p === null ? [] : p.children ? p.children.flatMap(candidatesOf) : p.candidates);
const checksOf = (receipt: Record<string, unknown>): { name: string; cmd: string; result: string }[] =>
  (Array.isArray(receipt["checks"]) ? receipt["checks"] : []).flatMap((c: unknown) => {
    const x = (c ?? {}) as { name?: unknown; cmd?: unknown; result?: unknown };
    return typeof x.name === "string" ? [{ name: x.name, cmd: typeof x.cmd === "string" ? x.cmd : "", result: String(x.result) }] : [];
  });

/** The candidates and checks of one receipt that the text names. */
function matching(receipt: Record<string, unknown>, check: string): { proof: ProofBlock | null; match: (id: unknown) => boolean; candidates: Candidate[]; checks: ReturnType<typeof checksOf>; matched: string[] } {
  const match = (id: unknown): boolean => typeof id === "string" && (id === check || id.startsWith(`${check} > `));
  const proof = readProof(receipt), candidates = candidatesOf(proof).filter((c) => match(c.id));
  const checks = checksOf(receipt).filter((c) => c.name === check || c.name.endsWith(`:${check}`) || c.cmd === check);
  return { proof, match, candidates, checks, matched: [...new Set([...candidates.map((c) => c.id), ...checks.map((c) => c.name)])] };
}

/** A receipt's candidate ids and check names; null when the run or its receipt cannot be read. */
export function runChecks(repoDir: string, runId: string): string[] | null {
  try {
    const record = recordDir(repoId(repoDir)), run = listRuns(record).find((r) => r.start.run_id === runId);
    const got = run ? receiptFor(record, run) : null;
    if (!got) return null;
    const ids = candidatesOf(readProof(got.receipt)).map((c) => c.id).filter((id) => typeof id === "string");
    return [...new Set([...ids, ...checksOf(got.receipt).map((c) => c.name)])];
  } catch { return null; }
}

/** The stored proof judged again with the matching checks taken out, each child block alone. An open reviewer finding, one a removed check had disproved
 *  included, keeps it from standing. */
function without(p: ProofBlock, match: (id: string) => boolean): { stands: boolean; by: string[]; why: string } {
  const strip = (b: ProofBlock): ProofBlock => (b.children ? { ...b, children: b.children.map((c) => (c === null ? null : strip(c))) } : { ...b, candidates: b.candidates.filter((c) => !match(c.id)) });
  const left = strip(p), again = proofBlock(left.children ? { children: left.children } : left.candidates, left.defects ? { defects: left.defects, tree: left.tree ?? "" } : undefined);
  const bys = (b: ProofBlock | null): string[] => (b === null ? [] : b.children ? b.children.flatMap(bys) : b.by ? [b.by] : []);
  return { stands: again.stands, by: bys(again), why: again.why.replace("no check was run both without the change and with it", "no other check is recorded") };
}

export async function recallCheck(repoDir: string, check: string): Promise<RecallAnswer | { error: string }> {
  if (!check.trim()) return { error: "name the check" };
  const rec = await outcomeRows(repoDir);
  if (!rec) return { error: "this folder's repository has no Loki run record that can be read" };
  const keys = { trusted: trustedKeys(repoDir).keys };
  const out: RecallAnswer = { held: [], nothing: [], unknown: [], complete: rec.complete };
  for (const row of rec.rows) {
    if (row.outcome && row.outcome.state !== "merged") continue;
    const run = rec.runs.find((r) => r.start.run_id === row.run_id)!;
    const got = receiptFor(rec.dir, run);
    const base = { run_id: row.run_id, pr_url: row.outcome?.pr_url ?? run.end?.pr_url ?? null, verdict: row.outcome?.verdict ?? run.end?.verdict ?? null };
    const unknown = (matched: string[], signature: string, why: string): void => { out.unknown.push({ ...base, matched, signature, why }); };
    if (!got) { unknown([], "no receipt", "its receipt cannot be read"); continue; }
    try {
      const signature = signatureOf(got.text, keys).state;
      const { proof, match, candidates, checks, matched } = matching(got.receipt, check);
      // An edited receipt may have had the match taken out of it, so it is unknown whether it matches or not.
      if (signature === "does not hold") unknown(matched, signature, "the signature of its receipt does not hold");
      else if (matched.length === 0) {
        // The rows carry the latest run of a pull request; whether an earlier run's matching check still bears on what merged is not known.
        const pr = pullIdentity(base.pr_url ?? "");
        for (const other of rec.runs) {
          if (other === run || pullIdentity(other.end?.pr_url ?? "") !== pr) continue;
          const was = receiptFor(rec.dir, other), theirs = was ? matching(was.receipt, check).matched : [];
          if (theirs.length === 0) continue;
          unknown(theirs, signatureOf(was!.text, keys).state, `an earlier run of this pull request (${other.start.run_id}) had a matching check`);
          break;
        }
      }
      else if (!row.outcome) unknown(matched, signature, "what became of its pull request has not been read");
      else if (proof === null) { if (checks.some((c) => c.result === "pass")) unknown(matched, signature, "the check passed and its receipt holds no proof block"); }
      else if (candidates.some((c) => whyNot(c) === "")) {
        const again = without(proof, match);
        if (again.stands) out.held.push({ ...base, matched, signature, held_by: again.by.join(", ") });
        else out.nothing.push({ ...base, matched, signature, why: again.why });
      }
    } catch { unknown([], "not checked", "its receipt cannot be judged"); }
  }
  return out;
}
