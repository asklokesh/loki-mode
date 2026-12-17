// INTEL-3: reviewer-first PR body, pure rendering from data the engine already holds. Order: what was asked, what changed, how it was tested, NOT PROVEN, receipt. Absent data
// prints "not recorded", never a number. Task text is untrusted: truncated, never executed.
import { fragmentNoticeLine } from "../project_model/conventions.ts";
import { noteOf } from "../util/base_guard.ts";
import { getVersion } from "../version.ts"; import { parseSliceHead } from "../util/run_outputs.ts";
import { ALREADY_FAILING_ON_BASE, checkResultLabel } from "../util/check_result.ts"; import { aweOn, proofCardOf } from "../util/receipt_surface.ts"; import { intentLine, stripTemplate } from "../util/intent_card.ts"; import { WALL_FILE } from "./commit_filter.ts";
export interface ReviewerBodyInput {
  verdict: string; draftReason: string | null; notProven: string[];
  receiptPath: string | null; receiptSha256: string | null; signed: boolean | null; runId: string;
  outputs: Partial<Record<string, Record<string, unknown>>>; sealAccuracy?: string | null; // the receipt's signed accuracy line (GAME10-03c), absent when nothing was measured
  receipt?: Record<string, unknown> | null; // AWE-3: the sealed receipt.json; adds the proof, conventions and cost sections (LOKI_AWE_LIVE_COST=0 or no receipt: byte-identical body)
}
const MAX_CRITERIA = 8, MAX_FILES = 10, MAX_CMDS = 5, W = 160;
const clip = (s: string): string => (s.length > W ? `${s.slice(0, W - 3)}...` : s);
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const more = (all: string[], max: number): string[] => [...all.slice(0, max), ...(all.length > max ? [`(+${all.length - max} more)`] : [])];
const isItem = (l: string): boolean => /^([-*+]|\d+[.)])\s+/.test(l);
function acceptance(all: string[]): string[] {
  const at = all.findIndex((l) => /^#+\s*acceptance criteria/i.test(l));
  const rest = all.slice(at + 1), end = rest.findIndex((l) => /^#+\s/.test(l)), sect = end < 0 ? rest : rest.slice(0, end);
  return at >= 0 && sect.some(isItem) ? sect : all; // the issue's own acceptance section is the contract when it has items
}
function criteria(task: string): string[] {
  const kept = stripTemplate(task.split("\n").map((l) => l.trim()).filter(Boolean)), lines = acceptance(kept); if (kept.every((l) => /^#+\s/.test(l))) return []; // nothing but template text was left
  const items = lines.filter((l) => /^([-*+]|\d+[.)])\s+/.test(l)).map((l) => l.replace(/^([-*+]|\d+[.)])\s+(\[[ xX]\]\s*)?/, "")), numbered = items.length > 0 ? [] : inlineCriteria(kept);
  return more((items.length > 0 ? items : numbered.length > 0 ? numbered : lines.slice(0, 1)).map(clip), MAX_CRITERIA);
}
/** FireLater#21: a slice task carries its criteria on one line, "Acceptance criteria: (1) a; (2) b" (issues_epic.ts sliceTask keeps a slice one paragraph per
 *  field); split at each "; (k+1) " in sequence so a ";" inside a criterion stays. [] when the task has no such line. */
function inlineCriteria(lines: string[]): string[] {
  const l = lines.find((x) => /^acceptance criteria:\s*\(1\)\s/i.test(x)); if (!l) return [];
  const out: string[] = []; let rest = l.replace(/^acceptance criteria:\s*\(1\)\s*/i, "");
  for (let k = 2; ; k++) { const i = rest.indexOf(`; (${k}) `); if (i < 0) { out.push(rest.trim()); break; } out.push(rest.slice(0, i).trim()); rest = rest.slice(i + `; (${k}) `.length); }
  return out.filter(Boolean);
}
function tested(o: ReviewerBodyInput["outputs"]): string[] {
  if (!o.verify) return ["- Tests: not recorded"];
  const checks = arr<{ name: string; cmd: string; result: string; n?: number }>(o.verify["checks"]);
  const by = (r: string): number => checks.filter((c) => c.result === r).length;
  const ran = checks.reduce((n, c) => n + (typeof c.n === "number" ? c.n : 0), 0);
  const preRed = new Set(arr<string>(o.verify["pre_red_checks"])), red = (c: { name: string; result: string }): boolean => c.result === "fail" && preRed.has(c.name), onBase = checks.filter(red).length, out = [`- Checks: ${by("pass")} passed, ${by("fail") - onBase} failed, ${by("not_run")} not run, ${by("flaky")} flaky${ran > 0 ? ` (${ran} individual tests counted)` : ""}${onBase > 0 ? `; ${onBase} ${ALREADY_FAILING_ON_BASE.split(",")[0]}` : ""}`];
  out.push(...more(checks.map((c) => `- Command: \`${clip(c.cmd)}\` -> ${checkResultLabel(c.result, red(c))}`), MAX_CMDS));
  const base = o.wall?.["base_run"] as { fail?: number; pass?: number } | undefined;
  const wfiles = arr<{ path: string }>(o.wall?.["files"]).map((f) => f.path.split("/").pop() ?? f.path);
  if (wfiles.length > 0) {
    const after = checks.filter((c) => wfiles.some((f) => c.name.endsWith(f)));
    out.push(`- Target tests (written before the fix): ${wfiles.join(", ")}`);
    out.push(`- Before the fix: ${base && typeof base.fail === "number" ? `${base.fail} failing, ${base.pass ?? 0} passing on base` : "not recorded"}; after: ${after.length > 0 ? after.map((c) => c.result).join(", ") : "not recorded"}`);
  }
  return out;
}
const fence = (l: string): string => l.replace(/`{3,}/g, "'''");
/** AWE-2 in the PR: the same facts as the terminal proof card, from receipt.json; a "no" or "not run" proof is never written as shown. */
export function proofSection(receipt: Record<string, unknown>): string[] {
  const c = proofCardOf(receipt), L = ["## The proof"];
  if (!c.green) L.push(`- Fail-then-pass proof: ${c.state} (${c.why})`);
  else for (const b of c.before) L.push(b.step ? `- Before: proof step \`${clip(b.file)}\` fails in a copy of the checkout without the change${b.lines.length ? ", with:" : " (output line not recorded)"}` : (b.lines.length ? `- Before: \`${clip(b.file)}\` fails on the base code with:` : `- Before: \`${clip(b.file)}\` fails on the base code (output line not recorded)`), ...(b.lines.length ? ["  ```text", ...b.lines.map((l) => `  ${fence(l)}`), "  ```"] : []), b.step ? "- After: passes on the change" : "- After: passes");
  return [...L, ""];
}
/** D6: what seal reran, with seconds, from receipt.json (steps of 5 s or more, and any reused result). */
export function sealStepLines(receipt: Record<string, unknown> | null | undefined): string[] {
  const s = (Array.isArray(receipt?.["seal_steps"]) ? (receipt!["seal_steps"] as { step?: unknown; seconds?: unknown; reused?: unknown }[]) : []).filter((x) => typeof x.step === "string" && typeof x.seconds === "number" && ((x.seconds as number) >= 5 || x.reused === true));
  return s.length ? [`- Seal reran: ${s.map((x) => (x.reused === true ? `${clip(x.step as string)} (reused, tree and script unchanged)` : `${clip(x.step as string)} ${Math.round(x.seconds as number)} s`)).join("; ")}`] : [];
}
/** AWE-3: the repo conventions the run followed, from receipt.json. */
export function conventionsSection(receipt: Record<string, unknown>): string[] {
  const cv = receipt["conventions"] as { formatted?: { tool?: unknown; files?: unknown }[]; release_note?: unknown } | undefined, L = ["## Conventions followed"];
  for (const f of Array.isArray(cv?.formatted) ? cv!.formatted : []) if (typeof f.tool === "string" && Array.isArray(f.files)) L.push(`- Formatted with the repo's ${clip(f.tool)}: ${more(f.files.filter((x): x is string => typeof x === "string").map(clip), MAX_FILES).join(", ")}`);
  if (typeof cv?.release_note === "string") L.push(`- Release note added: ${clip(cv.release_note)}`);
  return [...L, ...(L.length === 1 ? ["- none recorded on the receipt"] : []), ""];
}
/** AWE-3: this run's own total cost, from receipt.json. A null cost reads "not measured", a partly priced run says so, an unmetered zero is never a real $0.00. */
export function costSection(receipt: Record<string, unknown>): string[] {
  const c = (receipt["cost"] ?? {}) as { usd?: unknown; source?: unknown; partial_usd?: unknown; measured_sessions?: unknown; total_sessions?: unknown };
  const t = c.source === "cli-invoker-unmetered" ? "not measured (this invoker records no cost)" : typeof c.usd === "number" && Number.isFinite(c.usd) ? `$${c.usd.toFixed(2)}` : typeof c.measured_sessions === "number" && c.measured_sessions > 0 && typeof c.partial_usd === "number" ? `partial: $${c.partial_usd.toFixed(2)} for ${c.measured_sessions} of ${typeof c.total_sessions === "number" ? c.total_sessions : c.measured_sessions} sessions` : "not measured";
  return ["## Cost", `- Total: ${t} (this run's own spend, from the receipt)`, ""];
}
export function renderReviewerBody(i: ReviewerBodyInput, env: NodeJS.ProcessEnv = process.env, version: string = getVersion()): string {
  const task = typeof i.outputs.intake?.["task"] === "string" ? (i.outputs.intake["task"] as string) : "", title = typeof i.outputs.intake?.["title"] === "string" ? (i.outputs.intake["title"] as string) : "";
  const changed = arr<string>(i.outputs.verify?.["changed_files"]).filter((f) => !WALL_FILE.test(f)), /* the commit stage drops Wall files, so they are not in the diff */ planned = arr<string>(i.outputs.plan?.["relevant_files"]);
  const files = changed.length > 0 ? changed.map((f) => `- ${f}`) : planned.length > 0 ? [`- Files in scope (planned, no diff recorded): ${planned.slice(0, MAX_FILES).join(", ")}${planned.length > MAX_FILES ? ` (+${planned.length - MAX_FILES} more)` : ""}`] : [], planText = i.outputs.plan?.["plan"];
  const line1 = (task.split("\n")[0] ?? "").trim(), why = parseSliceHead(line1)?.title || line1 || title || (typeof planText === "string" ? (planText.split("\n").find((l) => l.trim()) ?? "") : ""); // the whole first line (intake's title is a 72-character cut); a slice's own title without its "Slice s2 of 4 for" header
  const il = intentLine(i.outputs.plan?.["intent_card"]), cr = task ? criteria(task).map((c) => `- ${c}`) : [], asked = cr.length > 0 ? cr : il ? [`- ${clip(il)}`] : []; // the intent line stands in only when the issue left nothing but template text
  const L = ["## What the issue asked", ...(asked.length > 0 ? asked : ["- not recorded"]), "", "## What changed and why", `- Why: ${why ? clip(why) : "not recorded"}`, ...(files.length > 0 ? more(files, MAX_FILES) : ["- Files in scope: not recorded"]), ...(typeof (i.outputs.implement?.["scaffold"] as { path?: unknown } | undefined)?.path === "string" ? [`- ${fragmentNoticeLine((i.outputs.implement!["scaffold"] as { path: string }).path)}`] : []), ""];
  const rc = i.receipt && aweOn("LOKI_AWE_LIVE_COST", env) ? i.receipt : null; if (rc) L.push(...conventionsSection(rc));
  L.push("## How it was tested", `- Verdict: ${i.verdict}${i.draftReason ? ` (DRAFT: ${i.draftReason})` : ""}`, ...(noteOf(i.outputs.intake) ? [`- Note: ${noteOf(i.outputs.intake)}`] : []), ...tested(i.outputs), ...sealStepLines(i.receipt), "", ...(rc && aweOn("LOKI_AWE_PROOF_CARD", env) ? proofSection(rc) : [])); // FC-15: unclipped, the evidence paths are the point
  const wp = i.outputs.seal?.["wall_published"] as { files?: unknown; cmds?: unknown } | undefined; if (arr<string>(wp?.files).length > 0) L.push("## Acceptance tests", "Published in this branch: the Wall tests that ran and passed in verify.", ...arr<string>(wp?.files).map((f) => `- ${clip(f)}`), ...arr<string>(wp?.cmds).map((c) => `- Run: \`${clip(c)}\``), ""); /* FC-VERIFIED-PR-WITHOUT-ITS-TEST */ L.push("## NOT PROVEN", ...(i.notProven.length > 0 ? i.notProven.map((p) => `- ${p}`) : ["- none"]), "");
  if (rc) L.push(...costSection(rc));
  L.push("## Receipt", `- Digest: ${i.receiptSha256 ? `sha256:${i.receiptSha256}` : "not recorded"}${i.signed === null ? "" : i.signed ? " (signed)" : " (UNSIGNED)"}`, ...(i.sealAccuracy ? [`- ${i.sealAccuracy}`] : []));
  const rel = /(?:^|\/)(\.loki\/runs\/[^/]+\/receipt\.json)$/.exec(i.receiptPath ?? "")?.[1]; if (rel) L.push(`- File: ${rel}`); // repo-relative only: an absolute local path never goes into a public PR
  L.push(`- Verify: \`loki verify ${i.runId}\``);
  if (i.verdict === "VERIFIED") L.push(`- On another machine: the Proof passport in the Loki receipt comment (when issued) verifies offline (\`loki verify --pubkey pubkey.jwk receipt.dsse.json\`)${/^\d+\.\d+\.\d+/.test(version) ? "; or add this step to a workflow:" : "; or add the receipt-check action"}`);
  else L.push(`- On another machine: the author runs \`loki proof bundle ${i.runId}\`; the reviewer runs \`loki verify --pubkey pubkey.jwk receipt.json\`${/^\d+\.\d+\.\d+/.test(version) ? " or adds this step to a workflow:" : " or adds the receipt-check action"}`);
  if (/^\d+\.\d+\.\d+/.test(version)) L.push(`- \`uses: asklokesh/loki-mode/.github/actions/receipt-check@v${version}\``);
  if (env["LOKI_PR_FOOTER"] !== "0") L.push("", `${i.verdict === "VERIFIED" && !i.draftReason ? "Built and verified with" : "Built with"} Loki Mode: https://github.com/asklokesh/loki-mode`); // static text, no network call, no telemetry
  return `${L.join("\n")}\n`;
}
