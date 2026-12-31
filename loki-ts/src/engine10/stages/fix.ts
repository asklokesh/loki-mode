// E-17: Fix rounds (ENGINE.md 4, 16). One fix round is one provider session: the fixed rules, the task, the failing tests with their first error lines and the diff of the files the run changed (no plan, repo map or file list, so the session does not reread the repo). The machine loops [Fix -> Fast verify], calling this stage
// again after each failure; MAX_FIX_ROUNDS caps rounds itself (a 3rd call is a no-op stage.skipped, moving to Seal/NOT PROVEN). Depends on session.ts/verify.ts only through types.ts shapes.
import { withStagePrefix } from "../../features/lean_prefix.ts"; import { FINISH_LINE, fixedRules } from "../../e10ext/context.ts";
import { buildModelNow, buildPin, type Escalation } from "../../runner/router/policy.ts";
import { blindChecks, isBlind } from "../fix_in_run.ts"; import { fileOfCheck } from "../closure.ts";
import { defaultBudgetsOn, MAX_FIX_ROUNDS, type RunContext, type Stage, type StageResult, taskBlock } from "../types.ts";
import { environmentShaped, type FailureGroup } from "../failures.ts";
import { attributedToChange, baseUnattributedOn, type ExogenousAttribution } from "../../runner/repo_profile.ts"; // read only (protected file)
import { hooks } from "../hooks.ts";
import { treeFingerprint } from "../../util/anti_loop.ts";
import { buildFixResumeBrief, currentDiff, failureList, FIX_RUNS_LINE, holdoutNote, runFixSession } from "../../runner/session_resume.ts";
export { FIX_RUNS_LINE } from "../../runner/session_resume.ts";
import { capStopOf, sessionExecutor } from "../session.ts"; import { adjudicateWallConflict, questionCard, siteHints } from "../../util/conflict_resume.ts"; import { briefCtx, type ReadOnlyFile, restoreReadOnly } from "./implement.ts";
import { adviceBlock, neverStopActive, neverStopBrief, runConsult } from "../../features/opus_consult.ts";
import { installOwned } from "../../project_model/install.ts"; import { dirname, join, relative, resolve } from "node:path"; import { packageSuiteSpecs, suiteCmdsOpt } from "../../project_model/package_suite.ts"; import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"; import { loadProjectApi } from "../../project_model/resolve.ts"; import { changedFiles, SECURITY_SCAN } from "../../util/check_result.ts"; // RELEASE D1 attribution (check_result.ts read only)

/** A wall/impacted-test signature, never lint/select-tests (verify.ts's names): E-64 escalates only "on a test failure". */
function isTestFailure(g: FailureGroup): boolean { return !g.signature.startsWith("lint:") && g.signature !== "select-tests"; }

/** Checks whose cmd is a label Loki gave them, not a command in the repository. */
const LOKI_OWN_CHECKS: ReadonlySet<string> = new Set([SECURITY_SCAN, "checklist"]);
const OWN_CHECK_LINE = "This is a check Loki runs itself; the sample is its name, not a command in this repository. Do not search for it: fix what it found and Loki runs it again.";
const NAME_ONLY_LINE = "Loki recorded no command for this failure beyond what the sample shows.";
/** The line under a failure's sample, or null. A stored output path is given only for a section that was read from that file. */
export function howToRerun(g: { signature: string }, check: { name: string; cmd: string; reason?: string; secret_matches?: string[] } | undefined, storedNames: ReadonlySet<string>, storedPath: string | null): string | null {
  const clean = (t: string): string => t.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 600);
  if (LOKI_OWN_CHECKS.has(check?.name ?? g.signature)) {
    const reason = check?.reason ? ` Loki recorded: ${clean(check.reason)}` : "";
    const where = check?.secret_matches?.length ? ` Where: ${clean(check.secret_matches.slice(0, 20).join(", "))}` : "";
    return `${OWN_CHECK_LINE}${reason}${where}`;
  }
  if (!check) return NAME_ONLY_LINE;
  return storedPath && storedNames.has(check.name) ? `full output: ${storedPath}, the part under "== ${check.name} =="` : null;
}
/** howToRerun for each group handed to a round. A group belongs to the failing check whose name leads its signature (machine.ts stillFailing), never to the one at
 *  its position: a verify stopped at its limit keeps the earlier groups beside its own checks. Several failures under one name (checklist) are taken in order. */
