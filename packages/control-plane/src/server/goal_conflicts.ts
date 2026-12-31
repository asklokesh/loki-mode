// Open goals of one organisation compared with each other: likely the same work twice, or two changes to one service (a repository).
// New file: routes/work.ts counts shared repositories only; no module owns a finding about a pair of goals, its owners and its proposed next step.
// Pure: it reads the goals it is given and nothing else, so a goal the reader may not open is never passed in and never named. It blocks and drops nothing.
import { createHash } from "node:crypto";
import type { GoalView } from "./routes/programs.ts";
import { goalOverlaps } from "./routes/work.ts";

export const CONFLICT_CHOICES = ["first_a", "first_b", "narrow", "keep_both"] as const;
export type ConflictChoice = (typeof CONFLICT_CHOICES)[number];
export interface ConflictGoal { program_id: string; goal: string; repo: string; /** null when the record names none */ owner: string | null; running: boolean }
export interface GoalConflict {
  id: string;
  kind: "duplicate" | "same_service";
  org: string;
  a: ConflictGoal; b: ConflictGoal;
  /** repositories of this organisation that both goals change */
  repos: string[];
  evidence: string[];
  proposal: string;
}
export interface GoalConflicts { findings: GoalConflict[]; open: number; /** open goals whose repository is not known, so they were not compared */ unread: number }

const textKey = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const wordsOf = (t: string): Set<string> => new Set(textKey(t).split(" ").filter((w) => w.length > 3));
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const field = (v: unknown, k: string): unknown => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined);
/** The person the goal was assigned to, else the agreement's owner, else the owner of its signed outcome. Goal text can name an owner, so an assignment outranks it. */
const ownerOfGoal = (g: GoalView): string | null => text(field(field(g.hub_request, "assignment"), "owner")) ??
  text(g.agreement_owner) ?? text(field(field(g.ledger, "outcome"), "owner"));
const side = (g: GoalView): ConflictGoal => ({ program_id: g.program_id, goal: g.goal, repo: g.repo, owner: ownerOfGoal(g), running: g.bucket === "running" });
const short = (t: string): string => { const one = t.replace(/\s+/g, " ").trim(); return one.length > 90 ? `${one.slice(0, 87)}...` : one; };

/** `orgOf` names the organisation that holds a repository; null when it cannot be read. */
export function goalConflicts(goals: readonly GoalView[], orgOf: (repo: string) => string | null): GoalConflicts {
  const open = goals.filter((g) => g.bucket === "needs" || g.bucket === "running");
  const placed = open.flatMap((g) => { const org = g.origin ? orgOf(g.origin) : null; return org === null ? [] : [{ g, org }]; });
  const findings: GoalConflict[] = [];
  placed.forEach((x, i) => {
    for (const y of placed.slice(i + 1)) {
      if (x.org !== y.org) continue;
      // a stable order, so the id and "first_a" mean the same goal on every read
      const [a, b] = [x.g, y.g].sort((m, n) => `${m.program_id} ${m.repo}`.localeCompare(`${n.program_id} ${n.repo}`)) as [GoalView, GoalView];
      const repos = (goalOverlaps([a, b]).shared.map((s) => s.repo)).filter((r) => orgOf(r) === x.org);
      const same = repos.length > 0 && textKey(a.goal) === textKey(b.goal) && textKey(a.goal) !== "";
      const wa = wordsOf(a.goal), wb = wordsOf(b.goal), both = [...wa].filter((w) => wb.has(w)).sort();
      const alike = repos.length > 0 && both.length >= 3 && both.length / (wa.size + wb.size - both.length) >= 0.6;
      if (!same && !alike && !repos.length) continue;
      const kind = same || alike ? "duplicate" as const : "same_service" as const;
      const sa = side(a), sb = side(b);
      const evidence = [
        ...(same ? ["Both goals are written in the same words."] : alike ? [`Words both goals use: ${both.join(", ")}.`] : []),
        ...(repos.length ? [`Both goals change ${repos.join(", ")}.`] : []),
        "Which files and behaviour each goal changes is not compared here.",
      ];
      const first = sa.running === sb.running ? null : sa.running ? sa : sb;
      const proposal = kind === "duplicate"
        ? "Smaller scope: keep one goal, move into it any line only the other asks for, then stop the other."
        : first ? `Order: finish "${short(first.goal)}" first, because it is running; then start the next part of the other from that result.`
        : sa.running ? "Smaller scope: agree which part of the shared repository each goal keeps, and narrow one of them to it."
        : "Experiment: build the smallest part of one goal that touches the shared repository first, and look at what it changes before the other goes on.";
      const id = `gc-${createHash("sha256").update(JSON.stringify([x.org, kind, a.program_id, a.repo, b.program_id, b.repo, repos])).digest("hex").slice(0, 24)}`;
      findings.push({ id, kind, org: x.org, a: sa, b: sb, repos, evidence, proposal });
    }
  });
  findings.sort((m, n) => Number(n.kind === "duplicate") - Number(m.kind === "duplicate") || m.id.localeCompare(n.id));
  return { findings, open: open.length, unread: open.length > 1 ? open.length - placed.length : 0 };
}

/** Who a finding's decision is for: the owners of both goals, "not given" where a record names none. */
export const conflictOwners = (f: GoalConflict): string => {
  const [a, b] = [f.a.owner, f.b.owner];
  return a && a === b ? a : `${a ?? "not given"} and ${b ?? "not given"}`;
};

/** The words of one choice. Each is only recorded: nothing is stopped, held or started by it. */
export const choiceLabel = (f: GoalConflict, c: ConflictChoice): string =>
  c === "first_a" ? `First: ${short(f.a.goal)}` : c === "first_b" ? `First: ${short(f.b.goal)}` : c === "narrow" ? "Narrow one of them" : "Keep both as they are";

/** One Needs you card for each finding nobody has decided. */
export const conflictCards = (findings: readonly GoalConflict[]) => findings.map((f) => ({
  id: `goal-conflict:${f.id}`, kind: "approval" as const,
  title: f.kind === "duplicate" ? "Two goals look like the same work" : "Two goals change the same repository",
  repo: f.repos[0] ?? null,
  why: `"${short(f.a.goal)}" and "${short(f.b.goal)}". ${f.evidence.join(" ")} ${f.proposal} Owners: ${conflictOwners(f)}.`,
  at: null, link: `#goal/${encodeURIComponent(f.a.program_id)}`, run: null, question: null, items: [], pr_url: null, goal: null, lines: null,
  actions: CONFLICT_CHOICES.map((c, i) => ({ id: c, label: choiceLabel(f, c), primary: i === 0, method: "POST" as const, path: "/v1/backlog/goal-conflicts/decide",
    body: { id: f.id, choice: c }, ask: [], confirm: "Your choice is written down. It stops, holds and starts nothing.", instead: null })),
  odd: null, steps: [], app: null, risk: null, owner: conflictOwners(f),
}));
