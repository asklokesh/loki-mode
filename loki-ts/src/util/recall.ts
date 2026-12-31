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
const checksOf = (receipt: Record<string, unknown>): { name: string; cmd: string; result: string; seconds: number | null }[] =>
  (Array.isArray(receipt["checks"]) ? receipt["checks"] : []).flatMap((c: unknown) => {
    const x = (c ?? {}) as { name?: unknown; cmd?: unknown; result?: unknown; duration_s?: unknown }, s = x.duration_s;
    return typeof x.name === "string" ? [{ name: x.name, cmd: typeof x.cmd === "string" ? x.cmd : "", result: String(x.result), seconds: typeof s === "number" && Number.isFinite(s) && s >= 0 ? s : null }] : [];
  });

const RUNNER_PATH = /^[A-Za-z0-9_-]+:([^\s:]*\/[^\s:]*|[^\s:]+\.[A-Za-z0-9]+)$/; // a check name of a test file, runner:path

export interface CheckRun { run_id: string; /** the pull request's identity (receipt_record.ts pullIdentity) */ pr: string | null; at: string; name: string; result: string; seconds: number | null }
/** The checks of every recorded run that opened a pull request, oldest first. Only a receipt whose signature is checked here is counted; any other
 *  run is one of `not_read`. null when this folder's repository has no run record that can be read. */
export async function checkRuns(repoDir: string, env: NodeJS.ProcessEnv = process.env): Promise<{ runs: CheckRun[]; read: number; not_read: number; complete: boolean } | null> {
  const rec = await outcomeRows(repoDir, env);
  if (!rec) return null;
  const keys = { trusted: trustedKeys(repoDir).keys };
  const out = { runs: [] as CheckRun[], read: 0, not_read: 0, complete: rec.complete };
  for (const run of rec.runs) {
    const got = receiptFor(rec.dir, run);
    let counted = false;
    try { counted = !!got && signatureOf(got.text, keys).state === "checked"; } catch { /* not read */ }
    if (!counted) { out.not_read++; continue; }
    out.read++;
    const of = { run_id: run.start.run_id, pr: pullIdentity(run.end?.pr_url ?? ""), at: run.end?.ended_at ?? run.start.started_at };
    for (const c of checksOf(got!.receipt)) out.runs.push({ ...of, name: c.name, result: c.result, seconds: c.seconds });
  }
  out.runs.sort((a, b) => a.at.localeCompare(b.at));
  return out;
}

