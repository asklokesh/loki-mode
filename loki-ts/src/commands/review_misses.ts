// `loki review eval misses`: for each bug fix, the change that let the bug in and, for each check that change passed, whether it entered the lines
// the fix later changed. A run fixed later with no bug case is listed apart: that later commit is not known to be a fix. Reads the bug cases (review_eval.ts) and this repository's run record; calls no model and no network, and writes nothing.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { evalHomeRead, readCases, type EvalCase } from "./review_eval.ts";
import { outcomeRows } from "../util/receipt_record.ts";
import { readProof, type Candidate, type ProofBlock } from "../util/label_gate.ts";
import { safeGit } from "../util/safe_git.ts";

export interface MissCheck { id: string; result: string; entered: "yes" | "no" | "not known"; why: string }
export interface MissRow { fix: string; change: string; case_id: string | null; confirmed: boolean; run_id: string | null; pr_url: string | null; verdict: string | null; checks: MissCheck[]; say: string }

type Receipt = { head_sha?: unknown; checks?: unknown };
type Record_ = NonNullable<Awaited<ReturnType<typeof outcomeRows>>>;
interface Ran { run_id: string; pr_url: string | null; verdict: string | null; receipt: Receipt | null; commits: string[]; merge: string | null; delivered: string | null; asDelivered: boolean; laterFix: string | null }
type Fix = NonNullable<EvalCase["fix"]>["files"];

const SHA = /^[0-9a-f]{40}$/;
const sha = (v: unknown): string | null => (typeof v === "string" && SHA.test(v) ? v : null);
/** Text from a stored file, fit for one terminal line. */
const plain = (v: unknown, n = 200): string => String(v ?? "").replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim().slice(0, n);

/** The sealed receipt of a run, looked for where deliveredHeadOf (util/receipt_record.ts) looks. */
function receiptOf(record: string, run: Record_["runs"][number]): Receipt | null {
  const tries = [run.end?.copy ? join(record, run.end.copy, "receipt.json") : null, run.start.path ? join(run.start.path, ".loki", "runs", run.start.run_id, "receipt.json") : null];
  for (const p of tries) { if (!p) continue; try { const j = JSON.parse(readFileSync(p, "utf8")) as unknown; if (j && typeof j === "object") return j as Receipt; } catch { /* next */ } }
  return null;
}

function ranOf(rec: Record_): Ran[] {
  const byId = new Map(rec.runs.map((r) => [r.start.run_id, r]));
  return rec.rows.map((row) => {
    const run = byId.get(row.run_id), o = row.outcome, receipt = run ? receiptOf(rec.dir, run) : null;
    const merge = sha(o?.merge_sha), delivered = sha(receipt?.head_sha) ?? sha(o?.delivered_head);
    const commits = [sha(receipt?.head_sha), merge, sha(o?.delivered_head), sha(o?.final_head)].filter((x): x is string => x !== null);
    return { run_id: row.run_id, pr_url: run?.end?.pr_url ?? o?.pr_url ?? null, verdict: o?.verdict ?? run?.end?.verdict ?? null, receipt, commits, merge, delivered, asDelivered: delivered !== null && (o?.final_head === delivered || o?.edit?.kind === "as-delivered"), laterFix: (o?.later_fix && sha(o.later_fix.sha)) || null };
  });
}

/** Whether a "path:line" or "path:line text" entry falls in a line range the fix changed. */
const inFix = (entry: unknown, fix: Fix): boolean => typeof entry === "string" && fix.some((f) => {
  if (!entry.startsWith(`${f.path}:`)) return false;
  const m = /^(\d+)(?: |$)/.exec(entry.slice(f.path.length + 1)), n = m ? Number(m[1]) : 0;
  return Array.isArray(f.lines) && f.lines.some(([a, b]) => n >= a && n <= b);
});

