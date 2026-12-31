// The same facts for a machine with no Hub: this checkout's own run logs, read through the Hub's own projection (projectRun), grouped and
// judged by the rules of its Work list (groupOf, waitingOf, hiddenRun), so a local number and the Hub's agree for the same runs. A pull request is what the repository
// record last read of it (outcomes.jsonl; nothing is asked of the code host here, and one with no stored outcome stays state null), and what the queue holds, what a person answered, marked as seen or as not trusted, goals, organisations and teams are the Hub's. Deploys are read from the ship
// record of the repository, as the Hub on this machine reads them.
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { personOfRun } from "../e10ext/runner_report.ts";
import { reconciledTotalS } from "../contrib/receipt_time.ts";
import { readEvents } from "../engine10/events.ts";
import { receiptSha256 } from "../engine10/stages/seal.ts";
import { projectDeliveryFacts, readRecords } from "../ship/deliver.ts";
import { deployEnds, isMove, readShipJournal, type ReadLine } from "../ship/ledger.ts";
import { readOutcomes, recordDir, repoId, repoRuns, type RunOutcome } from "../util/repo_record.ts";
import { projectRun, titleOf } from "../../../packages/control-plane/src/server/runs.ts"; import { runJsonState } from "../../../packages/control-plane/src/server/diffstat.ts";
import { readResult } from "../../../packages/control-plane/src/server/integrity.ts";
import { goalOfChange } from "../../../packages/control-plane/src/server/routes/programs.ts";
import { appFolders, groupOf, hiddenRun, waitingOf } from "../../../packages/control-plane/src/server/routes/work.ts";
import { currentLabel } from "../engine10/types.ts";
import { wideOfChange } from "../wide/types.ts";
import { causeOf, kindOfRun, routingOfRun, rowsOf } from "./compute.ts";
import { settledOf, stayedOf } from "./kept.ts";
import { runSpans, readerReads, stageRows, type PieceTimes, type RunStep, type RunTime, type StageCost, type StageSpan, type StagesAnswer } from "./stages.ts";
import { lastDays, type Deploy, type Facts, type Piece, type Pr, type Try } from "./types.ts";

/** The pull request a run opened, as the repository record last read it. */
function prOf(url: string, o: RunOutcome | undefined, now: number): Pr {
  if (!o || o.pr_url !== url) return { url, state: null, merged_at: null, reverted: null, stayed: null, edited: null, grade: null, fixed: null, checked_at: null };
  const stayed = o.state === "merged" ? stayedOf(o, now) : null;
  const s = settledOf(o, stayed);
  return { url, state: o.state === "draft" ? "open" : o.state, merged_at: o.merged_at, reverted: o.reverted === null ? null : o.reverted !== false, stayed, edited: s.edited, grade: s.grade, fixed: s.fixed, checked_at: o.read_at };
}

export function localFacts(repoDir: string, now: number = Date.now()): Facts {
  return localSnapshot(repoDir, now).facts;
}

