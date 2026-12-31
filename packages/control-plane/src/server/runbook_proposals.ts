// A recorded outcome miss proposes one runbook or documentation change, which a person accepts or declines. Accepting records
// the decision only: no file, repository or other system is changed. Kept as append-only rows of the actions table (no new table).
// New file: routes/decisions.ts owns the routes; no module owns the text of a change proposed from an outcome reading.
import type { Database } from "bun:sqlite";
import { recordAction } from "./audit.ts";

export const PROPOSED = "goal.runbook_proposed", DECIDED = "goal.runbook_decided";
type Rec = Record<string, unknown>;
const object = (v: unknown): Rec | null => (v && typeof v === "object" && !Array.isArray(v) ? v as Rec : null);
const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const number = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export interface MissFacts {
  miss: string; miss_sha256: string; opened_at: string; metric: string; direction: string; target: number;
  /** null: the reading of the missed window is no longer the one shown, so it is not known */
  value: number | null; started_at: string | null; ended_at: string | null;
  service: string | null; environment: string | null; repair: string | null;
}
export interface Proposal extends MissFacts {
  state: "proposed" | "accepted" | "declined"; change: string; proposed_at: string;
  decided_by: string | null; decided_at: string | null; note: string | null;
}

/** The miss of a checked outcome view (programs.ts goalOutcomeView); null when it holds none. */
export function missOf(view: Rec | null): MissFacts | null {
  const m = object(view?.measurement), incident = object(m?.incident);
  const miss = text(incident?.miss), sha = text(incident?.miss_sha256), opened = text(incident?.opened_at);
  const metric = text(view?.metric), direction = text(view?.direction), target = number(view?.target);
  if (!m || !miss || !sha || !opened || !metric || !direction || target === null) return null;
  const same = m.record === miss;
  return { miss, miss_sha256: sha, opened_at: opened, metric, direction, target, value: same ? number(m.value) : null,
    started_at: same ? text(m.started_at) : null, ended_at: same ? text(m.ended_at) : null,
    service: text(m.target), environment: text(m.environment), repair: text(object(incident?.repair)?.reference) };
}

export function changeText(f: MissFacts): string {
  const known = (v: string | number | null) => (v === null ? "not known" : String(v));
  return [
    `Runbook entry: ${f.metric} missed its target on ${known(f.service)} (${known(f.environment)})`,
    `Window: ${known(f.started_at)} to ${known(f.ended_at)}. Read ${known(f.value)}; the agreed target was to ${f.direction} to ${f.target}.`,
    `Miss record: ${f.miss}, opened ${f.opened_at}. Recorded repair: ${known(f.repair)}.`,
    "To add: how to notice this miss, what to check first, what restores the target, and who to tell.",
  ].join("\n");
}

const parse = (detail: string | null): Rec | null => { try { return object(JSON.parse(detail ?? "")); } catch { return null; } };
type Row = { ts: string; actor: string; result: string; detail: string | null };
const rows = (sql: Database, kind: string, target: string) =>
  sql.query("select ts, actor, result, detail from actions where kind = ? and target = ? order by id").all(kind, target) as Row[];

/** Keeps the proposal of one miss, once. The first facts kept stay: a later reading does not rewrite them. */
export function noteMiss(sql: Database, target: string, facts: MissFacts | null): void {
  if (!facts) return;
  sql.transaction(() => {
    if (rows(sql, PROPOSED, target).some(r => r.result === facts.miss)) return;
    recordAction(sql, { kind: PROPOSED, target, result: facts.miss, detail: JSON.stringify(facts) });
  }).immediate();
}

export function proposalsOf(sql: Database, target: string): Proposal[] {
  const decided = rows(sql, DECIDED, target);
  return rows(sql, PROPOSED, target).flatMap((r) => {
    const f = parse(r.detail) as unknown as MissFacts | null;
    if (!f || f.miss !== r.result) return [];
    const d = decided.find(x => x.result === f.miss), said = d ? parse(d.detail) : null;
    const state = !d ? "proposed" as const : said?.decision === "accept" ? "accepted" as const : "declined" as const;
    return [{ ...f, state, change: changeText(f), proposed_at: r.ts, decided_by: text(said?.by), decided_at: d?.ts ?? null, note: text(said?.note) }];
  });
}

/** The first decision stands. null: no proposal for that miss. */
export function decideProposal(sql: Database, target: string, miss: string, decision: "accept" | "decline", note: string | null, by: string): { proposal: Proposal; conflict: boolean } | null {
  return sql.transaction(() => {
    const before = proposalsOf(sql, target).find(p => p.miss === miss);
    if (!before) return null;
    if (before.state !== "proposed") return { proposal: before, conflict: before.state !== (decision === "accept" ? "accepted" : "declined") };
    recordAction(sql, { kind: DECIDED, target, result: miss, detail: JSON.stringify({ decision, note, by }) });
    return { proposal: proposalsOf(sql, target).find(p => p.miss === miss)!, conflict: false };
  }).immediate();
}
