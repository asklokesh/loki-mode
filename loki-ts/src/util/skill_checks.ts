// STANDARDS PACKS: evaluation of the declarative pack checks knowledge.ts loads.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { inScope, loadStandardsPacks, readPackSnapshot, safeRelative, standardsConfigured, STANDARDS_REPORTED_ONLY, stdText, STD_LIMITS, type PackLoad } from "./knowledge.ts";
import { standardsEventError } from "../engine10/events.ts";

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// STANDARDS PACK CHECKS (enterprise D1): the declarative checks of the packs knowledge.ts loads, evaluated on the change after the build. REPORTED
// ONLY: the result is returned and recorded as events; nothing here reads or writes a stage output, the verdict, the label or the not-proven list.
// Each check answers pass, fail or could_not_run with evidence (file:line, never the matched text). Bounds: at most STD_EVAL.files changed files,
// each a regular file inside the repository (no symlink, realpath checked) of at most STD_EVAL.fileBytes, STD_EVAL.totalBytes read in all; a
// pattern is literal text matched with indexOf. Read-only: no process is spawned and nothing in the tree is written (command checks were removed:
// a repository command run in the live tree before seal could change what seal reads).
export type StdResult = "pass" | "fail" | "could_not_run";
export interface StdCheckOutcome { pack: string; version: string; check: string; kind: string; rule?: string; result: StdResult; evidence: string }
export const STD_EVAL = { files: 500, fileBytes: 1_048_576, totalBytes: 33_554_432, evidenceHits: 5 } as const;
export interface StdEvalOpts { changed: string[]; budgetS: number }

/** Inside the repository after resolving symlinks, not itself a symlink, a regular file: the absolute path, or why not. */
function repoFile(repoDir: string, rel: string): { abs: string; size: number } | { why: string } {
  if (!safeRelative(rel)) return { why: "not a relative path inside the repository" };
  try {
    const abs = join(repoDir, rel), st = lstatSync(abs);
    if (st.isSymbolicLink()) return { why: "is a symlink (not read)" };
    if (!st.isFile()) return { why: "is not a regular file" };
    const base = realpathSync(repoDir), real = realpathSync(abs);
    if (!real.startsWith(base + sep)) return { why: "resolves outside the repository (not read)" };
    return { abs, size: st.size };
  } catch { return { why: "does not exist" }; }
}
/** Present on disk without following a symlink at the last step, under a parent directory that stays inside the repository. */
function entryExists(repoDir: string, rel: string): boolean | null {
  try {
    const base = realpathSync(repoDir), parent = realpathSync(dirname(join(repoDir, rel)));
    if (parent !== base && !parent.startsWith(base + sep)) return null;
  } catch { return false; }
  try { lstatSync(join(repoDir, rel)); return true; } catch { return false; }
}
const lineOf = (text: string, at: number): number => { let n = 1; for (let i = text.indexOf("\n"); i !== -1 && i < at; i = text.indexOf("\n", i + 1)) n++; return n; };

/** LOKI_STANDARDS_DEADLINE_S: the most the after-build evaluation may take, in seconds (default 20, at most 300); the caller's time left before seal
 *  lowers it further. */
export const STD_DEADLINE_S = 20;
export const stdDeadlineS = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number((env["LOKI_STANDARDS_DEADLINE_S"] ?? "").trim()); return Number.isFinite(n) && n > 0 ? Math.min(n, 300) : STD_DEADLINE_S; };
const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r));
/** Every check against a deadline of `o.budgetS` seconds, checked before each check and each file, yielding to the event loop between files, so the
 *  promise exists at once and a caller's timer can run. A file is read and lowered once. A check the deadline stops reads could_not_run "time limit". */
