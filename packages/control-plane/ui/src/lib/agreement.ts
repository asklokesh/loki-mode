// What a goal's agreement says, in plain words, and whether its deadline needs a person. Plain TypeScript with no browser code, because the Needs you list on the
// server reads the same function. The types mirror loki-ts/src/plan/record.ts, which cannot be imported here (it needs node types).

export interface AgreementCondition { id: string; text: string; case_deadline_s?: number; observe_s?: number; source?: string }
export type ConditionState = "met" | "missed" | "unknown";
export interface AgreementTerms {
  conditions?: AgreementCondition[]; requester?: string; owner?: string; customers?: string[]; baseline?: string; deadline?: string;
  constraints?: string[]; exceptions?: string[]; reversal?: string;
}
export interface Agreement extends AgreementTerms {
  goal_sha256: string;
  approval?: { state: "approved" | "not_approved_by_person"; via: "terminal" | "queue" | "webhook" | "hub"; at: string };
}
/** Readings by condition id. A condition without one is unknown. */
export type Readings = Readonly<Record<string, { source: string; met: boolean }>>;

export const NOT_GIVEN = "not given";
export const agreementOwner = (t: AgreementTerms): string | null => t.owner ?? t.requester ?? null;
/** met or missed only when a reading from the condition's named source says so (record.ts conditionState). */
export const conditionState = (c: AgreementCondition, reading?: { source: string; met: boolean } | null): ConditionState =>
  !c.source || !reading || reading.source !== c.source ? "unknown" : reading.met ? "met" : "missed";

export function spanWords(seconds: number): string {
  const [n, unit] = seconds >= 172800 ? [seconds / 86400, "day"] : seconds >= 7200 ? [seconds / 3600, "hour"] : seconds >= 120 ? [seconds / 60, "minute"] : [seconds, "second"];
  const whole = Math.floor(n);
  return `${whole} ${unit}${whole === 1 ? "" : "s"}`;
}

/** A date with no time runs to the end of that day, UTC. */
const deadlineMs = (d: string): number => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T23:59:59.999Z` : d);

export interface Standing {
  state: "met" | "passed" | "at_risk" | "unknown";
  /** Why, from the deadline and the conditions only. */
  reason: string;
}

/** Where the agreement stands. It never says on track: what has not been read is unknown. */
export function standingOf(a: AgreementTerms, now: number, readings: Readings = {}): Standing {
  const all = (a.conditions ?? []).map((c) => ({ c, state: conditionState(c, readings[c.id]) }));
  const missed = all.filter((x) => x.state === "missed"), unknown = all.filter((x) => x.state === "unknown");
  const count = (n: number): string => `${n} of ${all.length} condition${all.length === 1 ? "" : "s"}`;
  const open = [missed.length ? `${count(missed.length)} missed` : "", unknown.length ? `${count(unknown.length)} unknown` : ""].filter(Boolean).join(", ");
  if (all.length && !open) return { state: "met", reason: "Every condition is met by a reading from its named source." };
  const nothing = all.length ? `${open}.` : "No condition is recorded that could show it was met.";
  if (a.deadline === undefined) return { state: "unknown", reason: `No deadline is given. ${nothing}` };
  const end = deadlineMs(a.deadline);
  if (!Number.isFinite(end)) return { state: "unknown", reason: `The deadline "${a.deadline}" cannot be read. ${nothing}` };
  if (now > end) return { state: "passed", reason: `The deadline ${a.deadline} has passed. ${nothing}` };
  const left = (end - now) / 1000;
  if (missed.length) return { state: "at_risk", reason: `The deadline is ${a.deadline} and ${open}.` };
  const unreadable = unknown.find((x) => !x.c.source);
  if (unreadable) return { state: "at_risk", reason: `The deadline is ${a.deadline} and nothing can read "${unreadable.c.text}": it names no data source.` };
  const slow = unknown.find((x) => Math.max(x.c.observe_s ?? 0, x.c.case_deadline_s ?? 0) > left);
  if (slow) {
    const watched = (slow.c.observe_s ?? 0) > left;
    return { state: "at_risk", reason: `"${slow.c.text}" is not known yet, and it ${watched ? `is watched for ${spanWords(slow.c.observe_s!)}` : `gives each case ${spanWords(slow.c.case_deadline_s!)}`}, longer than the ${spanWords(left)} left until ${a.deadline}.` };
  }
  return { state: "unknown", reason: `${nothing} ${spanWords(left)} left until ${a.deadline}.` };
}

/** What a goal read gives this: the agreement is there only when the server could read it. */
export interface AgreementGoal { program_id: string; goal: string; repo: string; origin: string | null; start_agreement?: AgreementTerms | null; bucket?: string; wanted?: string }

/** The Needs you card for a goal whose agreed deadline has passed or is at risk, or null. The shape is one Need (server routes/needs.ts). */
export function agreementNeed(g: AgreementGoal, now: number, readings: Readings = {}) {
  // a finished or stopped goal asks nothing of anyone
  if (!g.start_agreement || g.bucket === "delivered" || g.bucket === "history" || g.wanted === "stopped") return null;
  const s = standingOf(g.start_agreement, now, readings);
  if (s.state !== "passed" && s.state !== "at_risk") return null;
  const link = `#goal/${encodeURIComponent(g.program_id)}`;
  return {
    id: `goal:${g.program_id}:deadline`, kind: "hold" as const, title: g.goal, repo: g.origin ?? g.repo, at: null, link, why: s.reason,
    run: null, question: null, items: [], pr_url: null, lines: null, odd: null, steps: [], app: null, risk: null,
    goal: { program_id: g.program_id, repo: g.repo, run_id: null, lines: [] },
    owner: agreementOwner(g.start_agreement),
    actions: [{ id: "open" as const, label: "Open the goal", primary: true, method: "LINK" as const, path: link, body: null, ask: [], confirm: null, instead: null }],
  };
}
