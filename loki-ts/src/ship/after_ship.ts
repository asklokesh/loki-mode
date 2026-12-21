// Which changes a rolled back build or an incident belongs to (#772). A build carries every change merged since the build before it, so a change is linked
// to the first production build that held it, by git ancestry; the event names the build, never one change as the cause.
import { safeGitSpawn } from "../util/safe_git.ts";
import type { AfterDeployEvent, RunOutcome } from "../util/repo_record.ts";
import { isMove, nowOf, readShip, type ReadLine } from "./ledger.ts";

const holds = (repoDir: string, change: string, build: string): boolean => change === build || safeGitSpawn(repoDir, ["merge-base", "--is-ancestor", change, build]).status === 0;

/** The production build that was live before a commit was first put there, or null. */
function buildBefore(lines: readonly ReadLine[], target: string | null, commit: string): string | null {
  const moves = lines.filter((l) => isMove(l) && l.environment === "production" && (target === null || l.target === target));
  const first = moves.findIndex((l) => l.commit === commit);
  return moves.slice(0, Math.max(first, 0)).flatMap((l) => nowOf(l)?.commit ?? []).findLast((c) => c !== commit) ?? null;
}

const taken = (l: ReadLine): boolean => l.kind === "rollback" || (l.kind === "deploy" && l.data["end"] === "rolled back");

/** Rollbacks and incidents in production of builds that first carried this change, oldest first. Never throws. */
export function afterDeployOf(repoDir: string, recordDir: string, o: Pick<RunOutcome, "merge_sha" | "final_head" | "delivered_head" | "state">): AfterDeployEvent[] {
  const lines = readShip(recordDir).filter((l) => l.trusted);
  const bad = lines.filter((l) => l.environment === "production" && l.commit !== null && (l.kind === "incident" || taken(l)));
  const shas = [o.merge_sha, o.final_head, o.delivered_head].filter((s): s is string => typeof s === "string");
  if (!bad.length || !shas.length) return [];
  return bad.flatMap((l): AfterDeployEvent[] => {
    const before = buildBefore(lines, l.target, l.commit!);
    const mine = shas.some((s) => holds(repoDir, s, l.commit!) && !(before && holds(repoDir, s, before)));
    if (!mine) return [];
    return [{ kind: l.kind === "incident" ? "incident" : "rollback", at: l.at, id: l.id, environment: l.environment, commit: l.commit!, link: typeof l.data["link"] === "string" ? l.data["link"] : null }];
  });
}
