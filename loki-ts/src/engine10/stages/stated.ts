// What the pull request says about its effect: who is affected and how (only labelled statements of the request), what a merge sets off, and the run's page in the Hub.
// New file: the pull request and the Hub's "what changed for customers" list (server/customer_effect.ts) read the same labels, and the engine cannot import the server.
import { controlRunLink } from "../../util/run_outputs.ts";
import { ownWords } from "../../util/work_record.ts";
import { maskOutbound, redactSecrets } from "../../util/redact.ts";
import { quoteSafe } from "../hold_labels.ts";
import { runSource } from "../../../../packages/control-plane/src/shipper/ship.ts";

// Only a labelled statement counts. Nothing is inferred from a title, a path or a diff.
const WHO = String.raw`who is affected|who it affects|who this affects|affected (?:users|customers|people)|(?:users|customers) affected`;
const HOW = String.raw`how (?:they are|it is|customers are|users are) affected|how it affects them|(?:customer|user) (?:effect|impact)|effect on (?:customers|users)|what changes for (?:customers|users)`;
const EMPTY = /^(?:|tbd|todo|n\/a|na|unknown|not stated|_no response_|[-?_.]+)$/i;
const unmark = (s: string): string => s.replace(/^\s*(?:[-*+]\s+|\d+\.\s+)/, "").replace(/\*\*|__/g, "").trim();

/** The labelled statements of one text: a "Label: words" line, or a heading of that label and the paragraph under it. Comments, code blocks and quoted lines are not the writer's statement. */
function labelled(text: string, labels: string): string | null {
  const lines = text.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/^[ \t]*(```|~~~)[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, "").split(/\r?\n/).filter((l) => !/^\s*>/.test(l));
  // no two runs of spaces stand next to each other in these, so a long line is read at once
  const inline = new RegExp(`^(?:${labels})(?:\\s*\\?)?\\s*:(.*)$`, "i"), heading = new RegExp(`^#{1,6}\\s+(?:${labels})(?:\\s*\\?)?(?:\\s*:)?\\s*$`, "i");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const plain = unmark(lines[i]!), m = inline.exec(plain);
    if (m) { found.push(m[1]!.trim()); continue; }
    if (!heading.test(plain)) continue;
    const para: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = unmark(lines[j]!);
      if (/^#{1,6}\s/.test(next) || (!next && para.length)) break;
      if (next) para.push(next);
    }
    found.push(para.join(" "));
  }
  const said = [...new Set(found.map((s) => redactSecrets(s.replace(/\s+/g, " ")).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim()).filter((s) => !EMPTY.test(s)))];
  return said.length ? said.join("; ") : null;
}

export interface Said<S extends string = string> { text: string; source: S }
export function statedIn<S extends string>(text: string, source: S): { who: Said<S> | null; how: Said<S> | null } {
  const who = labelled(text, WHO), how = labelled(text, HOW);
  return { who: who === null ? null : { text: who, source }, how: how === null ? null : { text: how, source } };
}

/** The run's own page in the Hub, only at the address a person set for people to open the Hub on (LOKI_CONTROL_PUBLIC_URL); null otherwise. */
export function hubRunPage(env: NodeJS.ProcessEnv, a: { runId: string; runDir: string; repoDir: string }): string | null {
  const set = (env.LOKI_CONTROL_PUBLIC_URL ?? "").trim();
  if (env.LOKI_CONTROL === "0" || !set) return null;
  try {
    const u = new URL(set);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return controlRunLink(`${u.origin}${u.pathname}`, a.repoDir, a.runId, runSource(a.runDir, a.repoDir));
  } catch { return null; }
}

/** The pull request's lines on effect. task: the request as intake recorded it; what a continued run added to it is not the writer's statement. */
export function effectSection(task: string, page: string | null = null, share = true): string {
  // the words may name customers: they are copied only where `share` says this repository may hold them, and no image or named link is drawn from them
  const s = statedIn(ownWords(task), "request"), say = (x: Said | null): string => (!x ? "not stated in the request" : share ? quoteSafe(maskOutbound(x.text)).replace(/!\[/g, "!\u200b[").replace(/\]\(/g, "]\u200b(").slice(0, 500) : "stated in the request, not copied here because this repository is not read as private");
  return [`**Who is affected:** ${say(s.who)}`, `**How they are affected:** ${say(s.how)}`,
    "**After the merge:** this run deploys nothing. Whether the repository's own pipeline deploys on a merge is not known here.",
    ...(page ? [`**In the Hub:** ${page}`] : [])].join("\n\n");
}
