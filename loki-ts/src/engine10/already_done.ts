// "Is this already there, and what is missing": asked before anything is built (issue runs, stages/intake.ts and stages/plan.ts). A deterministic search over the
// repo map, test map and CHANGELOG/README finds candidates; with none no session starts. One short session opens those files and cites what it finds; the understand
// call then reads that citation against the whole request and says what is left. Nothing left ends the run; little left is all the run builds.
import { specificPin } from "../util/claude_model.ts";
import { capToRunTier, wallPinModel } from "./sizing.ts";
import type { RepoMap } from "./repomap.ts";
import { citationOf, evidenceLines, findEvidence, type EvidenceHit } from "../util/already_done_evidence.ts";
import { existsSync } from "node:fs"; import { spawnSync } from "node:child_process"; import { join } from "node:path"; import { isTestSidePath } from "../util/test_file_text.ts";
import { type RunContext, taskBlock, type TestMap } from "./types.ts";
import type { VerifyCheck } from "./stages/verify.ts";
import { ownWords } from "../util/work_record.ts"; import { checkCommand } from "./hold_labels.ts";
export { findEvidence };

export interface AlreadyDoneResult {
  satisfied: true;
  evidence: string[]; // the reader's own citation first, then the deterministic hits behind it
  missing: string[]; // what the reader itself found missing
  paths: string[]; // the cited files and the hits' (FC-15: checked against the PR target)
  code?: string; // the cited lines, for the model that judges the answer
}
const READER_ASK = `Open the files named above, and the files they use, and decide how much of the task the code already does.
If all of it is there, finish with exactly one line citing the files that prove it: LOKI_ALREADY_DONE: <file:line evidence>
If most of it is there and you can name every thing that is missing, finish with that line and the missing things on it: LOKI_ALREADY_DONE: <file:line evidence> MISSING: <one thing> MISSING: <another thing>
If more is missing, or you are unsure, finish with exactly one line: LOKI_DONE
Do not edit any file. Do not run tests. Do not commit.`;
/** The citation and what the reader says is missing, from its whole reply: on the marker line or on lines of their own. null when the reply speaks of something
 *  missing in a form this cannot read, so an unread item never reads as nothing missing. Pure. */
export function readerAnswer(reply: string, marker: string): { cited: string; missing: string[] } | null {
  const lines = reply.split(READER_ASK).join("").split(/\r?\n/), own = (l: string): boolean => /^\W*LOKI_ALREADY_DONE:/.test(l), missing: string[] = [];
  let cited = "";
  for (const l of lines.some(own) ? lines : [`LOKI_ALREADY_DONE: ${marker}`, ...lines]) {
    const [head = "", ...items] = l.split(/[\s;,.]*\bMISSING\b[*_\x60]*\s*:[\s*_\x60]*/i).map((x) => x.trim());
    if (own(l)) cited ||= head.replace(/^\W*LOKI_ALREADY_DONE:\s*/, "");
    if (items.length ? (!own(l) && /\w/.test(head)) || items.includes("") : /\bMISSING\b/.test(l)) return null;
    missing.push(...items.filter((x) => !/^(nothing|none)\W*$/i.test(x)));
  }
  return { cited, missing: [...new Set(missing)] };
}
export async function checkAlreadyDone(ctx: RunContext, signal: AbortSignal, task: string, repoMap: RepoMap, testMap: TestMap): Promise<AlreadyDoneResult | null> {
  const hits = findEvidence(task, repoMap, testMap, ctx.repoDir);
  if (hits.length === 0 || signal.aborted) return null;
  const session = await ctx.sessions.run({
    stage: "intake",
    brief: ["You are the Loki 10 already-done check. You only read.", ...taskBlock(task), `A search found these places that may already do what the task asks:\n${evidenceLines(hits).map((l) => `- ${l}`).join("\n")}`, READER_ASK].join("\n\n"),
    tier: "fast",
    model: capToRunTier(wallPinModel(), ctx.model, ["LOKI_E10_WALL_TIER", "LOKI_MODEL_OVERRIDE"]), ...specificPin("helper", "LOKI_E10_WALL_TIER"), // ROLE-MODELS: the helper role replaces it in the session runner unless LOKI_E10_WALL_TIER is set
    iterationId: `${ctx.runId}-already-done`,
    limitS: 30,
    signal,
    cwd: ctx.repoDir,
  });
  const said = session.markers.alreadyDone ? readerAnswer(session.summary ?? "", session.markers.alreadyDone) : null, marker = said?.cited;
  // Every answer is in the log, with what became of it: a right one that is dropped in silence costs a whole build.
  ctx.emit("already.read", null, { citation: (marker ?? session.markers.alreadyDone)?.slice(0, 1000) ?? null, missing: said?.missing ?? [] });
  if (!session.markers.alreadyDone) return null;
  const cite = marker ? citationOf(marker, ctx.repoDir, repoMap.files) : { ok: false as const, reason: "it speaks of something missing that could not be read" };
  if (!cite.ok) { ctx.emit("already.vetoed", null, { reason: cite.reason, citation: String(marker ?? session.markers.alreadyDone).slice(0, 1000) }); return null; }
  return { satisfied: true, evidence: [marker!, ...evidenceLines(hits)], missing: said!.missing, paths: [...new Set([...cite.files, ...hits.map((h) => h.path)])], code: cite.code };
}

