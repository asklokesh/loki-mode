// One sort of all open issues of a repository: ready, needs one answer, too big, same as another, or not for an agent. No model call.
// New file: nothing owns a sort of all open issues (triage.ts routes one item and is left as it is).
import { deliverables, parseItems } from "./decompose.ts";
import { triageItem, type RepoSignals } from "./triage.ts";

export type Group = "ready" | "ask" | "split" | "not" | "same";
export interface Sorted { issue: string; title: string; grp: Group; reason: string; question: string | null; same_as: string | null }
export interface SweepItem { issue: string; title: string; body: string; labels: readonly string[]; by_member: boolean }

const OUTSIDE = "written by someone outside the organisation; a person reads it first";
const titleKey = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function sortBacklog(items: readonly SweepItem[], repo?: RepoSignals): Sorted[] {
  const older = new Map<string, string>();
  const byAge = [...items].sort((a, b) => Number(a.issue) - Number(b.issue));
  const out = new Map<string, Sorted>();
  for (const it of byAge) {
    const row = (grp: Group, reason: string, question: string | null = null, same_as: string | null = null): void => void out.set(it.issue, { issue: it.issue, title: it.title, grp, reason, question, same_as });
    if (!it.by_member) { row("not", OUTSIDE); continue; }
    const key = titleKey(it.title), first = key ? older.get(key) : undefined;
    if (first !== undefined) { row("same", `the same title as issue ${first}`, null, first); continue; }
    if (key) older.set(key, it.issue);
    const t = triageItem({ title: it.title, body: it.body, labels: it.labels }, repo);
    if (t.class === "human") row("not", t.reason);
    else if (t.class === "spec") row("ask", t.reason, t.rule === "vague" ? "Which file, function, value or expected result should change?" : "What result do you expect, so that it can be checked?");
    else if (t.rule !== "label" && deliverables(`${it.title}\n\n${it.body}`, it.labels.map((l) => l.trim().toLowerCase())).large) {
      const parts = parseItems(it.body).slice(0, 8).map((p) => p.slice(0, 80)).join("; ");
      row("split", parts ? `${t.reason.replace(/; .*\)$/, ")")}. Parts: ${parts}` : t.reason);
    } else row("ready", t.reason);
  }
  return items.map((it) => out.get(it.issue)!);
}

/** What a standing take starts next: issues written by a member, in the groups named, oldest first, never one already taken. */
export function pickForTake(sorted: readonly Sorted[], items: readonly SweepItem[], groups: readonly Group[], n: number, taken: ReadonlySet<string>): Sorted[] {
  const member = new Set(items.filter((i) => i.by_member).map((i) => i.issue));
  return sorted
    .filter((s) => groups.includes(s.grp) && member.has(s.issue) && !taken.has(s.issue))
    .sort((a, b) => Number(a.issue) - Number(b.issue))
    .slice(0, Math.max(0, n));
}