export function rerunLines(all: readonly FailureGroup[], groups: readonly FailureGroup[], checks: readonly { name: string; cmd: string; result: string; reason?: string; secret_matches?: string[] }[], storedNames: ReadonlySet<string>, storedPath: string | null): (string | null)[] {
  return groups.map((g) => {
    const led = checks.filter((c) => c.result === "fail" && (g.signature === c.name || g.signature.startsWith(`${c.name} `)));
    const longest = Math.max(0, ...led.map((c) => c.name.length));
    const same = led.filter((c) => c.name.length === longest);
    const nth = all.filter((x) => x.signature === g.signature).indexOf(g);
    return howToRerun(g, same.length > 1 ? same[nth] : same[0], storedNames, storedPath);
  });
}

/** The block of a round that starts again with a different idea (what next: another_approach), in the ESCALATED ROUND paragraph's slot. */
export const stepBackBlock = (summaries: readonly string[]): string => [
  "STEP BACK. Earlier fix rounds took one approach and the failing set did not shrink. Their own summaries:",
  ...(summaries.length ? summaries.map((x, i) => `${i + 1}. ${x.slice(0, 600)}`) : ["(no summary was recorded)"]),
  "Do not continue that approach. Re-read the task and the failures above, write one line that names a different approach, then make it.",
  "Fix the whole class of each failure: every caller and every site of the same pattern, not only the line a failure names.",
].join("\n");
/** The session a fix round resumes. A round with a different idea starts fresh (no session id) on the round's own model. */
export const fixChain = (prior: Record<string, Record<string, unknown> | undefined>, replan: boolean, actualModel: string, runModel: string): { sessionId: string | null; model: string } =>
  replan ? { sessionId: null, model: actualModel } : { sessionId: (prior.fix?.session_id ?? prior.implement?.session_id ?? null) as string | null, model: (prior.fix?.model ?? prior.implement?.model ?? runModel) as string };
export function buildFixBrief(task: string, groups: FailureGroup[], diff: string | null, escalation?: { priorDiagnosis: string | null; stepBack?: string[] }, holdoutFailed = 0, hints: string | null = null, how: readonly (string | null)[] = []): string {
  return withStagePrefix([ // FIXED_RULES leads (the cache-stable prefix implement shares) and FINISH_LINE closes
    fixedRules(), // Z2: same rules block as implement
    ...taskBlock(task),
    "The previous Fast verify run failed. Fix the code these failures name; do not hunt for a different bug and do not edit or delete an existing test. Each sample starts with what Loki ran; where that is not a command you can run, the line under the sample says so:",
    groups.length ? failureList(groups, how).join("\n") : "(no grouped failures were provided)",
    ...(groups.length ? [FIX_RUNS_LINE] : []),
    ...holdoutNote(holdoutFailed),
    `Diff of the files this run changed:\n${diff ?? "(the diff is not available)"}`,
    ...(hints ? [hints] : []),
    ...(escalation?.stepBack ? [stepBackBlock(escalation.stepBack)] : escalation ? [`ESCALATED ROUND: the same failure repeated after your previous fix. Re-read the full failure output above, find the root cause, and do not repeat the earlier approach.\nYour previous diagnosis: ${escalation.priorDiagnosis ?? "(none was recorded)"}`] : []),
    FINISH_LINE,
  ].join("\n\n"));
}
/** RW-03 closure round: the session's brief when the checks pass and the label is still held. The same fixed block and task block lead it, so the
 *  cached prefix is the one implement and the fix rounds share. */
export function buildClosureBrief(task: string, items: readonly { kind: string; why: string }[], diff: string | null, tried?: readonly string[]): string {
  return withStagePrefix([
    fixedRules(),
    ...taskBlock(task),
    "The change passes its checks, but Loki could not yet call it verified. Each item below is what is still open, in Loki's own words. Close every item you can with the smallest change: usually a test that fails without the change and passes with it, or a test that calls the code the item names. Do not weaken, skip or delete an existing test, and do not change behaviour the task did not ask for. If an item cannot be closed by a change in this repository, leave it and say so in one line. Where an item is wrong about the request or the code, change nothing for it and write `DECLINED <number>: <why>`, with the item's number below: the person decides it then.",
    items.length ? items.map((g, i) => `${i + 1}. ${g.kind}\n   ${g.why}`).join("\n") : "(no open item was provided)",
    `Diff of the files this run changed:\n${diff ?? "(the diff is not available)"}`,
    ...(tried ? [stepBackBlock(tried)] : []),
    FINISH_LINE,
  ].join("\n\n"));
}

