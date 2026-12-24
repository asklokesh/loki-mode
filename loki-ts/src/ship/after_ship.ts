// Which changes a rolled back build, an incident or a signal belongs to (#772). A build carries every change merged since the build before it, so a change is linked
// to the first production build that held it, by git ancestry; an event names the build, and a signal names one change only when its build carried no other.
import { maskForModel } from "../util/redact.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import type { AfterDeployEvent, RunOutcome } from "../util/repo_record.ts";
import { undoOf, type DeliverStateName, type DeliveryRecord } from "./deliver.ts";
import { isMove, nowOf, readShip, settled, type ReadLine } from "./ledger.ts";

const holds = (repoDir: string, change: string, build: string): boolean => change === build || safeGitSpawn(repoDir, ["merge-base", "--is-ancestor", change, build]).status === 0;

/** The production build that was live before a commit was first put there; null when it was the first, undefined when nothing here put it there. */
function buildBefore(lines: readonly ReadLine[], target: string | null, commit: string): string | null | undefined {
  const moves = lines.filter((l) => isMove(l) && l.environment === "production" && (target === null || l.target === target));
  const first = moves.findIndex((l) => l.commit === commit);
  if (first < 0) return undefined;
  return moves.slice(0, first).flatMap((l) => nowOf(l)?.commit ?? []).findLast((c) => c !== commit) ?? null;
}

const taken = (l: ReadLine): boolean => l.kind === "rollback" || (l.kind === "deploy" && l.data["end"] === "rolled back");

const shasOf = (o: Pick<RunOutcome, "merge_sha" | "final_head" | "delivered_head">): string[] => [o.merge_sha, o.final_head, o.delivered_head].filter((s): s is string => typeof s === "string");

/** Whether this build was the first to carry one of these commits. before: what buildBefore answers. */
export function firstCarried(repoDir: string, shas: readonly string[], build: string, before: string | null | undefined): boolean {
  // a build Loki did not put there: which changes it was the first to carry is not known, so only the change that is that commit is linked
  return before === undefined ? shas.includes(build) : shas.some((s) => holds(repoDir, s, build) && !(before && holds(repoDir, s, before)));
}

/** Rollbacks and incidents in production of builds that first carried this change, oldest first. Never throws. */
export function afterDeployOf(repoDir: string, recordDir: string, o: Pick<RunOutcome, "merge_sha" | "final_head" | "delivered_head" | "state">): AfterDeployEvent[] {
  const lines = settled(readShip(recordDir)).filter((l) => l.trusted && l.data["rehearsal"] !== true); // a rehearsal happened to nobody
  const bad = lines.filter((l) => l.environment === "production" && l.commit !== null && (l.kind === "incident" || taken(l)));
  const shas = shasOf(o);
  if (!bad.length || !shas.length) return [];
  return bad.flatMap((l): AfterDeployEvent[] => {
    const before = buildBefore(lines, l.target, l.commit!);
    const mine = firstCarried(repoDir, shas, l.commit!, before);
    if (!mine) return [];
    return [{ kind: l.kind === "incident" ? "incident" : "rollback", at: l.at, id: l.id, environment: l.environment, commit: l.commit!, link: typeof l.data["link"] === "string" ? l.data["link"] : null }];
  });
}

/** When the change first reached production: the first trusted live production deploy (not a rehearsal, and of the named target when one is given) whose build holds it, by the same ancestry rule. Null when none has. */
export function liveSince(repoDir: string, recordDir: string, o: Pick<RunOutcome, "merge_sha" | "final_head" | "delivered_head">, target: string | null = null): { at: string; commit: string } | null {
  const shas = shasOf(o);
  if (!shas.length) return null;
  const lines = settled(readShip(recordDir)).filter((l) => l.trusted && l.data["rehearsal"] !== true && l.kind === "deploy" && l.environment === "production" && (target === null || l.target === target));
  for (const l of lines) {
    const n = nowOf(l);
    if (n?.state !== "live" || !n.commit) continue;
    if (shas.some((s) => holds(repoDir, s, n.commit!))) return { at: l.at, commit: n.commit };
  }
  return null;
}

