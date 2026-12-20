// loki-ts/src/engine10/pr_body.ts -- AI marking and DRAFT helpers (ENGINE.md section 4 "Hard cap"). Pure, no I/O. prBody renders the pull request: the result block, then everything else folded, each fact once.
import type { Verdict } from "./types.ts";
import { plainHold, namesAndMore, resultBlock, type RunResult } from "./hold_labels.ts";
import { applyPrTemplate, type ReceiptProof } from "../util/reviewer_brief.ts";
import { proofCardOf } from "../util/receipt_surface.ts";
import { clipWords } from "../util/term_width.ts";
// MARK-1 AI marking helpers (clean, cleanMarked, aiTrailers, aiMarkerLine) live in util/reviewer_brief.ts, outside the engine10 line budget (D29, D33).
export { clean, cleanMarked, aiTrailers, aiMarkerLine, type AiMarkInput, applyPrTemplate, readPrTemplate, receiptProof, type ReceiptProof } from "../util/reviewer_brief.ts";
/** Section 4 PR: "DRAFT when the verdict is not VERIFIED, or when the cap fired." */
export function isDraft(verdict: Verdict, capHit: boolean): boolean { return verdict !== "VERIFIED" || capHit; }
/** One line naming why the PR is a draft; null when it is not a draft. */
export function draftReason(verdict: Verdict, capHit: boolean): string | null {
  if (!isDraft(verdict, capHit)) return null;
  return capHit ? "global cap fired" : `verdict ${verdict}`;
}
// The PR body carries no model-tier line: the product reports Loki's own cost only, never a comparison with another model (the receipt keeps the model).
export interface PrBodySection { name: string; text: string }
/** What holds nothing, for a person: a reviewer's note in its own words, the files outside the request as one line, a known kind in its plain sentence. A
 *  line of the record that has no plain meaning is counted, never printed. */
export function noteLines(rest: readonly string[], more: readonly string[] = []): string[] {
  const outside = rest.filter((l) => l.startsWith("outside stated scope: ")).map((l) => l.slice(22)), out: string[] = []; let technical = 0;
  for (const l of rest) {
    if (l.startsWith("outside stated scope: ")) continue;
    const note = /^reviewer (?:note|finding)[^:]*: (?:[A-Z]+: )?(.+)$/.exec(l), p = note ? null : plainHold(l, { verdict: null, heldByKinds: [] });
    if (note) out.push(`The reviewer noted: ${clipWords(note[1]!, 200)}`); else if (p && p.kind !== "other" && p.kind !== "disclosure" && p.plain !== p.raw) out.push(p.plain); else technical++;
  }
  return [...more, ...new Set(out), ...(outside.length ? [`${outside.length} changed file${outside.length === 1 ? "" : "s"} the request does not name: ${namesAndMore(outside, 4)}`] : []), ...(technical ? [`${technical} technical note${technical === 1 ? " is" : "s are"} in the signed record`] : [])].slice(0, 12);
}
/** "signed" means one thing on every surface: the run's record carries a signature that `loki verify` checks. */
export const signedLine = (runId: string, sha: string | null, signed: boolean | null): string => sha === null ? "This run left no signed record." : `The record of this run is ${signed === false ? "not signed (no signing key was found where it ran)" : "signed"}: sha256:${sha.slice(0, 16)}. Check it with \`loki verify ${runId}\`.`;
/** The tests that fail without the change and pass with it, in one line; "" when that was not shown. */
export function provenByTests(receipt: Record<string, unknown> | null): string {
  const c = proofCardOf(receipt); return c.green ? `Fails without this change and passes with it: ${namesAndMore(c.before.map((b) => `\`${clipWords(b.file, 90)}\``), 3)}` : "";
}
/** The pull request body: warnings a person must see first, the result, the links, then one folded section per topic. With a template of the repository the
 *  sections fill its headings instead. */
export function prBody(i: { result: RunResult; lead: string; links: string; sections: readonly PrBodySection[]; footer: readonly string[]; marker: string | null; template: string | null; proof: ReceiptProof }): string {
  const full = i.sections.filter((x) => x.text.trim() !== ""), fold = (x: PrBodySection): string => `<details><summary>${x.name}</summary>\n\n${x.text.trim().replace(/^## (.*)$/gm, "**$1**")}\n\n</details>`;
  const rest = i.template === null ? full.map(fold).join("\n") : applyPrTemplate(full.map((x) => `## ${x.name}\n${x.text.trim().replace(/^## (.*)$/gm, "**$1**")}\n`).join("\n"), i.template, i.proof);
  return `${i.lead}${[resultBlock(i.result), i.links.trim(), rest.trim(), i.footer.filter(Boolean).join("\n"), i.marker ?? ""].filter(Boolean).join("\n\n")}\n`;
}