/** The passed checks of a receipt. `blocked` says why no line of them can be compared with the fix, else null. */
function checksOf(receipt: Receipt, fix: Fix | null, blocked: string | null): MissCheck[] {
  const unknown = (id: unknown, why: string): MissCheck => ({ id: plain(id), result: "pass", entered: "not known", why });
  let proof: ProofBlock | null = null; try { proof = readProof(receipt); } catch { /* an unreadable record leaves the receipt's checks */ }
  const flat = (p: ProofBlock, part: boolean): { c: Candidate; part: boolean }[] => [...p.candidates.map((c) => ({ c, part })), ...(p.children ?? []).flatMap((k) => (k ? flat(k, true) : []))];
  const found = proof ? flat(proof, false) : [];
  const passed = found.filter(({ c }) => c.after === "pass");
  const named = new Set(passed.map(({ c }) => c.id));
  const others = (Array.isArray(receipt.checks) ? receipt.checks : []).filter((c): c is { name?: unknown; result: "pass" } => (c as { result?: unknown } | null)?.result === "pass" && !named.has((c as { name?: string }).name ?? ""))
    .map((c) => unknown(c.name, blocked ?? "this check's record does not say which lines it ran"));
  return [...passed.map(({ c, part }): MissCheck => {
    const cannot = blocked ?? (part ? "it belongs to one part of a larger run, whose lines are not those of the whole change" : null);
    if (cannot !== null || !fix) return unknown(c.id, cannot ?? "no fixed lines are known to compare with");
    const skipped = Array.isArray(c.unentered) ? c.unentered.find((e) => inFix(e, fix)) : undefined;
    const ran = Array.isArray(c.kept_lines_ran) ? c.kept_lines_ran.find((e) => inFix(e, fix)) : undefined;
    // A branch is listed by the line it starts on (one side of a ternary, a fallback), so its line may still have run.
    if (skipped !== undefined) {
      const line = /:(\d+)(?: |$)/.exec(skipped)?.[1], missed = `a branch or condition on fixed line ${line} was not entered`;
      if (ran !== undefined) return unknown(c.id, `it ran ${plain(ran)}, but ${missed}`);
      if (!Array.isArray(c.kept_lines_ran)) return unknown(c.id, `${missed}, and the lines it ran were not measured`);
      return { id: plain(c.id), result: c.after, entered: "no", why: missed };
    }
    if (ran !== undefined) return { id: plain(c.id), result: c.after, entered: "yes", why: `it ran ${plain(ran)}` };
    return unknown(c.id, !Array.isArray(c.kept_lines_ran) ? "the lines it ran were not measured, and no fixed line is listed as not entered"
      : "no fixed line is listed among the lines it ran or among the conditions not entered");
  }), ...others];
}

/** Why the line numbers of the fix cannot be read against what the run's checks ran; null when they can. */
function blockedBy(repoDir: string, ran: Ran, change: string, fix: Fix): string | null {
  if (!ran.delivered) return "the commit the run's checks ran on is not known";
  if (ran.delivered === change) return null;
  try { safeGit(repoDir, ["diff", "--quiet", "--no-ext-diff", ran.delivered, change, "--", ...fix.map((f) => f.path)]); return null; }
  catch { return "the fixed files could not be shown to be the same in the commit the run's checks ran on and in the change"; }
}

function rowOf(base: { fix: string; change: string; case_id: string | null; confirmed: boolean }, ran: Ran | null, fix: Fix | null, blocked: string | null): MissRow {
  const checks = ran?.receipt ? checksOf(ran.receipt, fix, blocked) : [];
  const verdict = plain(ran?.verdict) || null; // as the run record holds it: no result is worked out here
  // The checks ran on the delivered commit. A match through another commit of the pull request does not show they passed this change.
  const onChange = !ran || ran.delivered === base.change || (base.change === ran.merge && (fix ? blocked === null : ran.asDelivered));
  const count = `${checks.length} recorded check${checks.length === 1 ? "" : "s"}`;
  const say = [
    !ran ? "No run of Loki was found for this change, so no check can be named."
      : !ran.receipt ? "The receipt of this run could not be read, so its checks are not known."
      : !checks.length ? "The receipt of this run records no passed check."
      : onChange ? `The change passed ${count}.`
      : `This run passed ${count}, but ${ran.delivered ? "they ran on another commit of this pull request" : "the commit they ran on is not known"}, so they are not shown to have passed this change.`,
    fix ? "" : "A later commit was made on a file where lines of this change were changed; whether it fixed a bug is not known.",
    base.case_id !== null && !base.confirmed ? `This case is unconfirmed: read it, then run loki review eval confirm ${base.case_id}` : "",
  ].filter(Boolean).join(" ");
  return { ...base, run_id: ran?.run_id ?? null, pr_url: ran?.pr_url ? plain(ran.pr_url) : null, verdict, checks, say };
}