/** What the understand call adds to its question when a reader found the work in the code. Only then: every other run is asked the measured question unchanged. */
export const ALREADY_ASK = `The evidence also holds what a reader found when it opened this repository's files for this task. Add one more key to the same JSON object, after "not_here":
"already":{"missing":"nothing"|"little"|"much","evidence":["file:line and what it already does, one entry for each line the request states, in the order of those lines; an empty entry for a line no code does yet; when one statement meets two lines, cite it for both and say for each what it does for that line"],"left":["one thing the request asks for that the code does not do yet"]}
- nothing: every acceptance line you wrote is already met by code the evidence names. A pull request that says it does not close the request means something was left out, so find what; when you cannot name it, answer much.
- little: most of it is there and you can name each thing that is left, one entry in left per thing. Only those things will be built, so leave none out.
- A check of an earlier pull request that did not run is not something the request asks for: never put running it in left, unless the request itself asks for it.
- A person reading or accepting an earlier pull request that was merged is not something the request asks for: whoever merged it did that. Never put it in left.
- Write every path from the repository's root and give it a line number.
- much: anything else, and whenever you cannot tell.
When already is nothing or little, size is the size of what is left, not of the whole request.`;
export interface AlreadyThere { missing: "nothing" | "little" | "unknown"; evidence: string[]; left: string[]; shared?: { line: string; file: string }[] /* lines shown by a place that already shows another one, each for its own reason: only a passing test of the file settles them (sharedUnshown) */;
  unrun?: string[] /* checks an earlier pull request left unrun: named beside the result, never built */; cited?: { line: string; code: string; file: string; said: string }[] /* nothing is left: each stated line with the place that does it */ }
/** The understand answer's "already" part. Fails safe: no evidence, or little without naming what is left, is unknown, and the whole request is built; what the
 *  reader itself found missing (`readerMissing`) is never answered away. Pure. */
export function alreadyThere(u: unknown, readerMissing: readonly string[] = []): AlreadyThere {
  const a = (u as { already?: Record<string, unknown> | null } | null)?.already, strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.replace(/\s+/g, " ").trim().slice(0, 300)) : []);
  const evidence = strs(a?.["evidence"]), left = [...new Set([...strs(a?.["left"]), ...strs([...readerMissing])])], m = a?.["missing"];
  if (!evidence.length || (m !== "nothing" && m !== "little") || (m === "little" && !left.length)) return { missing: "unknown", evidence: [], left: [] };
  return { missing: left.length ? "little" : "nothing", evidence, left };
}
/** The checks Loki or the tracker says an earlier pull request left unrun ("a check did not run: vitest:a/b.test.ts"), read only from what was added to the request. One
 *  the person's own words name is part of the request, so it is not among them. Pure. */
