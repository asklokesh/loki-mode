// The same facts for a machine with no Hub: this checkout's own run logs, read through the Hub's own projection (projectRun), grouped and
// judged by the rules of its Work list (groupOf, waitingOf, hiddenRun), so a local number and the Hub's agree for the same runs. A pull request is what the repository
// record last read of it (outcomes.jsonl; nothing is asked of the code host here, and one with no stored outcome stays state null), and what the queue holds, what a person answered, marked as seen or as not trusted, goals, organisations and teams are the Hub's. Deploys are read from the ship
// record of the repository, as the Hub on this machine reads them.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { personOfRun } from "../e10ext/runner_report.ts";
import { readEvents } from "../engine10/events.ts";
import { deployEnds, readShip } from "../ship/ledger.ts";
import { readOutcomes, recordDir, repoId, repoRuns, type RunOutcome } from "../util/repo_record.ts";
import { projectRun, titleOf } from "../../../packages/control-plane/src/server/runs.ts"; import { runJsonState } from "../../../packages/control-plane/src/server/diffstat.ts";
import { effectiveVerdict } from "../../../packages/control-plane/src/server/integrity.ts";
import { appFolders, groupOf, hiddenRun, waitingOf } from "../../../packages/control-plane/src/server/routes/work.ts";
import { currentLabel } from "../engine10/types.ts";
import { wideOfChange } from "../wide/types.ts";
import { causeOf, kindOfRun } from "./compute.ts";
import { settledOf, stayedOf } from "./kept.ts";
import type { Deploy, Facts, Piece, Pr, Try } from "./types.ts";

/** The pull request a run opened, as the repository record last read it. */
function prOf(url: string, o: RunOutcome | undefined, now: number): Pr {
  if (!o || o.pr_url !== url) return { url, state: null, merged_at: null, reverted: null, stayed: null, edited: null, checked_at: null };
  const stayed = o.state === "merged" ? stayedOf(o, now) : null;
  return { url, state: o.state === "draft" ? "open" : o.state, merged_at: o.merged_at, reverted: o.reverted === null ? null : o.reverted !== false, stayed, edited: settledOf(o, stayed).edited, checked_at: o.read_at };
}

export function localFacts(repoDir: string, now: number = Date.now()): Facts {
  const here = ((): string => { try { return realpathSync(repoDir); } catch { return repoDir; } })(), appOf = appFolders();
  const groups = new Map<string, Piece>(), commands = new Set<string>();
  const runs = repoRuns(repoDir).map((r) => ({ r, evs: readEvents(join(r.dir, "events.jsonl")) })).filter((x) => x.evs.length > 0);
  const rows = runs.map(({ r, evs }) => ({ evs, row: projectRun(evs, "local", r.id, () => runJsonState(r.dir, "receipt.json")) })).sort((a, b) => (a.row.startedAt ?? "").localeCompare(b.row.startedAt ?? "") || (a.row.runId < b.row.runId ? 1 : -1));
  const ids = new Set(rows.map((x) => x.row.runId));
  const id = repoId(repoDir), outcomes = readOutcomes(recordDir(id));
  for (const { evs, row } of rows) {
    const group = groupOf(row as Parameters<typeof groupOf>[0], (_source, id) => ids.has(id)), last = evs[evs.length - 1], ended = row.endedAt !== null;
    const label = effectiveVerdict({ verdict: row.verdict, tampered: row.tampered === 1, attested: row.attested === 1, sig_checked: row.sigChecked === 1 }) ?? (ended ? "UNKNOWN" : "running");
    const title = titleOf(evs.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data);
    const paused = !ended && /pause/.test(last?.type ?? "");
    const piece = groups.get(group) ?? { id: group, title: "", org: null, teams: [], repo: row.originRepo, asked_at: row.startedAt, goal_id: null, tries: [], pr: null, waiting: null };
    if (row.prUrl) piece.pr = prOf(row.prUrl, outcomes.get(row.runId), now);
    const outcome = evs.findLast((e) => e.type === "outcome")?.data ?? null, said = ended ? causeOf(outcome, currentLabel(label)) : null;
    const t: Try = { source_id: "local", run_id: row.runId, n: piece.tries.length + 1, started_at: row.startedAt, ended_at: row.endedAt, last_heard_at: row.lastEventAt, state: ended ? "ended" : paused ? "paused" : "running", label: currentLabel(label),
      model: row.model, person: personOfRun(row), usd: row.costUsd, partial_usd: row.partialUsd, agent_sessions: row.totalSessions, trace_id: row.traceId, cause: said?.cause ?? null, whose: said?.whose ?? null };
    piece.tries.push(t);
    piece.kind = kindOfRun(evs.filter((e) => e.stage === "verify").map((e) => e.data));
    piece.title = title ?? row.issueRef ?? row.runId;
    piece.goal_id = row.goalId ?? wideOfChange(row.changeId) ?? piece.goal_id;
    const app = appOf(here, row.originRepo);
    if (app) piece.app = true;
    const waits = ended ? waitingOf({ verdict: label, pr: piece.pr?.state, hasPr: piece.pr !== null, outcome, app: !!app }).waiting : paused ? { on: "paused" as const, why: "The watch paused the run" } : null;
    piece.waiting = waits ? { on: waits.on, since: row.endedAt ?? row.lastEventAt, why: waits.why } : null;
    groups.set(group, piece);
    if (hiddenRun(row, title, evs.some((e) => e.type === "receipt.sealed"))) commands.add(group);
  }
  // a Loki command line that was recorded as a task is not work, unless the piece has other tries
  for (const id of commands) if (groups.get(id)!.tries.length === 1) groups.delete(id);
  const lines = readShip(recordDir(id)), pieceOf = new Map([...groups.values()].flatMap((p) => p.tries.map((t) => [t.run_id, p.id] as const)));
  const deploys: Deploy[] = deployEnds(lines).map((d) => ({ id: d.id, piece_id: (d.run && pieceOf.get(d.run)) ?? null, org: null, repo: id.local ? null : id.segments.join("/"), env: d.environment, at: d.at, status: d.status, run: d.run && pieceOf.has(d.run) ? { source_id: "local", run_id: d.run } : null, trace_id: d.trace_id }));
  const iso = new Date(now).toISOString();
  return { now: iso, pieces: [...groups.values()], deploys, ship_records: lines.length > 0 ? 1 : 0, read_at: { runs: iso, prs: [...outcomes.values()].map((o) => o.read_at).sort().pop() ?? null }, late: [], removed_runs: 0 };
}