/** One row per bug case with a fix, then one per recorded run with a later commit (not known to be a fix) and no case. */
export async function missRows(repoDir: string): Promise<{ rows: MissRow[]; complete: boolean } | { error: string }> {
  try { safeGit(repoDir, ["rev-parse", "--git-dir"]); } catch { return { error: `${repoDir} is not a git repository` }; }
  try {
    const casesDir = join(evalHomeRead(repoDir), "cases");
    const { cases, bad } = existsSync(casesDir) ? readCases(casesDir) : { cases: [], bad: [] };
    const rec = await outcomeRows(repoDir), runs = rec ? ranOf(rec) : [], covered = new Set<Ran>(), rows: MissRow[] = [];
    for (const c of cases) {
      if (c.kind !== "bug" || !c.fix) continue;
      const hits = runs.filter((r) => r.commits.includes(c.head)), ran = hits.find((r) => r.delivered === c.head && r.receipt) ?? hits.find((r) => r.receipt) ?? hits[0] ?? null; // checks that ran on the change itself come first
      for (const h of hits) covered.add(h);
      rows.push(rowOf({ fix: plain(c.fix.commit), change: c.head, case_id: c.id, confirmed: c.confirmed }, ran, c.fix.files, ran ? blockedBy(repoDir, ran, c.head, c.fix.files) : null));
    }
    for (const r of runs) {
      const change = r.merge ?? r.delivered;
      if (!r.laterFix || !change || covered.has(r)) continue;
      rows.push(rowOf({ fix: r.laterFix, change, case_id: null, confirmed: false }, r, null, null));
    }
    return { rows, complete: rec !== null && rec.complete && bad.length === 0 };
  } catch (e) { return { error: (e as Error).message }; }
}

/** The command's text: a block per row, then counts. No rate. */
export function renderMisses(rows: readonly MissRow[], complete: boolean): string {
  const blocks = rows.map((r) => [
    `${r.case_id ? "fix" : "later commit"} ${r.fix.slice(0, 12)}  change ${r.change.slice(0, 12)}${r.case_id ? `  case ${r.case_id}` : ""}`,
    ...(r.run_id ? [`  run ${plain(r.run_id)}  label ${r.verdict ?? "not known"}${r.pr_url ? `  ${r.pr_url}` : ""}`] : []),
    ...r.checks.map((c) => `  ${c.id}: ${c.result}${r.case_id ? `, entered the fixed lines: ${c.entered} (${c.why})` : ""}`),
    `  ${r.say}`,
  ].join("\n"));
  const fixes = rows.filter((r) => r.case_id !== null), withRun = rows.filter((r) => r.run_id !== null).length, open = fixes.filter((r) => !r.confirmed).length;
  return [
    ...blocks,
    rows.length ? `Bug fixes: ${fixes.length}. Later commits not known to be fixes: ${rows.length - fixes.length}. Rows with a record: ${withRun}. Without: ${rows.length - withRun}. Unconfirmed bug fixes: ${open}.` : "Nothing to trace: no bug case and no recorded run with a later commit.",
    ...(complete ? [] : ["There is no run record, or it or a case file was not read whole, so a row or a run may be missing."]),
  ].join("\n\n") + "\n";
}