function localSnapshot(repoDir: string, now: number) {
  const here = ((): string => { try { return realpathSync(repoDir); } catch { return repoDir; } })(), appOf = appFolders();
  const groups = new Map<string, Piece>(), commands = new Set<string>();
  const runs = repoRuns(repoDir).map((r) => ({ r, evs: readEvents(join(r.dir, "events.jsonl")) })).filter((x) => x.evs.length > 0);
  const rows = runs.map(({ r, evs }) => ({ evs, row: projectRun(evs, "local", r.id, () => runJsonState(r.dir, "receipt.json")) })).sort((a, b) => (a.row.startedAt ?? "").localeCompare(b.row.startedAt ?? "") || (a.row.runId < b.row.runId ? 1 : -1));
  const ids = new Set(rows.map((x) => x.row.runId));
  const id = repoId(repoDir), outcomes = readOutcomes(recordDir(id));
  for (const { evs, row } of rows) {
    const group = groupOf(row as Parameters<typeof groupOf>[0], (_source, id) => ids.has(id)), last = evs[evs.length - 1], ended = row.endedAt !== null;
    const label = readResult({ verdict: row.verdict, tampered: row.tampered === 1, attested: row.attested === 1, sig_checked: row.sigChecked === 1, reread: row.reread ?? null }).word ?? (ended ? "UNKNOWN" : "running");
    const title = titleOf(evs.find((e) => e.type === "stage.completed" && e.stage === "intake")?.data);
    const paused = !ended && /pause/.test(last?.type ?? "");
    const piece = groups.get(group) ?? { id: group, title: "", org: null, teams: [], repo: row.originRepo, asked_at: row.startedAt, goal_id: null, tries: [], pr: null, waiting: null };
    if (row.prUrl) piece.pr = prOf(row.prUrl, outcomes.get(row.runId), now);
    const outcome = evs.findLast((e) => e.type === "outcome")?.data ?? null, said = ended ? causeOf(outcome, currentLabel(label)) : null;
    const t: Try = { source_id: "local", run_id: row.runId, n: piece.tries.length + 1, started_at: row.startedAt, ended_at: row.endedAt, last_heard_at: row.lastEventAt, state: ended ? "ended" : paused ? "paused" : "running", label: currentLabel(label),
      model: row.model, person: personOfRun(row), usd: row.costUsd, partial_usd: row.partialUsd, agent_sessions: row.totalSessions, trace_id: row.traceId, cause: said?.cause ?? null, whose: said?.whose ?? null };
    piece.tries.push(t);
    piece.kind = kindOfRun(evs.filter((e) => e.stage === "verify").map((e) => e.data));
    delete piece.predicted; delete piece.moved; // the newest run's own, like the kind
    Object.assign(piece, routingOfRun(evs));
    piece.title = title ?? row.issueRef ?? row.runId;
    piece.goal_id = goalOfChange(row.changeId) ?? row.goalId ?? wideOfChange(row.changeId) ?? piece.goal_id;
    const app = appOf(here, row.originRepo);
    if (app) piece.app = true;
    const waits = ended ? waitingOf({ verdict: label, pr: piece.pr?.state, hasPr: piece.pr !== null, outcome, app: !!app }).waiting : paused ? { on: "paused" as const, why: "The watch paused the run" } : null;
    piece.waiting = waits ? { on: waits.on, since: row.endedAt ?? row.lastEventAt, why: waits.why } : null;
    groups.set(group, piece);
    if (hiddenRun(row, title, evs.some((e) => e.type === "receipt.sealed"))) commands.add(group);
  }
  // a Loki command line that was recorded as a task is not work, unless the piece has other tries
  for (const id of commands) if (groups.get(id)!.tries.length === 1) groups.delete(id);
  const dir = recordDir(id), journal = readShipJournal(dir), { lines } = journal;
  const pieceOf = new Map([...groups.values()].flatMap((p) => p.tries.map((t) => [t.run_id, p.id] as const)));
  const real = lines.filter(l => l.data.rehearsal !== true && l.data.scope !== "offline_simulation" && l.data.scope !== "rehearsal" && l.data.provider !== "rehearsal");
  const ends = deployEnds(real);
  const deploys: Deploy[] = ends.map((d) => ({ id: d.id, piece_id: (d.run && pieceOf.get(d.run)) ?? null, org: null, repo: id.local ? null : id.segments.join("/"), env: d.environment, at: d.at, status: d.status, run: d.run && pieceOf.has(d.run) ? { source_id: "local", run_id: d.run } : null, trace_id: d.trace_id }));
  const iso = new Date(now).toISOString();
  const facts: Facts = { now: iso, pieces: [...groups.values()], deploys, ship_records: lines.length > 0 ? 1 : 0, read_at: { runs: iso, prs: [...outcomes.values()].map((o) => o.read_at).sort().pop() ?? null }, late: [], removed_runs: 0 };
  return { facts, real, ends, dir, journal, repo: id.key };
}

/** The dollars and tokens of one run, one entry per cost event, per judge call that cost something and per read of the second reader (readerReads), as the Hub counts them (routes/montrics.ts). A session that asked for its own agents says so on its session.started. */
function costsOf(run: string, events: ReturnType<typeof readEvents>): StageCost[] {
  const own = new Set(events.filter((e) => e.type === "session.started" && !!e.data["ultracode"]).map((e) => e.data["session_id"]));
  const judged = events.filter((e) => e.type === "judge").flatMap((e): StageCost[] => {
    const { key, usd } = e.data;
    return typeof usd === "number" && usd > 0 ? [{ run, stage: e.stage ?? "", session: `judge:${String(key ?? "")}`, usd, seconds: null, own_agents: false, tokens: null }] : [];
  });
  const sessions = events.filter((e) => e.type === "cost").map((e) => {
    const { session_id, usd, duration_ms, source, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens } = e.data;
    // one of the four missing means the split was not measured
    const tokens = typeof input_tokens === "number" && typeof cache_read_tokens === "number" && typeof cache_creation_tokens === "number" && typeof output_tokens === "number"
      ? { fresh: input_tokens, read: cache_read_tokens, written: cache_creation_tokens, out: output_tokens }
      : null;
    // an unpriced session is written as a placeholder zero: not a measured figure
    const measured = typeof usd === "number" && !(source === "cli-invoker-unmetered" && usd === 0);
    return { run, stage: e.stage ?? "", session: typeof session_id === "string" ? session_id : "", usd: measured ? usd : null, seconds: typeof duration_ms === "number" ? duration_ms / 1000 : null, own_agents: own.has(session_id), tokens };
  });
  return [...sessions, ...judged, ...readerReads(run, events)];
}

