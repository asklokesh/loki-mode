// Which changes a rolled back build or an incident belongs to (#772). A build carries every change merged since the build before it, so a change is linked
// to the first production build that held it, by git ancestry; the event names the build, never one change as the cause.
import { safeGitSpawn } from "../util/safe_git.ts";
import type { AfterDeployEvent, RunOutcome } from "../util/repo_record.ts";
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

/** Rollbacks and incidents in production of builds that first carried this change, oldest first. Never throws. */
export function afterDeployOf(repoDir: string, recordDir: string, o: Pick<RunOutcome, "merge_sha" | "final_head" | "delivered_head" | "state">): AfterDeployEvent[] {
  const lines = settled(readShip(recordDir)).filter((l) => l.trusted && l.data["rehearsal"] !== true); // a rehearsal happened to nobody
  const bad = lines.filter((l) => l.environment === "production" && l.commit !== null && (l.kind === "incident" || taken(l)));
  const shas = shasOf(o);
  if (!bad.length || !shas.length) return [];
  return bad.flatMap((l): AfterDeployEvent[] => {
    const before = buildBefore(lines, l.target, l.commit!);
    // a build Loki did not put there: which changes it was the first to carry is not known, so only the change that is that commit is linked
    const mine = before === undefined ? shas.includes(l.commit!) : shas.some((s) => holds(repoDir, s, l.commit!) && !(before && holds(repoDir, s, before)));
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
