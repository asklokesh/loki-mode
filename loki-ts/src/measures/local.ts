// The same facts for a machine with no Hub: this checkout's own run logs, read through the Hub's own projection (projectRun), grouped and
// judged by the rules of its Work list (groupOf, waitingOf, hiddenRun), so a local number and the Hub's agree for the same runs. Pull requests are not read here (pr.state is
// null), and what the queue holds, what a person answered, marked as seen or as not trusted, goals, organisations and teams are the Hub's. Deploys are read from the ship
// record of the repository, as the Hub on this machine reads them.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { personOfRun } from "../e10ext/runner_report.ts";
import { readEvents } from "../engine10/events.ts";
import { deployEnds, readShip } from "../ship/ledger.ts";
import { recordDir, repoId, repoRuns } from "../util/repo_record.ts";
import { projectRun, titleOf } from "../../../packages/control-plane/src/server/runs.ts";
import { effectiveVerdict } from "../../../packages/control-plane/src/server/integrity.ts";
import { appFolders, groupOf, hiddenRun, waitingOf } from "../../../packages/control-plane/src/server/routes/work.ts";
import { currentLabel } from "../engine10/types.ts";
import { wideOfChange } from "../wide/types.ts";
import { causeOf } from "./compute.ts";
import type { Deploy, Facts, Piece, Try } from "./types.ts";

export function localFacts(repoDir: string, now: number = Date.now()): Facts {
  const here = ((): string => { try { return realpathSync(repoDir); } catch { return repoDir; } })(), appOf = appFolders();
  const groups = new Map<string, Piece>(), commands = new Set<string>();
  const runs = repoRuns(repoDir).map((r) => ({ r, evs: readEvents(join(r.dir, "events.jsonl")) })).filter((x) => x.evs.length > 0);
  const rows = runs.map(({ r, evs }) => ({ evs, row: projectRun(evs, "local", r.id) })).sort((a, b) => (a.row.startedAt ?? "").localeCompare(b.row.startedAt ?? "") || (a.row.runId < b.row.runId ? 1 : -1));
  const ids = new Set(rows.map((x) => x.row.runId));
  for (const { evs, row } of rows) {
    const id = groupOf(row as Parameters<typeof groupOf>[0], (_source, id) => ids.has(id)), last = evs[evs.length - 1], ended = row.endedAt !== null;
    const label = effectiveVerdict({ verdict: row.verdict, tampered: row.tampered === 1, attested: row.attested === 1, sig_checked: row.sigChecked === 1 }) ?? (ended ? "UNKNOWN" : "running");
    const title = titleOf(evs.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data);
    const paused = !ended && /pause/.test(last?.type ?? "");
    const piece = groups.get(id) ?? { id, title: "", org: null, teams: [], repo: row.originRepo, asked_at: row.startedAt, goal_id: null, tries: [], pr: null, waiting: null };
    if (row.prUrl) piece.pr = { url: row.prUrl, state: null, merged_at: null, reverted: null, stayed: null, checked_at: null };
    const outcome = evs.findLast((e) => e.type === "outcome")?.data ?? null, said = ended ? causeOf(outcome, currentLabel(label)) : null;
    const t: Try = { source_id: "local", run_id: row.runId, n: piece.tries.length + 1, started_at: row.startedAt, ended_at: row.endedAt, last_heard_at: row.lastEventAt, state: ended ? "ended" : paused ? "paused" : "running", label: currentLabel(label),
      model: row.model, person: personOfRun(row), usd: row.costUsd, partial_usd: row.partialUsd, agent_sessions: row.totalSessions, trace_id: row.traceId, cause: said?.cause ?? null, whose: said?.whose ?? null };
    piece.tries.push(t);
    piece.title = title ?? row.issueRef ?? row.runId;
    piece.goal_id = row.goalId ?? wideOfChange(row.changeId) ?? piece.goal_id;
    const app = appOf(here, row.originRepo);
    if (app) piece.app = true;
    const waits = ended ? waitingOf({ verdict: label, pr: null, hasPr: piece.pr !== null, outcome, app: !!app }).waiting : paused ? { on: "paused" as const, why: "The watch paused the run" } : null;
    piece.waiting = waits ? { on: waits.on, since: row.endedAt ?? row.lastEventAt, why: waits.why } : null;
    groups.set(id, piece);
    if (hiddenRun(row, title, evs.some((e) => e.type === "receipt.sealed"))) commands.add(id);
  }
  // a Loki command line that was recorded as a task is not work, unless the piece has other tries
  for (const id of commands) if (groups.get(id)!.tries.length === 1) groups.delete(id);
  const id = repoId(repoDir), lines = readShip(recordDir(id)), pieceOf = new Map([...groups.values()].flatMap((p) => p.tries.map((t) => [t.run_id, p.id] as const)));
  const deploys: Deploy[] = deployEnds(lines).map((d) => ({ id: d.id, piece_id: (d.run && pieceOf.get(d.run)) ?? null, org: null, repo: id.local ? null : id.segments.join("/"), env: d.environment, at: d.at, status: d.status, run: d.run && pieceOf.has(d.run) ? { source_id: "local", run_id: d.run } : null, trace_id: d.trace_id }));
  const iso = new Date(now).toISOString();
  return { now: iso, pieces: [...groups.values()], deploys, ship_records: lines.length > 0 ? 1 : 0, read_at: { runs: iso, prs: null }, late: [], removed_runs: 0 };
}
