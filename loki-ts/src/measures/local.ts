// The same facts for a machine with no Hub: this checkout's own run logs, read through the Hub's own projection (projectRun), so a local number and the
// Hub's agree for the same runs. Pull requests are not read here (pr.state is null), and organisations, teams and deploys are the Hub's.
import { join } from "node:path";
import { readEvents } from "../engine10/events.ts";
import { repoRuns } from "../util/repo_record.ts";
import { projectRun } from "../../../packages/control-plane/src/server/runs.ts";
import { effectiveVerdict } from "../../../packages/control-plane/src/server/integrity.ts";
import { causeOf } from "./compute.ts";
import type { Facts, Piece, Try } from "./types.ts";

export function localFacts(repoDir: string, now: number = Date.now()): Facts {
  const groups = new Map<string, Piece>();
  const runs = repoRuns(repoDir).map((r) => ({ r, evs: readEvents(join(r.dir, "events.jsonl")) })).filter((x) => x.evs.length > 0);
  const rows = runs.map(({ r, evs }) => ({ evs, row: projectRun(evs, "local", r.id) })).sort((a, b) => (a.row.startedAt ?? "").localeCompare(b.row.startedAt ?? "") || a.row.runId.localeCompare(b.row.runId));
  for (const { evs, row } of rows) {
    const label = effectiveVerdict({ verdict: row.verdict, tampered: row.tampered === 1, attested: row.attested === 1, sig_checked: row.sigChecked === 1 }) ?? (row.endedAt ? "UNKNOWN" : "running");
    const last = evs[evs.length - 1];
    const paused = row.endedAt === null && /pause/.test(last?.type ?? "");
    const ended = row.endedAt !== null;
    const piece = groups.get(row.changeId) ?? { id: row.changeId, title: row.issueRef ?? row.runId, org: null, teams: [], repo: row.originRepo, asked_at: row.startedAt, goal_id: row.goalId, tries: [], pr: null, waiting: null };
    const t: Try = { source_id: "local", run_id: row.runId, n: piece.tries.length + 1, started_at: row.startedAt, ended_at: row.endedAt, last_heard_at: row.lastEventAt, state: ended ? "ended" : paused ? "paused" : "running", label,
      model: row.model, person: row.actor, usd: row.costUsd, partial_usd: row.partialUsd, agent_sessions: row.totalSessions, trace_id: row.traceId, cause: null, whose: null };
    if (ended && !/^(VERIFIED|ALREADY_SATISFIED)\b/i.test(label)) Object.assign(t, causeOf(null, label));
    piece.tries.push(t);
    if (row.prUrl) piece.pr = { url: row.prUrl, state: null, merged_at: null, reverted: null, stayed: null, checked_at: null };
    piece.waiting = paused ? { on: "paused", since: row.lastEventAt, why: "paused" } : null;
    groups.set(row.changeId, piece);
  }
  const iso = new Date(now).toISOString();
  return { now: iso, pieces: [...groups.values()], deploys: [], read_at: { runs: iso, prs: null }, late: [], removed_runs: 0 };
}