/** How each run began, one entry per work.step event of its log. */
function stepsOf(run: string, events: ReturnType<typeof readEvents>): RunStep[] {
  return events.filter((e) => e.type === "work.step").flatMap((e) => {
    const { step } = e.data;
    return typeof step === "string" ? [{ run, step }] : [];
  });
}

/** The time split of a receipt the run's own log sealed: its hash is the one of the newest receipt.sealed event and its buckets add up. Null for anything else. */
export function receiptSplit(sealedSha: unknown, receipt: Record<string, unknown> | null): Record<string, number> | null {
  if (!receipt || typeof sealedSha !== "string" || receiptSha256(receipt as never) !== sealedSha) return null;
  const time = receipt["time"] as Parameters<typeof reconciledTotalS>[0];
  return reconciledTotalS(time) === null ? null : time!.stages;
}
export { runSpans };
/** A try's length in seconds, its start to its end; null while either is missing. */
export const trySeconds = (t: { started_at: string | null; ended_at: string | null }): number | null => {
  const s = t.started_at && t.ended_at ? (Date.parse(t.ended_at) - Date.parse(t.started_at)) / 1000 : NaN;
  return s >= 0 ? s : null;
};

/** Where the time, dollars and tokens of the pieces delivered in the last `days` went, from this checkout's run logs. Nothing here records when work was asked for, so that
 *  moment stays null and the wait before a start is not measured. Live is the first deploy of the piece at or after the merge that the ship record calls live. */