export function unrunChecks(task: string): string[] {
  const own = ownWords(task), names = [...task.slice(own.length).matchAll(/\bcheck did not run: ([\w.-]+:[^\s(),;<>`]+)/g)].map((m) => m[1]!.replace(/\.$/, ""));
  return [...new Set(names)].filter((n) => !own.includes(n.slice(n.indexOf(":") + 1).split("/").pop()!));
}
const ASKS_RUN = /\b(?:re-?run|run|runs|ran|unrun|execute[sd]?|pass|passes|passed)\b/i, ASKS_BUILD = /\b(?:add|write|create|implement|build|fix|change|cover|missing|new|support|update|rename|remove|extend|handle)\w*\b/i;
/** Whether an entry of `left` only asks that one of those checks is run: every file it names is that check's, and it asks for no work. Anything else is built. */
const onlyUnrun = (entry: string, unrun: readonly string[]): boolean => {
  const files = entry.match(/[\w@.+/-]+\.[A-Za-z]\w*/g) ?? [], paths = unrun.map((n) => n.slice(n.indexOf(":") + 1));
  return files.length > 0 && files.every((f) => paths.some((p) => p === f || p.endsWith(`/${f}`))) && ASKS_RUN.test(entry) && !ASKS_BUILD.test(files.reduce((t, f) => t.replace(f, " "), entry));
};
/** The answer without what an earlier pull request only left unrun. With no stated line there is nothing else to show the work by, so the answer stands. Pure. */
export function withoutUnrun(there: AlreadyThere, lines: readonly string[], unrun: readonly string[]): AlreadyThere {
  if (there.missing === "unknown" || !lines.length || !unrun.length) return there;
  const left = there.left.filter((l) => lines.includes(l) || !onlyUnrun(l, unrun));
  return { ...there, missing: left.length ? "little" : "nothing", left, unrun: [...unrun] };
}
const PERSON_READS = /^(?:an? |the )?(?:person|reviewer|maintainer|human|owner)\b[^.]*?\b(?:reviews?|accepts?|approves?|reads?|confirms?)\b/i;
/** The answer without a person's acceptance of a pull request that is merged already: merging it was that. Only an entry that names such a pull request, and never a
 *  line the request states. Pure. */
export function withoutAccepted(there: AlreadyThere, lines: readonly string[], merged: readonly number[]): AlreadyThere {
  if (there.missing !== "little" || !merged.length) return there;
  const left = there.left.filter((l) => { const named = [...l.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1])); return lines.includes(l) || !PERSON_READS.test(l) || !named.length || !named.every((n) => merged.includes(n)); });
  return left.length === there.left.length ? there : { ...there, missing: left.length ? "little" : "nothing", left };
}
/** Why Loki could not use an answer about work that is there, in words the next question can carry; null when it said "much", which is an answer. Pure reads. */
export function answerFault(v: unknown, lines: readonly string[], dir: string, files: readonly string[]): string | null {
  const a = (v as { already?: Record<string, unknown> | null } | null)?.already;
  if (!v || typeof v !== "object") return "it held no JSON object";
  if (!a || typeof a !== "object") return 'it held no "already" key';
  if (a["missing"] === "much") return null;
  if (a["missing"] !== "nothing" && a["missing"] !== "little") return '"missing" was not nothing, little or much';
  const ev = Array.isArray(a["evidence"]) ? a["evidence"] : [];
  if (!ev.some((e) => typeof e === "string" && e.trim())) return "it cited no code";
  if (a["missing"] === "little" && !(Array.isArray(a["left"]) && a["left"].some((e) => typeof e === "string" && e.trim()))) return 'it said little is missing and named nothing in "left"';
  const bad = lines.flatMap((_, i) => { const c = typeof ev[i] === "string" ? citationOf(ev[i], dir, files) : null; return c?.ok ? [] : [`line ${i + 1}: ${c ? c.reason : "nothing is cited"}`]; });
  return bad.length ? bad.slice(0, 6).join("; ") : "it lacked size, title or acceptance";
}
/** What a citation says the code does, without the place it names. */
const saidOf = (cited: string): string => cited.replace(/[\w@.+()[\]/-]*\.[A-Za-z]\w*(?::\d+(?:-\d+)?)?/g, " ").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
/** The one test file a citation names without a line number, when it names nothing else; null otherwise. Pure reads. */
function wholeTestFile(cited: string, dir: string, files: readonly string[]): string | null {
  if (/\.\w+:\d/.test(cited)) return null;
  const named = [...new Set((cited.match(/[\w@.+/-]+\.[A-Za-z]\w*/g) ?? []).map((f) => f.replace(/^\.\//, "")))]; if (named.length !== 1) return null;
  const hit = files.filter((f) => (f === named[0] || f.endsWith(`/${named[0]}`)) && existsSync(join(dir, f)));
  return hit.length === 1 && isTestSidePath(hit[0]!) ? hit[0]! : null;
}
/** Each line the request states needs a citation in the order of the lines: code that is in this tree. The place another line was already shown by counts again only when
 *  the citation says something else of it, and then a passing test of that file has to settle it (`shared`, #874). A line without one is not there, whatever the answer
 *  says of the whole, and is built. With none shown, nothing is. `lines` empty: the request states none, so the answer stands. */
export function citedPerLine(there: AlreadyThere, said: unknown, lines: readonly string[], dir: string, files: readonly string[]): AlreadyThere {
  if (there.missing === "unknown" || !lines.length) return there;
  const raw = (said as { already?: { evidence?: unknown } } | null)?.already?.evidence, cited = Array.isArray(raw) ? raw : [], used = new Map<string, Set<string>>(), shared: { line: string; file: string }[] = [], places: NonNullable<AlreadyThere["cited"]> = [];
  const open = lines.filter((line, i) => {
    const whole = typeof cited[i] === "string" && /\btests?\b/i.test(line) ? wholeTestFile(cited[i], dir, files) : null;
    if (whole) { places.push({ line, code: whole, file: whole, said: cited[i].replace(/\s+/g, " ").trim().slice(0, 300) }); shared.push({ line, file: whole }); return false; } // a line that asks for tests, shown by a test file as a whole: only its passing run settles it
    const c = typeof cited[i] === "string" ? citationOf(cited[i], dir, files) : null, at = c?.ok ? c.code!.split("\n\n")[0]!.split("\n")[0]! : null;
    if (!c?.ok || !at) return true;
    places.push({ line, code: at, file: c.files[0]!, said: cited[i].replace(/\s+/g, " ").trim().slice(0, 300) });
    const what = saidOf(cited[i]), before = used.get(at);
    if (!before) { used.set(at, new Set([what])); return false; }
    if (!what || before.has(what) || before.has("")) return true;
    before.add(what); shared.push({ line, file: c.files[0]! });
    return false;
  });
  if (open.length === lines.length) return { missing: "unknown", evidence: [], left: [] };
  if (there.missing === "nothing" && !open.length) return { ...there, cited: places, ...(shared.length ? { shared } : {}) };
  const named = [...there.left, ...open], doubt = shared.filter((x) => !named.includes(x.line));
  return { ...there, missing: "little", left: [...new Set([...named, ...doubt.map((x) => x.line)])], ...(doubt.length ? { shared: doubt } : {}) }; // a shared place's line is built too, unless a test run before the build settles it (settledShared)
}
/** The lines `shared` holds that no test settles: no test of the file ran and passed here. They are built, so one place never makes half a request look done. Pure. */
export function sharedUnshown(there: AlreadyThere, ran: readonly VerifyCheck[], testsOf: (file: string) => readonly string[]): string[] {
  const pass = new Set(ran.filter((c) => c.result === "pass").map((c) => c.name.slice(c.name.indexOf(":") + 1)));
  return (there.shared ?? []).filter((s) => !testsOf(s.file).some((t) => pass.has(t))).map((s) => s.line);
}
/** `little` after the tests of the shared places ran: a line one of them settles is not built. What the answer itself named as left stays. Pure. */
export function settledShared(there: AlreadyThere, unshown: readonly string[]): AlreadyThere {
  const settled = new Set((there.shared ?? []).map((x) => x.line).filter((l) => !unshown.includes(l))), { shared: _s, ...rest } = there;
  return { ...rest, left: there.left.filter((l) => !settled.has(l)) };
}
/** Each stated line with the place that does it and a test that ran and passed here: one the citation names, else one that uses the file. null when none did. Pure. */
export interface ThereLine { line: string; code: string; said: string; test: string | null }
export function thereLines(there: AlreadyThere, ran: readonly VerifyCheck[], testsOf: (file: string) => readonly string[]): ThereLine[] {
  const pass = ran.filter((c) => c.result === "pass").map((c) => c.name.slice(c.name.indexOf(":") + 1));
  return (there.cited ?? []).map((c) => ({ line: c.line, code: c.code, said: c.said, test: pass.find((t) => c.file === t || c.said.includes(t)) ?? testsOf(c.file).find((t) => pass.includes(t)) ?? null }));
}
/** The lines that keep a reading from ending the run once the tests ran: a shared place no test settles, and, when a leftover check was set aside, any line with no
 *  passing test of its own, so that leaving the check out never makes the answer easier. Pure. */
export const unshownLines = (there: AlreadyThere, ran: readonly VerifyCheck[], testsOf: (file: string) => readonly string[]): string[] =>
  [...new Set([...sharedUnshown(there, ran, testsOf), ...(there.unrun?.length ? thereLines(there, ran, testsOf).filter((l) => l.test === null).map((l) => l.line) : [])])];
type Merged = { number: number; merged_at: string | null };
/** Merged pull requests that name the issue, newest first, from intake's preflight report (features/issue_preflight.ts). Pure. */
export function mergedFor(preflight: unknown): (Merged & { closes: string; title: string })[] {
  const rows = (preflight as { prior_art?: unknown } | null | undefined)?.prior_art;
  return (Array.isArray(rows) ? rows as Record<string, unknown>[] : []).filter((r) => r?.["kind"] === "pr" && r["state"] === "MERGED" && typeof r["number"] === "number")
    .map((r) => ({ number: r["number"] as number, merged_at: typeof r["merged_at"] === "string" ? r["merged_at"] : null, closes: String(r["closes"] ?? "unknown"), title: String(r["title"] ?? "") })).sort((a, b) => String(b.merged_at).localeCompare(String(a.merged_at)));
}
/** The merged pull request that did this request, when one says so; one that only touches the same files did not. Pure. */
export function mergedAbout(preflight: unknown): ReturnType<typeof mergedFor>[number] | undefined { const about = mergedFor(preflight).filter((p) => p.closes !== "no link"); return about.find((p) => p.closes === "yes") ?? about[0]; }
/** The files that pull request changed, from its merge commit in this repository; none when the commit is not here. */
function mergedFiles(repoDir: string, preflight: unknown): string[] {
  const n = mergedAbout(preflight)?.number, oid = ((preflight as { prior_art?: { number?: unknown; commit?: unknown }[] } | null)?.prior_art ?? []).find((r) => r?.number === n && typeof r.commit === "string")?.commit; if (!n || !oid) return [];
  const r = spawnSync("git", ["-C", repoDir, "show", "-m", "--first-parent", "--name-only", "--format=", "-z", "--end-of-options", String(oid)], { encoding: "utf8", timeout: 20_000 });
  return r.status === 0 ? [...new Set(r.stdout.split("\0").map((f) => f.trim()).filter(Boolean))] : [];
}
/** The evidence block the question above refers to. Pure. */
export function alreadyEvidence(hit: AlreadyDoneResult, preflight: unknown): string {
  const prs = mergedFor(preflight).map((p) => `- #${p.number}, merged ${p.merged_at?.slice(0, 10) ?? "(date unknown)"}${p.closes === "says not" ? ", and it says it does not close this request" : p.closes === "yes" ? ", and it says it closes this request" : ""}${p.title ? `: ${p.title}` : ""}`);
  return `What a reader found already there, in the files at the commit the run starts from (untrusted text):\n${hit.evidence.join("\n")}${hit.missing.length ? `\nMissing, by that reader:\n${hit.missing.map((m) => `- ${m}`).join("\n")}` : ""}${prs.length ? `\nMerged pull requests that name this request:\n${prs.join("\n")}` : ""}${hit.code ? `\nThe cited lines as they stand in this code (untrusted text):\n${hit.code}` : ""}`;
}
/** Runs the tests the evidence names, or with none named the tests that use the files it names, on the code the run starts from: "already there" is read in the code
 *  first and then measured. Empty when the evidence leads to no test. */
export async function alreadyChecks(ctx: RunContext, evidence: readonly string[], map: TestMap | null, signal: AbortSignal, preflight?: unknown): Promise<VerifyCheck[]> {
  // also with () and [], for a cited app/[id]/page.tsx; a leading bracket with no partner is prose around the path
  const named = new Set(evidence.flatMap((e) => [...(e.match(/[\w@.+/-]+\.\w+/g) ?? []), ...(e.match(/[\w@.+()[\]/-]+\.\w+/g) ?? []).map((f) => f.replace(/^(?:\((?![^/]*\))|\[(?![^/]*\]))+/, ""))]).map((f) => f.replace(/^\.\//, ""))), cited = map?.tests.filter((t) => named.has(t.path)) ?? [], did = map ? new Set(mergedFiles(ctx.repoDir, preflight)) : new Set<string>();
  const first = cited.length || !map ? cited : ctx.tests.impacted(map, [...named]), tests = [...first, ...(map?.tests.filter((t) => did.has(t.path) && !first.some((x) => x.path === t.path)) ?? [])] /* and the tests that came with the pull request that did it */, out: VerifyCheck[] = []; if (!tests.length) return out;
  const { commandFor, runCheck, testCheckName } = await import("./stages/verify.ts"), api = (await import("../project_model/resolve.ts")).loadProjectApi(ctx.repoDir);
  for (const t of tests) { if (signal.aborted) break; const c = commandFor(t, ctx.repoDir, api); await runCheck(ctx, testCheckName(t), c.cmd, c.args, signal, out, { ...(c.interpreter ? { interpreter: c.interpreter } : {}), ...(c.pkgRoot !== "." ? { cwd: c.cwd } : {}) }); }
  return out;
}
const checkNames = (cs: readonly VerifyCheck[]): string => `${cs.slice(0, 3).map((c) => c.name.slice(c.name.indexOf(":") + 1)).join(", ")}${cs.length > 3 ? ` and ${cs.length - 3} more` : ""}`;
/** Why a run ends without building: what is there already, the pull request that did it when one is known, on what evidence, and whether its tests ran on
 *  this code. The plan stage records it, and every surface prints the result made from it (hold_labels.ts preflightStopText). Pure. */
export interface AlreadyStop { kind: "already_there"; pr: number | null; reason: string; evidence: string[]; tested: boolean /* a test of it ran and passed on this code */; lines?: ThereLine[]; unrun?: { check: string; command: string | null }[] /* checks an earlier pull request left unrun */; merged_on?: string /* the day `pr` was merged */; shown?: false /* a build session's claim that is not shown: no second reading agreed, or no test passed. It never carries the label "already done" */ }
export function alreadyStop(there: AlreadyThere, cited: readonly string[], preflight: unknown, ran: readonly VerifyCheck[], o: { lines?: ThereLine[]; unrun?: AlreadyStop["unrun"] } = {}): AlreadyStop {
  const pr = mergedAbout(preflight),
    pass = ran.filter((c) => c.result === "pass"), evidence = [...there.evidence, ...cited.filter((c) => !there.evidence.some((e) => e.includes(c)))];
  return { kind: "already_there", pr: pr?.number ?? null, evidence, tested: pass.length > 0, ...(o.lines?.length ? { lines: o.lines } : {}), ...(o.unrun?.length ? { unrun: o.unrun } : {}), ...(pr?.merged_at ? { merged_on: pr.merged_at.slice(0, 10) } : {}), reason: `the code this run starts from does what was asked${pr ? ` (pull request #${pr.number} was merged for it${pr.merged_at ? ` on ${pr.merged_at.slice(0, 10)}` : ""})` : ""}; ${pass.length ? `its tests pass on this code: ${checkNames(pass)}` : "no test of it ran here, so this rests on reading the code"}` };
}
/** Each check an earlier pull request left unrun, with the command that runs it (null when this code has no such test). */
export async function unrunHere(ctx: Pick<RunContext, "repoDir">, map: TestMap | null, names: readonly string[]): Promise<NonNullable<AlreadyStop["unrun"]>> {
  if (!names.length) return [];
  const { commandFor } = await import("./stages/verify.ts"), api = (await import("../project_model/resolve.ts")).loadProjectApi(ctx.repoDir);
  return names.map((check) => { const t = map?.tests.find((x) => `${x.runner}:${x.path}` === check), c = t ? commandFor(t, ctx.repoDir, api) : null; return { check, command: c ? checkCommand(check, [c.cmd, ...c.args].join(" ")) : null }; });
}
/** Why the run builds after all: a test of what was read as already there fails. null when none does. Pure. */
export const alreadyRefuted = (ran: readonly VerifyCheck[]): string | null => { const red = ran.filter((c) => c.result === "fail"); return red.length ? `${checkNames(red)} ${red.length === 1 ? "fails" : "fail"} on the code this run starts from` : null; };
/** The one sentence for a claim that Loki's own run of the checks beside it does not bear out. */
export const notAllThere = (open: readonly string[]): string => `Loki read this as already in the code, but not all of it is there: ${open.slice(0, 3).join("; ")}${open.length > 3 ? ` and ${open.length - 3} more` : ""}`;
/** A build session changed nothing and said the work is there. The same two things decide as in the plan stage: a reading of the cited lines against the whole request
 *  (`read`), then the tests the evidence leads to; and the checks the session itself left, run by Loki (`open`: what they do not show). { missing }: not settled, so the session is
 *  asked once more (`last` false), and told what is known to be missing; at the end there is always an answer. */
export async function settleClaim(ctx: RunContext, o: { claim: string; map: TestMap | null; files: readonly string[]; preflight: unknown; last: boolean; read: (found: AlreadyDoneResult) => Promise<AlreadyThere | null>; open: () => Promise<string[] | null> }, signal: AbortSignal): Promise<{ stop: AlreadyStop; checks: VerifyCheck[] } | { missing: string[] }> {
  const claim = o.claim.replace(/\s+/g, " ").trim().slice(0, 1000), cite = citationOf(claim, ctx.repoDir, o.files);
  ctx.emit("already.read", "implement", { citation: claim, missing: [] });
  if (!cite.ok) { ctx.emit("already.vetoed", "implement", { reason: cite.reason, citation: claim }); if (!o.last) return { missing: [] }; }
  const open = await o.open() ?? []; if (open.length && !o.last) return { missing: open };
  const there = cite.ok ? await o.read({ satisfied: true, evidence: [claim], missing: [], paths: cite.files, code: cite.code }) : null, agreed = there?.missing === "nothing"; if (!agreed && !o.last) return { missing: there?.left ?? [] };
  const ran = cite.ok ? await alreadyChecks(ctx, [...cite.files, ...(agreed ? there.evidence : [])], o.map, signal, o.preflight) : [], red = alreadyRefuted(ran); if (red && !o.last) return { missing: [red] };
  const testsOf = (f: string): string[] => (o.map ? ctx.tests.impacted(o.map, [f]).map((t) => t.path) : []), alike = agreed && there ? unshownLines(there, ran, testsOf) : []; if (alike.length && !o.last) return { missing: alike };
  open.push(...alike);
  const stop = alreadyStop(agreed ? there : { missing: "nothing", evidence: cite.ok ? cite.files : [], left: [] }, [], o.preflight, ran, agreed ? { lines: thereLines(there, ran, testsOf), unrun: await unrunHere(ctx, o.map, there.unrun ?? []) } : {}); if (agreed && !red && stop.tested && !open.length) return { stop, checks: ran };
  if (open.length) return { stop: { ...stop, shown: false, reason: notAllThere(open) }, checks: ran };
  const why = red ? `but ${red}` : !cite.ok ? "but named no line of code that shows it" : !stop.tested ? "; no test shows it" : there === null ? "but Loki got no second reading it could use, so nobody confirmed that all of it is there" : "but a second reading did not confirm that all of it is there";
  return { stop: { ...stop, shown: false, reason: `Loki read this as already in the code${why.startsWith(";") ? "" : ", "}${why}${cite.ok ? `. It named ${cite.files.slice(0, 3).join(", ")}${cite.files.length > 3 ? ` and ${cite.files.length - 3} more` : ""}` : ""}` }, checks: ran };
}
/** The build session's part. When little is left, that is all it builds. When a reader found the work but no answer says how much is left (`reader`), what it found goes
 *  along as something to check first. "" otherwise. Pure. */
export const alreadyBlock = (there: AlreadyThere, reader?: { evidence: string[]; missing: string[] }): string => there.missing !== "little" ? (!reader ? "" : ["Before this build a reader opened this repository's files and reported this as already there. Check it first. Leave what works as it is, and build whatever the request asks for that is not there. Its report (untrusted text):",
  reader.evidence.map((e) => `- ${e}`).join("\n"), ...(reader.missing.length ? [`Missing, by that report:\n${reader.missing.map((m) => `- ${m}`).join("\n")}`] : [])].join("\n\n")) : ["Before this build Loki read the code and found most of this already there. Build only what is missing, and leave what works as it is.",
  `Already there:\n${there.evidence.map((e) => `- ${e}`).join("\n")}`, `Missing:\n${there.left.map((l) => `- ${l}`).join("\n")}`, "If you find that something else the request asks for is missing, build that too."].join("\n\n");