export async function evaluateStandards(repoDir: string, load: PackLoad, o: StdEvalOpts): Promise<StdCheckOutcome[]> {
  const out: StdCheckOutcome[] = [], budget = { steps: 0 }, deadline = Date.now() + Math.max(0, o.budgetS) * 1000, changed = [...new Set(o.changed)].filter((f) => safeRelative(f));
  const late = (): boolean => Date.now() >= deadline;
  const cache = new Map<string, { text: string; lower?: string } | { why: string }>(); let bytes = 0;
  const read = (rel: string): { text: string; lower?: string } | { why: string } => {
    const hit = cache.get(rel); if (hit) return hit;
    const f = repoFile(repoDir, rel); let r: { text: string } | { why: string };
    if ("why" in f) r = f; else if (f.size > STD_EVAL.fileBytes) r = { why: `is ${f.size} bytes (over ${STD_EVAL.fileBytes}, not read)` }; else if (bytes + f.size > STD_EVAL.totalBytes) r = { why: `the ${STD_EVAL.totalBytes}-byte read budget is spent` };
    else { try { r = { text: readFileSync(f.abs, "utf8") }; bytes += f.size; } catch { r = { why: "cannot be read" }; } }
    cache.set(rel, r); return r;
  };
  await yieldNow();
  for (const pack of load.packs) for (const c of pack.checks) {
    const res = (result: StdResult, evidence: string): void => { out.push({ pack: pack.name, version: pack.version, check: c.id, kind: c.kind, ...(c.rule ? { rule: c.rule } : {}), result, evidence: stdText(evidence, 400) }); };
    if (late()) { res("could_not_run", "time limit: the evaluation deadline passed before this check"); continue; }
    try {
      if (c.kind === "file_exists" || c.kind === "file_absent") {
        const there = entryExists(repoDir, c.path!);
        if (there === null) res("could_not_run", `${c.path} resolves outside the repository (not checked)`);
        else if (c.kind === "file_exists") res(there ? "pass" : "fail", there ? `${c.path} exists` : `${c.path} does not exist`);
        else res(there ? "fail" : "pass", there ? `${c.path} exists` : `${c.path} is absent`);
      } else {
        const scope = changed.filter((f) => inScope(f, c, budget));
        if (budget.steps > STD_LIMITS.matchSteps) { res("could_not_run", "the path matching budget was spent before this check"); continue; }
        if (scope.length === 0) { res("pass", "no changed file is in scope; nothing to check"); continue; }
        const look = scope.slice(0, STD_EVAL.files), needle = c.ignore_case ? c.pattern!.toLowerCase() : c.pattern!, hits: string[] = [], missing: string[] = [], unread: string[] = [];
        let done = 0, stopped = false;
        for (const f of look) {
          if (late()) { stopped = true; break; }
          const r = read(f);
          if ("why" in r) { if (r.why !== "does not exist") unread.push(`${f} ${r.why}`); done++; continue; } // a file the change deleted is not in scope
          const hay = c.ignore_case ? (r.lower ??= r.text.toLowerCase()) : r.text, at = hay.indexOf(needle);
          if (at >= 0) hits.push(`${f}:${lineOf(hay, at)}`); else missing.push(f);
          done++; await yieldNow();
        }
        if (stopped && !(c.kind === "pattern_absent" && hits.length)) { res("could_not_run", `time limit: ${done} of ${look.length} changed files in scope were checked before the deadline`); continue; }
        const more = scope.length > look.length ? `; ${scope.length - look.length} more changed files in scope were not read (cap ${STD_EVAL.files})` : "", ur = unread.length ? `; not read: ${unread.slice(0, 3).join(", ")}` : "";
        if (c.kind === "pattern_absent") {
          if (hits.length) res("fail", `found in ${hits.length} file${hits.length === 1 ? "" : "s"}: ${hits.slice(0, STD_EVAL.evidenceHits).join(", ")}${more}${stopped ? " (the deadline stopped the rest)" : ""}`);
          else if (unread.length || more) res("could_not_run", `not found in the ${look.length - unread.length} file(s) read${more}${ur}`);
          else res("pass", `not found in ${look.length} changed file${look.length === 1 ? "" : "s"} in scope`);
        } else if (missing.length) res("fail", `missing from ${missing.length} changed file${missing.length === 1 ? "" : "s"} in scope: ${missing.slice(0, STD_EVAL.evidenceHits).join(", ")}${more}`);
        else if (unread.length || more) res("could_not_run", `present in the ${hits.length} file(s) read${more}${ur}`);
        else res("pass", `present in ${hits.length} changed file${hits.length === 1 ? "" : "s"} in scope: ${hits.slice(0, STD_EVAL.evidenceHits).join(", ")}`);
      }
    } catch (e) { res("could_not_run", `internal error: ${(e as Error).message}`); }
  }
  return out;
}

/** The events of one evaluation: one standards.check per check, then one standards.checked summary. Each is validated with the event log's own
 *  rule first (engine10/events.ts standardsEventError) and dropped with a stderr line if it does not pass, so a bad record never stops the run. */
export function standardsEvents(load: PackLoad, results: StdCheckOutcome[]): { type: "standards.check" | "standards.checked"; data: Record<string, unknown> }[] {
  const n = (r: StdResult): number => results.filter((x) => x.result === r).length;
  return [
    ...results.map((r) => ({ type: "standards.check" as const, data: { ...r } as Record<string, unknown> })),
    { type: "standards.checked" as const, data: { packs: load.packs.map((p) => `${p.name}@${p.version}`), pass: n("pass"), fail: n("fail"), could_not_run: n("could_not_run"), rejected: load.rejected, note: STANDARDS_REPORTED_ONLY } },
  ];
}

/** The after-build observer (hooks.standards, called by engine10/machine.ts right before seal). Reads the packs as the implement stage read them
 *  (the run-directory snapshot) or, with none, as configured now; evaluates them on the change (base..working tree); emits the events. Never throws
 *  and never touches a stage output: a failure prints one stderr line and the run seals exactly as it would have. */
export function standardsHook(p: Parameters<typeof observeStandards>[0], env: NodeJS.ProcessEnv = process.env): Promise<void> | null { try { return standardsConfigured(p.repoDir, env) ? observeStandards(p, env) : null; } catch { return null; } }
export async function observeStandards(p: { repoDir: string; runDir: string; baseSha: string; budgetS: number; changed: () => string[]; emit: (type: string, data: Record<string, unknown>) => void }, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    if (!standardsConfigured(p.repoDir, env)) return;
    const load = readPackSnapshot(p.runDir) ?? loadStandardsPacks(p.repoDir, env, undefined, p.baseSha);
    if (load.packs.length === 0 && load.rejected.length === 0) return;
    const results = await evaluateStandards(p.repoDir, load, { changed: p.changed(), budgetS: Math.min(p.budgetS, stdDeadlineS(env)) });
    for (const e of standardsEvents(load, results)) { const bad = standardsEventError(e.type, e.data); if (bad) process.stderr.write(`loki: standards event dropped: ${bad}\n`); else p.emit(e.type, e.data); }
  } catch (e) { process.stderr.write(`loki: standards checks skipped: ${stdText((e as Error).message, 200)}\n`); }
}