export function localStages(repoDir: string, days = 30, now: number = Date.now()): StagesAnswer {
  const { facts, real, ends, dir: record, journal, repo } = localSnapshot(repoDir, now);
  const history = readRecords(record);
  const complete = journal.complete && !history.unreadable && history.every(r => r.repo === repo);
  const deliveries = complete ? projectDeliveryFacts(repo, history, journal.lines) : [];
  const moves = new Map<string, ReadLine | null>();
  for (const l of real) if (isMove(l) && l.kind === "deploy" && l.data.end !== "started")
    moves.set(l.id, moves.has(l.id) ? null : l);
  const accepts = real.filter(l => isMove(l) && l.kind === "accept" && l.data.end === "accepted");
  const firstAccepted = new Map<string, string>();
  for (const d of ends) {
    const move = moves.get(d.id);
    if (!move || move.data.delivery_attempt !== undefined || d.status === "unconfirmed" ||
        d.acts.length === 1 && move.data.end !== "accepted") continue;
    // A later rollback does not erase the original acceptance. A failed
    // automatic rollout with no acceptance supplies no first-live time.
    const accepted = move.data.end === "accepted" ? move : accepts.find(a =>
      (a.data.accepts === d.id || a.data.accepts === undefined) && d.acts.includes(a.at, 1) &&
      a.target === move.target && a.environment === move.environment && a.commit === move.commit &&
      (!a.data.provider || !move.data.provider || a.data.provider === move.data.provider) &&
      a.data.provider !== "gitops" && a.data.gitops_source_sha256 === undefined &&
      a.data.operator_reported_configuration === undefined && Date.parse(a.at) >= Date.parse(d.at));
    if (accepted) firstAccepted.set(d.id, accepted.at);
  }
  const period = lastDays(days, now);
  const delivered = new Set(rowsOf("delivered", facts, {}, period).map((r) => r.piece_id));
  const dirs = new Map(repoRuns(repoDir).map((r) => [r.id, r.dir] as const));
  const pieces: PieceTimes[] = [], spans: StageSpan[] = [], fullSuite: { run: string; seconds: number }[] = [];
  const costs: StageCost[] = [];
  const steps: RunStep[] = [], runTimes = new Map<string, RunTime>();
  for (const p of facts.pieces.filter((x) => delivered.has(x.id))) {
    const merged = p.pr?.merged_at ?? null;
    const traces = new Map(p.tries.map(t => [t.run_id, t.trace_id] as const));
    // An automated delivery must stand on its own original proof. A later
    // manual move cannot supply an absent or conflicting delivery outcome.
    const linked = history.flatMap((r, i) => (r.pr_url === p.pr?.url || r.run_id && traces.has(r.run_id)) ? [i] : []);
    const index = linked.length === 1 ? linked[0] : undefined;
    const delivery = index !== undefined ? history[index] : undefined;
    const recorded = delivery?.run_id && traces.has(delivery.run_id) && delivery.pr_url === p.pr?.url &&
      (!delivery.trace_id || traces.get(delivery.run_id) === delivery.trace_id) && index !== undefined
      ? deliveries[index]?.live_at ?? null : null;
    const afterMerge = merged === null ? [] : ends.filter(d => d.run && traces.has(d.run) &&
      (!d.trace_id || !traces.get(d.run) || traces.get(d.run) === d.trace_id) && Date.parse(d.at) >= Date.parse(merged));
    const first = afterMerge.flatMap(d => {
      const at = firstAccepted.get(d.id);
      return at ? [{ d, at }] : [];
    }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
    const firstLive = first?.at ?? null;
    const source = first && moves.get(first.d.id);
    const unresolved = first && afterMerge.some(d => {
      const earlier = moves.get(d.id);
      if ((d.status !== "unconfirmed" && earlier?.data.delivery_attempt === undefined) ||
          d.environment !== first.d.environment || Date.parse(d.at) > Date.parse(first.at) ||
          d.run !== first.d.run || (d.work && first.d.work && d.work !== first.d.work) ||
          (d.trace_id && first.d.trace_id && d.trace_id !== first.d.trace_id)) return false;
      return !earlier || (earlier.target === source?.target && earlier.commit === source?.commit);
    });
    const runs = p.tries.map((t) => `${t.source_id}/${t.run_id}`);
    const live_at = !complete ? null : linked.length ? recorded : unresolved ? null : firstLive;
    pieces.push({ id: p.id, asked_at: null, started_at: p.tries[0]?.started_at ?? null, ended_at: p.tries[p.tries.length - 1]?.ended_at ?? null, merged_at: merged, live_at, runs });
    for (const t of p.tries) {
      const dir = dirs.get(t.run_id);
      if (!dir) continue;
      const run = `${t.source_id}/${t.run_id}`;
      const events = readEvents(join(dir, "events.jsonl"));
      costs.push(...costsOf(run, events));
      steps.push(...stepsOf(run, events));
      let receipt: Record<string, unknown> | null = null;
      try { receipt = JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8")) as Record<string, unknown>; } catch { /* none here: the stage events' own durations */ }
      const split = receiptSplit(events.findLast((e) => e.type === "receipt.sealed")?.data["receipt_sha256"], receipt);
      spans.push(...runSpans(run, events, split));
      runTimes.set(run, { seconds: trySeconds(t), receipt: split !== null });
      for (const e of events) {
        if ((e.type !== "stage.completed" && e.type !== "stage.failed") || !e.stage) continue;
        const data = e.data as { duration_s?: unknown; checks?: unknown } | undefined;
        if (e.type !== "stage.completed" || (e.stage !== "verify" && e.stage !== "deep") || !Array.isArray(data?.checks)) continue;
        for (const c of data.checks as { name?: unknown; duration_s?: unknown; reused?: unknown }[]) {
          if (typeof c?.name === "string" && c.name.startsWith("full suite") && !c.reused && typeof c.duration_s === "number") fullSuite.push({ run, seconds: c.duration_s });
        }
      }
    }
  }
  // the money of the period's runs whose piece is not merged; a run with an unpriced session has no full figure, so it sums what was priced
  const notDelivered = facts.pieces.filter((x) => !delivered.has(x.id) && !x.pr?.merged_at).flatMap((p) => p.tries)
    .filter((t) => t.started_at !== null && t.started_at >= period.from && t.started_at < period.to)
    .map((t) => {
      const run = `${t.source_id}/${t.run_id}`, dir = dirs.get(t.run_id);
      const priced = dir ? costsOf(run, readEvents(join(dir, "events.jsonl"))).flatMap((c) => (c.usd === null ? [] : [c.usd])) : [];
      return { run, usd: priced.length ? priced.reduce((n, usd) => n + usd, 0) : null };
    });
  return stageRows(pieces, spans, fullSuite, costs, notDelivered, steps, undefined, runTimes);
}
