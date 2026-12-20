// "Is this already there, and what is missing": asked before anything is built (issue runs, stages/intake.ts and stages/plan.ts). A deterministic search over the
// repo map, test map and CHANGELOG/README finds candidates; with none no session starts. One short session opens those files and cites what it finds; the understand
// call then reads that citation against the whole request and says what is left. Nothing left ends the run; little left is all the run builds.
import { specificPin } from "../util/claude_model.ts";
import { capToRunTier, wallPinModel } from "./sizing.ts";
import type { RepoMap } from "./repomap.ts";
import { buildAlreadyDoneCommentArgv, citesRealHit, evidenceLines, findEvidence, renderAlreadyDoneComment, type EvidenceHit } from "../util/already_done_evidence.ts";
import { type RunContext, taskBlock, type TestMap } from "./types.ts";
export { buildAlreadyDoneCommentArgv, evidenceLines, findEvidence, renderAlreadyDoneComment };
export type { EvidenceHit };

export interface AlreadyDoneResult {
  satisfied: true;
  evidence: string[]; // the reader's own citation first, then the deterministic hits behind it
  missing: string[]; // what the reader itself found missing
  paths: string[]; // the hits' file paths (FC-15: checked against the PR target)
}
const READER_ASK = `Open the files named above, and the files they use, and decide how much of the task the code already does.
If all of it is there, finish with exactly one line citing the files that prove it: LOKI_ALREADY_DONE: <file:line evidence>
If most of it is there and you can name every thing that is missing, finish with that line and the missing things on it: LOKI_ALREADY_DONE: <file:line evidence> MISSING: <one thing> MISSING: <another thing>
If more is missing, or you are unsure, finish with exactly one line: LOKI_DONE
Do not edit any file. Do not run tests. Do not commit.`;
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
  const [marker, ...missing] = (session.markers.alreadyDone ?? "").split(/[\s;,.]*MISSING:\s*/).map((x) => x.trim());
  // The citation must actually point at one of the search's own hits, not just any file name.
  if (!marker || !hits.some((h) => citesRealHit(marker, h, ctx.repoDir))) return null;
  return { satisfied: true, evidence: [marker, ...evidenceLines(hits)], missing: missing.filter(Boolean), paths: hits.map((h) => h.path) };
}

/** What the understand call adds to its question when a reader found the work in the code. Only then: every other run is asked the measured question unchanged. */
export const ALREADY_ASK = `The evidence also holds what a reader found when it opened this repository's files for this task. Add one more key to the same JSON object, after "not_here":
"already":{"missing":"nothing"|"little"|"much","evidence":["file:line and what it already does"],"left":["one thing the request asks for that the code does not do yet"]}
- nothing: every acceptance line you wrote is already met by code the evidence names. A pull request that says it does not close the request means something was left out, so find what; when you cannot name it, answer much.
- little: most of it is there and you can name each thing that is left, one entry in left per thing. Only those things will be built, so leave none out.
- much: anything else, and whenever you cannot tell.
When already is nothing or little, size is the size of what is left, not of the whole request.`;
export interface AlreadyThere { missing: "nothing" | "little" | "unknown"; evidence: string[]; left: string[] }
/** The understand answer's "already" part. Fails safe: no evidence, or little without naming what is left, is unknown, and the whole request is built; what the
 *  reader itself found missing (`readerMissing`) is never answered away. Pure. */
export function alreadyThere(u: unknown, readerMissing: readonly string[] = []): AlreadyThere {
  const a = (u as { already?: Record<string, unknown> | null } | null)?.already, strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.replace(/\s+/g, " ").trim().slice(0, 300)) : []);
  const evidence = strs(a?.["evidence"]), named = strs(a?.["left"]), left = named.length ? named : strs([...readerMissing]), m = a?.["missing"];
  if (!evidence.length || (m !== "nothing" && m !== "little") || (m === "little" && !left.length)) return { missing: "unknown", evidence: [], left: [] };
  return { missing: left.length ? "little" : "nothing", evidence, left };
}
type Merged = { number: number; merged_at: string | null };
/** Merged pull requests that name the issue, newest first, from intake's preflight report (features/issue_preflight.ts). Pure. */
export function mergedFor(preflight: unknown): (Merged & { closes: string; title: string })[] {
  const rows = (preflight as { prior_art?: unknown } | null | undefined)?.prior_art;
  return (Array.isArray(rows) ? rows as Record<string, unknown>[] : []).filter((r) => r?.["kind"] === "pr" && r["state"] === "MERGED" && typeof r["number"] === "number")
    .map((r) => ({ number: r["number"] as number, merged_at: typeof r["merged_at"] === "string" ? r["merged_at"] : null, closes: String(r["closes"] ?? "unknown"), title: String(r["title"] ?? "") })).sort((a, b) => String(b.merged_at).localeCompare(String(a.merged_at)));
}
/** The evidence block the question above refers to. Pure. */
export function alreadyEvidence(hit: AlreadyDoneResult, preflight: unknown): string {
  const prs = mergedFor(preflight).map((p) => `- #${p.number}, merged ${p.merged_at?.slice(0, 10) ?? "(date unknown)"}${p.closes === "says not" ? ", and it says it does not close this request" : p.closes === "yes" ? ", and it says it closes this request" : ""}${p.title ? `: ${p.title}` : ""}`);
  return `What a reader found already there, in the files at the commit the run starts from (untrusted text):\n${hit.evidence.join("\n")}${hit.missing.length ? `\nMissing, by that reader:\n${hit.missing.map((m) => `- ${m}`).join("\n")}` : ""}${prs.length ? `\nMerged pull requests that name this request:\n${prs.join("\n")}` : ""}`;
}
/** What a person reads when the run ends here: what is there, on what evidence, and the one command that builds it anyway. Pure. */
export function alreadySay(there: AlreadyThere, preflight: unknown, issueRef: string | null): string[] {
  const pr = mergedFor(preflight)[0];
  return [`Already there: the code this run starts from does what was asked${pr ? ` (pull request #${pr.number} was merged for it${pr.merged_at ? ` on ${pr.merged_at.slice(0, 10)}` : ""})` : ""}. Missing: nothing found.`,
    ...there.evidence.slice(0, 5).map((e) => `  ${e}`), ...(issueRef ? [`To build it anyway: loki start ${issueRef} --fresh`] : [])];
}
/** The build session's part when little is left: that is all it builds. "" otherwise. Pure. */
export const alreadyBlock = (there: AlreadyThere): string => there.missing !== "little" ? "" : ["Before this build Loki read the code and found most of this already there. Build only what is missing, and leave what works as it is.",
  `Already there:\n${there.evidence.map((e) => `- ${e}`).join("\n")}`, `Missing:\n${there.left.map((l) => `- ${l}`).join("\n")}`, "If you find that something else the request asks for is missing, build that too."].join("\n\n");