export interface CauseChange { change: string; title: string; pr_url: string; run_id: string | null; state: DeliverStateName; live_at: string | null; undo_step: number | null }
export interface Cause { build: string | null; live_at: string | null; target: string | null; named_by: "release" | "time" | null; changes: CauseChange[]; evidence: string[]; say: string }

const CANNOT = "Loki cannot tell which change this belongs to:";
const noCause = (): Cause => ({ build: null, live_at: null, target: null, named_by: null, changes: [], evidence: [], say: `${CANNOT} no deploy to production is in the record before the signal.` });

/** The move that put the build a signal is about into production: the one the sender's release names when the record holds it, else the newest live at `t`.
 *  A release is only compared as a string with recorded commits. */
function causeMove(moves: readonly ReadLine[], t: number, release: string): { move: ReadLine; build: string; named_by: "release" | "time" } | null {
  const live = moves.flatMap((move) => {
    const n = nowOf(move);
    return n?.state === "live" && n.commit ? [{ move, build: n.commit }] : [];
  });
  if (release) {
    const named = [...new Set(live.map((x) => x.build))].filter((c) => c === release || (/^[0-9a-f]{7,}$/.test(release) && c.startsWith(release)));
    const first = named.length === 1 ? live.find((x) => x.build === named[0]) : undefined;
    if (first) return { ...first, named_by: "release" };
  }
  if (Number.isNaN(t)) return null;
  const last = new Map<string, ReadLine>();
  for (const l of moves) if (Date.parse(l.at) <= t) last.set(l.target!, l);
  const there = live.filter((x) => last.get(x.move.target!) === x.move).sort((a, b) => Date.parse(a.move.at) - Date.parse(b.move.at)).at(-1);
  return there ? { ...there, named_by: "time" } : null;
}

const span = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  const [n, unit] = minutes < 120 ? [minutes, "minute"] : minutes < 2880 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
};

const titleOf = (title: string): string => maskForModel(title.replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim()).slice(0, 120);

/** The production build that was live when a signal came, and the changes it was the first to carry. Reads only. Never throws. */
export function causeOf(repoDir: string, recordDir: string, records: readonly DeliveryRecord[], at: string, release?: string | null): Cause {
  try {
    const lines = settled(readShip(recordDir)).filter((l) => l.trusted && l.data["rehearsal"] !== true);
    const t = Date.parse(at);
    const found = causeMove(lines.filter((l) => isMove(l) && l.environment === "production"), t, release?.trim().toLowerCase() ?? "");
    if (!found) return noCause();
    const { build, named_by } = found;
    const { target, at: live_at } = found.move;
    const went = t - Date.parse(live_at);
    const evidence = [...(named_by === "release" ? ["The sender names this build."] : []), ...(went >= 0 ? [`It went live ${span(went)} before the first signal.`] : [])];
    const cause: Cause = { build, live_at, target, named_by, changes: [], evidence, say: `${CANNOT} the build that was live is not in this copy of the repository.` };
    if (safeGitSpawn(repoDir, ["cat-file", "-e", `${build}^{commit}`]).status !== 0) return cause;
    const before = buildBefore(lines, target, build);
    cause.changes = records
      .filter((r) => firstCarried(repoDir, [r.merge_commit, r.head].filter((s): s is string => typeof s === "string"), build, before))
      .sort((a, b) => (a.merged_at ?? "").localeCompare(b.merged_at ?? "") || a.change.localeCompare(b.change))
      // the step a person can press to take it out of production, by the same rule as deliver.ts `pressable`
      .map((r) => ({ change: r.change, title: titleOf(r.title), pr_url: r.pr_url, run_id: r.run_id, state: r.state, live_at: r.live_at, undo_step: r.steps.findLast((s) => undoOf(r, s.n) === "take_back_production")?.n ?? null }));
    const count = cause.changes.length;
    if (count === 1) evidence.push("It is the only change that build was the first to carry.");
    if (count > 1) evidence.push(`That build was the first to carry ${count} changes.`);
    if (before === null) evidence.push("It is the first production build in the record.");
    cause.say = count === 1 ? `Most likely pull request ${cause.changes[0]!.title}.` : count > 1 ? `One of these ${count} changes; Loki cannot tell which.` : `${CANNOT} the build that was live holds no change Loki delivered.`;
    return cause;
  } catch {
    return noCause();
  }
}