/** RELEASE D1 (corrected 2026-12-10): which failures a fix round is handed when the base commit could not be measured for them. A check measured on base
 *  keeps today's rule (a compared or named-change check is the change's: source "measured"). A check whose base run could not be measured is attributed
 *  by the package structure: in a package the diff touches, or one that depends on a touched package, it is handed to the round (the change is the likely
 *  cause, and the plain session would have fixed it); in an untouched package that depends on no touched one, it is held as "base not measured, not
 *  attributed to this change" (source "structure"). Where the structure is not knowable (no project model, the check maps to no package, or the edges
 *  are unknown for an untouched one) one judge call answers attributable, not attributable or cannot tell (source "judged"); cannot tell is handed to ONE
 *  fix round at most. The attribution and its source are recorded per check; the label is untouched (seal reads the base attribution, never these). */
export type AttributionVerdict = "attributable" | "not_attributable" | "cannot_tell";
export interface CheckAttribution { verdict: AttributionVerdict; source: "measured" | "structure" | "judged"; reason: string }
/** The structural verdict for one base-unmeasured check: null when the structure cannot decide (judge). `reach` is the touched packages plus their
 *  dependents, null when some package's edges are unknown. The root package "." holds the workspace's own suite, so it is attributable. Pure. */
export function structuralAttribution(pkg: string | null, touched: ReadonlySet<string>, reach: ReadonlySet<string> | null): Exclude<AttributionVerdict, "cannot_tell"> | null {
  if (pkg === null) return null;
  if (pkg === "." || touched.has(pkg) || reach?.has(pkg)) return "attributable";
  return reach ? "not_attributable" : null;
}
export const NOT_ATTRIBUTED_LEAD = "base not measured, not attributed to this change";
export function attributionVerdictsOf(v: unknown, count: number): { n: number; verdict: AttributionVerdict; reason: string }[] | null {
  const xs = (v as { verdicts?: unknown } | null)?.verdicts; if (!Array.isArray(xs)) return null;
  const out = (xs as Record<string, unknown>[]).flatMap((x) => { const n = x?.["n"], a = x?.["attribution"], r = typeof x?.["reason"] === "string" ? (x["reason"] as string).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200) : ""; return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= count && (a === "attributable" || a === "not_attributable" || a === "cannot_tell") && r ? [{ n: n as number, verdict: a as AttributionVerdict, reason: r }] : []; });
  return out.length ? out : null;
}
async function attributeGroups(ctx: Pick<RunContext, "repoDir" | "baseSha" | "runDir" | "emit">, prior: Record<string, Record<string, unknown> | undefined>, groups: FailureGroup[]): Promise<{ groups: FailureGroup[]; held: string[]; attribution: Record<string, CheckAttribution>; cannotTell: string[] }> {
  const verify = prior.verify, names = Array.isArray(verify?.["blocking_checks"]) ? (verify!["blocking_checks"] as unknown[]).map(String) : [], exo = (verify?.["exogenous_attribution"] ?? {}) as Record<string, ExogenousAttribution>;
  const spent = new Set(Array.isArray(prior.fix?.["cannot_tell_handed"]) ? (prior.fix!["cannot_tell_handed"] as unknown[]).map(String) : []);
  const attribution: Record<string, CheckAttribution> = {}, keep: boolean[] = groups.map(() => true), unknown: number[] = [];
  // by signature, never by position: a stopped verify leaves the earlier check's groups beside the new names
  const nameOf = groups.map((g) => names.filter((n) => g.signature === n || g.signature.startsWith(`${n} `)).sort((a, b) => b.length - a.length)[0]);
  groups.forEach((g, i) => {
    const n = nameOf[i], a = n !== undefined ? exo[n] : undefined;
    if (!a || g.carried) return; // no base record (or carried, not rerun): today's rule, handed
    if (attributedToChange(a) || (a.state === "unattributable" && !baseUnattributedOn())) { attribution[n!] = { verdict: "attributable", source: "measured", reason: a.state === "compared" ? "measured on base: new on this change" : "its output names a changed file or symbol" }; return; }
    unknown.push(i);
  });
  if (!unknown.length) return { groups, held: [], attribution, cannotTell: [] };
  let api: ReturnType<typeof loadProjectApi> = null; try { api = loadProjectApi(ctx.repoDir); } catch { api = null; }
  let changed: string[] = []; try { changed = changedFiles(ctx.repoDir, ctx.baseSha); } catch { changed = []; }
  const suiteCwd = new Map<string, string>(); try { for (const sp of packageSuiteSpecs(api, ctx.repoDir) ?? []) suiteCwd.set(sp.name, sp.cwd.replace(/\/+$/, "") || "."); } catch { /* no package suites */ }
  const checks = Array.isArray(verify?.["checks"]) ? (verify!["checks"] as { name?: unknown; cmd?: unknown }[]) : [];
  const pkgOf = (name: string): string | null => {
    const c = suiteCwd.get(name); if (c !== undefined) return c;
    if (!api) return null;
    const cmd = String(checks.find((x) => x?.name === name)?.cmd ?? "");
    // the name's own file first: a package check's command names its files relative to the package
    for (const t of [fileOfCheck(name), ...`${name} ${cmd}`.split(/\s+/)].map((x) => x.replace(/^["'(]+|["',:)]+$/g, "")).filter((x) => x.includes("/") || /\.\w+$/.test(x))) { try { if (existsSync(join(ctx.repoDir, t))) return api.packageRootOf(t) ?? "."; } catch { /* not a path */ } }
    return null;
  };
  const touched = new Set<string>(api ? changed.map((f) => api!.packageRootOf(f) ?? ".") : []);
  let reach: Set<string> | null = null;
  if (api && api.packages().every((p) => api!.dependsOn(p.root) !== null)) { reach = new Set(touched); for (let grew = true; grew;) { grew = false; for (const p of api.packages()) if (!reach.has(p.root) && (api.dependsOn(p.root) ?? []).some((d) => reach!.has(d.replace(/\/+$/, "") || "."))) { reach.add(p.root); grew = true; } } }
  const ask: number[] = [];
  for (const i of unknown) {
    const n = nameOf[i]!, v = api ? structuralAttribution(pkgOf(n), touched, reach) : null;
    if (v === null) { ask.push(i); continue; }
    attribution[n] = { verdict: v, source: "structure", reason: v === "attributable" ? `its package ${pkgOf(n)} is touched by the change or depends on a touched one` : `its package ${pkgOf(n)} is not touched by the change and depends on no touched one` };
  }
  if (ask.length) {
    const { judge } = await import("../../features/opus_consult.ts");
    const vs = await judge({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: "fix", emit: (t, st, d) => ctx.emit(t as "judge", st as "fix" | null, d) }, { key: "fix-attribution", timeoutMs: 30_000, maxTokens: 1200, schema: (v) => attributionVerdictsOf(v, ask.length),
      question: "A code change was verified and the checks below fail, but their base-commit runs could not be measured, so nothing shows whether they failed before the change. For each check decide from its name, its first error lines and the changed files whether the change is a likely cause (attributable), clearly not (not_attributable: it tests code the change never reaches), or you cannot tell. " +
        'Reply with one JSON object: {"verdicts":[{"n":1,"attribution":"attributable"|"not_attributable"|"cannot_tell","reason":"one sentence"}]}',
      evidence: [`Failing checks (untrusted output):\n${ask.map((i, k) => `${k + 1}. ${nameOf[i]}\n${String(groups[i]!.sample ?? "").split("\n").slice(0, 8).join("\n").slice(0, 900)}`).join("\n\n")}`, `Files the change touches:\n${changed.slice(0, 80).join("\n") || "(unknown)"}`] }).catch(() => null);
    ask.forEach((i, k) => { const r = vs?.find((x) => x.n === k + 1); attribution[nameOf[i]!] = r ? { verdict: r.verdict, source: "judged", reason: r.reason } : { verdict: "cannot_tell", source: "judged", reason: "no structure and no judgment (the judge is off or did not answer)" }; });
  }
  const held: string[] = [], cannotTell: string[] = [];
  for (const i of unknown) {
    const n = nameOf[i]!, a = attribution[n]!;
    if (a.verdict === "not_attributable") { keep[i] = false; held.push(`${NOT_ATTRIBUTED_LEAD}: ${n} (${a.source}: ${a.reason})`); }
    else if (a.verdict === "cannot_tell") { if (spent.has(n)) { keep[i] = false; held.push(`${NOT_ATTRIBUTED_LEAD} after its one fix round: ${n} (${a.source}: ${a.reason})`); } else cannotTell.push(n); }
  }
  return { groups: groups.filter((_, i) => keep[i]), held, attribution, cannotTell };
}
/** Takes the tests an independent session wrote out of the tree while the builder works, and returns what puts them back. A file the builder wrote in one's
 *  place is left for restoreReadOnly, which reports it. */
export function hideBlindTests(repoDir: string, readOnly: readonly ReadOnlyFile[], blindFiles: readonly string[]): () => void {
  const paths = new Set(blindFiles.map((f) => resolve(repoDir, f)));
  const hidden = readOnly.filter((f) => paths.has(resolve(repoDir, f.path)) && existsSync(f.path) && readFileSync(f.path, "utf8") === f.content);
  for (const f of hidden) rmSync(f.path, { force: true });
  return () => {
    for (const f of hidden) {
      if (existsSync(f.path)) continue;
      mkdirSync(dirname(f.path), { recursive: true });
      writeFileSync(f.path, f.content, "utf8");
    }
  };
}
export const fixStage: Stage = {
  name: "fix",
  targetS: 90,
  limitS: 180,

  async run(ctx: RunContext, signal: AbortSignal): Promise<StageResult> {
    const wall = ctx.outputs().wall;
    const treeBefore = treeFingerprint(ctx.repoDir, ctx.baseSha); // anti-loop: compared with tree_after in machine.ts
    const ro = (wall?.readOnlyFiles as ReadOnlyFile[] | undefined) ?? [];
    const hide = (): (() => void) => hideBlindTests(ctx.repoDir, ro, ((wall?.files as { path: string }[] | undefined) ?? []).map((f) => f.path)), putBack = hide();
    try {
      return await fixRound(ctx, signal, { treeBefore, ro, putBack, hide });
    } finally {
      putBack();
    }
  },
};
async function fixRound(ctx: RunContext, signal: AbortSignal, { treeBefore, ro, putBack, hide }: { treeBefore: string | null; ro: ReadOnlyFile[]; putBack: () => void; hide: () => () => void }): Promise<StageResult> {
  const prior = ctx.outputs();
  const priorRound = (prior.fix?.round as number | undefined) ?? 0;
  const stepBack = prior.fix?.step_back === true; // what next: another_approach (machine.ts)
  const movedUp = prior.fix?.moved_up as Escalation | undefined; // what next: change_model; the build is on the new model already
  const closure = prior.fix?.closure_pending as { round: number; items: { kind: string; why: string }[] } | undefined; // RW-03: one session on the open items, set by machine.ts closeOpenItems
  if (defaultBudgetsOn() && !stepBack && !movedUp && !closure && priorRound >= MAX_FIX_ROUNDS) { // NO-DEFAULT-BUDGET: the round count bounds the loop only with LOKI_E10_DEFAULT_BUDGETS=1; otherwise machine.ts decides after every check
    return { status: "skipped", data: { round: priorRound }, reason: "fix rounds exhausted" };
  }
  const round = priorRound + 1;

  const task = (prior.intake?.task as string | undefined) ?? "";
  const allGroups: FailureGroup[] = closure ? closure.items.map((i) => ({ signature: i.kind, count: 1, sample: i.why })) : ((prior.verify?.failures_grouped as FailureGroup[] | undefined) ?? []);
  const holdoutFailed = (prior.verify?.holdout_failed as number | undefined) ?? 0;
  const att = closure ? { groups: allGroups, held: [] as string[], attribution: {} as Record<string, CheckAttribution>, cannotTell: [] as string[] } : await attributeGroups(ctx, prior as Record<string, Record<string, unknown> | undefined>, allGroups); // RELEASE D1
  const blind = blindChecks(prior as Parameters<typeof blindChecks>[0]);
  const groups = closure ? att.groups : att.groups.filter((g) => !isBlind(g.signature, blind));
  const withheld = holdoutFailed + att.groups.length - groups.length; // told to the builder as a count, never what they run
  const heldLines = [...new Set([...((prior.fix?.not_proven as string[] | undefined) ?? []), ...att.held])], attData = { ...(Object.keys(att.attribution).length ? { attribution: { ...((prior.fix?.attribution as Record<string, CheckAttribution> | undefined) ?? {}), ...att.attribution } } : {}), cannot_tell_handed: [...new Set([...((prior.fix?.cannot_tell_handed as string[] | undefined) ?? []), ...att.cannotTell])] };
  if (!closure && !groups.length && att.held.length && withheld === 0) return { status: "skipped", data: { ...(prior.fix ?? {}), round: priorRound, not_proven: heldLines, ...attData }, reason: "no failing check is attributed to this change: each one's base could not be measured and the structure or a judgment says the change does not reach it" };
  const how: (string | null)[] = [];
  if (!closure) {
    const checks = Array.isArray(prior.verify?.checks) ? (prior.verify.checks as Parameters<typeof rerunLines>[2]) : [];
    const stored = join(ctx.runDir, "check-failures.txt"); // verify.ts CHECK_FAILURES_FILE
    let names = new Set<string>();
    try { names = new Set([...readFileSync(stored, "utf8").matchAll(/^== (.+) ==$/gm)].map((m) => m[1]!)); } catch { /* no stored output: no path */ }
    // No path when a withheld check failed, handed to this round or not (a full suite's output may hold its text), or in a boxed session (the file is not copied into the box).
    const open = withheld === 0 && prior.verify?.wall_passed !== false && ![...names].some((n) => isBlind(n, blind)) && sessionExecutor(process.env, ctx.provider) !== "box";
    how.push(...rerunLines(allGroups, groups, checks, names, open ? relative(ctx.repoDir, stored) : null));
  }
  const diffStat = currentDiff(ctx.repoDir, ctx.baseSha, 6000, true, installOwned(ctx.repoDir, ctx.outputs().intake?.install_created)); // stat plus bounded hunks every round
  const testFailures = groups.filter(isTestFailure);
  const signatures = groups.filter((g) => !g.carried).map((g) => g.signature).sort().join("|"); // L025: a carried (not rerun) failure never makes a round look repeated
  const repeated = testFailures.length > 0 && prior.fix?.signatures === signatures;
  const actualModel = buildModelNow(ctx);
  const prevDiag = (prior.fix?.diagnosis as string | undefined) ?? null; const chain = fixChain(prior, stepBack || !!closure, actualModel, ctx.model); const carried = (prior.fix?.diagnoses as string[] | undefined) ?? [];
  const effort = hooks.effort?.fix({ model: actualModel, envOnly: environmentShaped(groups.filter((g) => !g.carried)) }); // the first round's effort in every round: a later round that thinks harder closed nothing more in the stored runs
  const sessionBase = { stage: "fix" as const, tier: "development" as const, limitS: fixStage.limitS, signal, cwd: ctx.repoDir, ...suiteCmdsOpt(ctx.repoDir, prior.intake?.testmap), ...(effort ? { effort } : {}), ...buildPin(ctx), ...(movedUp ? { role: "escalate" as const } : {}) };
  const hints = siteHints(ctx); // edit-shape sites, advisory
  // LOKI_E10_OPUS_CONSULT: a round after a never-stop fix conflict (machine.ts kept going instead of BLOCKED) gets the never-stop brief; a red verify after the first round gets the one consult (trigger stop or red-verify)
  const priorConflict = typeof prior.fix?.spec_conflict_reason === "string" && prior.fix?.exit === "spec_conflict" && neverStopActive() ? prior.fix.spec_conflict_reason : null;
  const advice = round >= 2 && !closure && !signal.aborted ? await runConsult({ runDir: ctx.runDir, repoDir: ctx.repoDir, stage: `fix${round}`, trigger: priorConflict ? "stop" : "red-verify", task, evidence: [...(priorConflict ? [`The previous fix round stopped with LOKI_SPEC_CONFLICT: ${priorConflict}`] : []), ...groups.slice(0, 8).map((g) => `(${g.count}x) ${g.signature}\n${g.sample}`)].join("\n\n"), diff: diffStat, code: (() => { try { const b = briefCtx(ctx, "haiku"); return b.packText ?? b.text; } catch { return ""; } })() }) : null;
  const hintsPlus = [hints, ...(priorConflict ? [neverStopBrief(priorConflict, advice)] : adviceBlock(advice))].filter((x): x is string => !!x).join("\n\n") || null; // the consult advice rides the site-hints slot in both the fresh and the resumed brief
  const fullBrief = closure ? buildClosureBrief(task, closure.items, diffStat, stepBack ? carried : undefined) : buildFixBrief(task, groups, diffStat, stepBack ? { priorDiagnosis: prevDiag, stepBack: carried } : repeated ? { priorDiagnosis: prevDiag } : undefined, withheld, hintsPlus, how);
  let r = await runFixSession(ctx, sessionBase, closure ? `${ctx.runId}-closure${closure.round}` : `${ctx.runId}-fix${round}`, (prior.fix?.iteration_ids as string[] | undefined) ?? [], chain, actualModel, fullBrief, buildFixResumeBrief(groups, diffStat, prevDiag, withheld, [...((prior.implement?.tests_reverted as string[] | undefined) ?? []), ...((prior.fix?.tests_reverted as string[] | undefined) ?? [])].map((f) => relative(ctx.repoDir, resolve(ctx.repoDir, f))), hintsPlus, how)); // one session per round: a spec conflict starts no retry; the unchanged-tree rule below decides whether it is believed
  putBack();
  const wd = r.session.markers.specConflict && !r.session.killed ? await adjudicateWallConflict(ctx, { ...sessionBase, iterationId: r.ids[r.ids.length - 1]!, brief: fullBrief }, r.session, ro, { hide }) : null; if (wd) r = { ...r, session: wd.session, ids: [...r.ids, ...wd.ids] }; // FC-WALL-DEFECT-REPORTED-AS-SPEC-CONFLICT
  const testsReverted = restoreReadOnly(ro); // only the Wall is read-only after a fix pass
  const treeAfter = treeFingerprint(ctx.repoDir, ctx.baseSha), conflict =r.session.markers.specConflict && !r.session.killed && treeBefore !== null && treeBefore === treeAfter ? r.session.markers.specConflict : null; // evidence: a claim from a round that edited the tree is work in progress, not an escape from the failure
  ctx.emit("fix.round", "fix", {
    round,
    groups: groups.map((g) => ({ signature: g.signature, count: g.count, sample: g.sample })),
    model: actualModel,
    escalated: movedUp !== undefined,
    fix_resume: r.mode, cache_read_tokens: r.cacheRead,
    ...(movedUp ? { escalation_reason: movedUp.reason, escalation_model: actualModel } : {}),
    ...(withheld > 0 ? { withheld } : {}),
  });

  const card = conflict && !neverStopActive() ? await questionCard(ctx, task, conflict, r.session.summary ?? "", signal) : null; // #746: the plain card, made where the question is raised
  const capStop = capStopOf(r.session.summary), capNote = capStop ? `fix round ${round} stopped by the harness (${capStop}): the failures it was fed are NOT PROVEN fixed` : null; // E5: a runaway or no-edit fix session is a harness stop, never a believed fix
  return {
    status: "completed",
    // Every round's session id, since each round replaces this stage's output.
    data: { round, signatures, diagnosis: r.session.summary ?? null, groups_fed: groups.length + (closure ? 0 : withheld), diff_stat: diffStat, tree_before: treeBefore, tree_after: treeAfter, ...(conflict ? { exit: "spec_conflict", spec_conflict_reason: conflict, ...(card ? { spec_conflict_question: card } : {}) } : {}), killed: r.session.killed, tests_reverted: testsReverted, repeated, model: actualModel,
      ...(capStop ? { session_cap: capStop } : {}), session_caps: [...((prior.fix?.session_caps as string[] | undefined) ?? []), ...(capStop ? [`fix round ${round}: ${capStop}`] : [])], not_proven: [...heldLines, ...(capNote ? [capNote] : [])], ...attData, iteration_ids: r.ids, session_id: r.sessionId, fix_resume: r.mode, ...(r.why ? { fix_resume_why: r.why } : {}),
      diagnoses: [...carried, String(r.session.summary ?? "").slice(0, 600)].filter(Boolean).slice(-6), // the earlier rounds' own summaries, for a round with a different idea
      ...(stepBack ? { another_approach: true } : {}),
      ...(closure ? { closure: closure.round } : {}),
      fix_rounds: [...((prior.fix?.fix_rounds as unknown[] | undefined) ?? []), { round, fix_resume: r.mode, cache_read_tokens: r.cacheRead, ...(stepBack ? { another_approach: true } : {}) }] },
  };
}
export const stage = fixStage;