/** The candidates and checks of one receipt that the text names. */
function matching(receipt: Record<string, unknown>, check: string): { proof: ProofBlock | null; match: (id: unknown) => boolean; candidates: Candidate[]; checks: ReturnType<typeof checksOf>; matched: string[] } {
  const path = RUNNER_PATH.exec(check)?.[1]; // proof candidates carry a test file's path without its runner
  const match = (id: unknown): boolean => typeof id === "string" && [check, ...(path ? [path] : [])].some((n) => id === n || id.startsWith(`${n} > `));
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
function without(p: ProofBlock, match: (id: string) => boolean): { stands: boolean; by: string[]; why: string; uncovered: string[] } {
  const strip = (b: ProofBlock): ProofBlock => (b.children ? { ...b, children: b.children.map((c) => (c === null ? null : strip(c))) } : { ...b, candidates: b.candidates.filter((c) => !match(c.id)) });
  const left = strip(p), again = proofBlock(left.children ? { children: left.children } : left.candidates, left.defects ? { defects: left.defects, tree: left.tree ?? "" } : undefined);
  const bys = (b: ProofBlock | null): string[] => (b === null ? [] : b.children ? b.children.flatMap(bys) : b.by ? [b.by] : []);
  // What a removed check observed, a standing one left in the same block has to observe too.
  const lost = (b: ProofBlock | null): string[] => {
    if (b === null) return [];
    if (b.children) return b.children.flatMap(lost);
    const seen = (removed: boolean) => b.candidates.filter((c) => match(c.id) === removed && whyNot(c) === "").flatMap((c) => c.obligations ?? []).filter((o) => !o.unresolved && !!o.observation);
    const kept = seen(false);
    return seen(true).filter((o) => !kept.some((k) => k.source === o.source && k.counterexample === o.counterexample)).map((o) => `"${o.source}" (${o.counterexample})`);
  };
  return { stands: again.stands, by: bys(again), why: again.why.replace("no check was run both without the change and with it", "no other check is recorded"), uncovered: [...new Set(lost(p))] };
}

export async function recallCheck(repoDir: string, check: string): Promise<RecallAnswer | { error: string }> {
  if (!check.trim()) return { error: "name the check" };
  const rec = await outcomeRows(repoDir);
  if (!rec) return { error: "this folder's repository has no Loki run record that can be read" };
  const keys = { trusted: trustedKeys(repoDir).keys };
  const out: RecallAnswer = { held: [], nothing: [], unknown: [], complete: rec.complete };
  for (const row of rec.rows) {
    if (row.outcome?.state === "closed") continue;
    const run = rec.runs.find((r) => r.start.run_id === row.run_id)!;
    const got = receiptFor(rec.dir, run);
    const base = { run_id: row.run_id, pr_url: row.outcome?.pr_url ?? run.end?.pr_url ?? null, verdict: row.outcome?.verdict ?? run.end?.verdict ?? null };
    const unknown = (matched: string[], signature: string, why: string): void => { out.unknown.push({ ...base, matched, signature, why }); };
    if (!got) { unknown([], "no receipt", "its receipt cannot be read"); continue; }
    try {
      const signature = signatureOf(got.text, keys).state;
      const { proof, match, candidates, checks, matched } = matching(got.receipt, check);
      // A receipt whose signature was not checked here may have been edited, so it is unknown whether it matches or not.
      if (signature !== "checked") unknown(matched, signature, signature === "unsigned" ? "its receipt is unsigned" : `the signature of its receipt ${signature === "does not hold" ? "does not hold" : "is not checked"}`);
      else if (matched.length === 0) {
        // The rows carry the latest run of a pull request; whether an earlier run's matching check still bears on what merged is not known.
        const pr = pullIdentity(base.pr_url ?? "");
        for (const other of rec.runs) {
          if (other === run || pullIdentity(other.end?.pr_url ?? "") !== pr) continue;
          const was = receiptFor(rec.dir, other), of = `an earlier run of this pull request (${other.start.run_id})`;
          if (!was) { unknown([], "no receipt", `${of} has a receipt that cannot be read`); break; }
          const theirs = matching(was.receipt, check).matched, signed = signatureOf(was.text, keys).state;
          if (signed === "checked" && theirs.length === 0) continue;
          unknown(theirs, signed, signed === "checked" ? `${of} had a matching check` : `${of} has a receipt that does not verify (signature: ${signed})`);
          break;
        }
      }
      else if (!row.outcome) unknown(matched, signature, "what became of its pull request has not been read");
      else if (row.outcome.state !== "merged") unknown(matched, signature, "it was not merged when last read");
      else if (proof === null) { if (checks.some((c) => c.result === "pass")) unknown(matched, signature, "the check passed and its receipt holds no proof block"); }
      else if (candidates.some((c) => c.after === "pass") || checks.some((c) => c.result === "pass")) {
        // Only a proof that stood, and counted a matching check, gave a label that rested on it.
        if (got.receipt["verdict"] !== "VERIFIED" || !proof.stands || !candidates.some((c) => whyNot(c) === "")) unknown(matched, signature, `the check passed and did not count toward VERIFIED (stored verdict: ${base.verdict ?? "none"})`);
        else {
          const again = without(proof, match);
          if (again.stands && again.uncovered.length === 0) out.held.push({ ...base, matched, signature, held_by: again.by.join(", ") });
          else out.nothing.push({ ...base, matched, signature, why: again.stands ? `no remaining check observes ${again.uncovered.join(", ")}` : again.why });
        }
      }
    } catch { unknown([], "not checked", "its receipt cannot be judged"); }
  }
  return out;
}
