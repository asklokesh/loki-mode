// One request from its first signal to what reached users, and what a proposal said it would change. Read only, apart from the statement a person makes.
// New file: routes/signals.ts owns the intake and the decisions; no module joins a request to its work, runs, release records and repairs.
import type { Database } from "bun:sqlite";
import type { DeliveryRecord } from "../../../../loki-ts/src/ship/deliver.ts";
import type { LinkRow } from "../../../../loki-ts/src/ship/journey_links.ts";
import { maskForModel } from "../../../../loki-ts/src/util/redact.ts";
import type { Db } from "../db/migrate.ts";
import { tenantOf, inOrg } from "../db/tenancy.ts";
import { recordAction } from "./audit.ts";
import { runInOrg, type currentActor } from "./auth.ts";
import { readResult } from "./integrity.ts";

type Reader = ReturnType<typeof currentActor>;
export interface TimelineCtx {
  db: Db;
  sqlite: Database;
  org: string;
  reader: Reader;
  /** the release records of one repository; null: this computer holds none that can be read, which is not the same as none */
  records: (repo: string) => readonly DeliveryRecord[] | null;
}

export interface Expectation { benefit: string; measure: string; unit: string | null; better: "lower" | "higher"; baseline: number | null; at: string }
export interface Reading { state: "better" | "worse" | "same" | "not released" | "not measured"; value: number | null; say: string }
export interface TimelineRow { at: string | null; kind: "signal" | "proposed" | "expected" | "decision" | "work" | "run" | "release" | "repair" | "incident"; say: string; source?: string; run?: string; proposal?: string }
export interface Timeline {
  request: string;
  proposals: { id: string; title: string; state: string; expected: Expectation | null; reading: Reading | null; suggested_measure: { name: string; unit: string | null } | null }[];
  rows: TimelineRow[];
  links: LinkRow[];
  /** what could not be read, so that a short timeline is not taken for a whole one */
  notes: string[];
}

interface PRow { id: string; repo: string | null; title: string; state: string; item_id: string | null; at: string; decided_at: string | null; kind: string | null; cause: string | null }
interface Item { id: string; change_id: string | null; repo: string | null; state: string; created_at: string; finished_at: string | null }
interface Run { source_id: string; run_id: string; change_id: string | null; started_by: string | null; origin_repo: string | null; org_id: string | null; started_at: string | null; ended_at: string | null; verdict: string | null; tampered: number; attested: number | null; sig_checked: number | null; reread: string | null }
interface Sig { id: string; source: string; text: string; at: string; stand_in: number; measure: string | null }

const marks = (n: number): string => Array(n).fill("?").join(", ");
const parsed = <T>(s: string | null): T | null => { try { return JSON.parse(s ?? "null") as T | null; } catch { return null; } };
const onlyRepos = (who: Reader): readonly string[] | null => (who && who.kind !== "owner" ? who.repos : null);

/** May this reader see what belongs to this repository? A record of no repository is for those held to none. */
export function seesRepo(t: Pick<TimelineCtx, "db" | "org" | "reader">, repo: string | null): boolean {
  const only = onlyRepos(t.reader);
  if (!repo) return only === null;
  return inOrg(t.db, repo, t.org) && (only === null || only.includes(repo.toLowerCase()));
}

const causeChanges = (p: PRow): { change: string; run_id: string | null }[] =>
  p.kind === "incident" ? parsed<{ named_by?: string; changes?: { change: string; run_id: string | null }[] }>(p.cause)?.changes ?? [] : [];

const signalsOf = (t: TimelineCtx, proposal: string): Sig[] =>
  t.sqlite.query("select id, source, text, at, stand_in, measure from signals where proposal_id = ? and org_id = ? order by at").all(proposal, t.org) as Sig[];
const measureOf = (s: Sig): { name: string; value: number; unit: string | null } | null => {
  const m = parsed<{ name?: unknown; value?: unknown; unit?: unknown }>(s.measure);
  return m && typeof m.name === "string" && typeof m.value === "number" && Number.isFinite(m.value) ? { name: m.name, value: m.value, unit: typeof m.unit === "string" ? m.unit : null } : null;
};

export function expectationOf(t: Pick<TimelineCtx, "sqlite" | "org">, proposal: string): Expectation | null {
  const row = t.sqlite.query("select ts, detail from actions where kind = 'proposal.expect' and target = ? and org_id = ? and result = 'ok' order by id desc limit 1").get(proposal, t.org) as { ts: string; detail: string | null } | null;
  const d = parsed<Omit<Expectation, "at">>(row?.detail ?? null);
  return row && d && typeof d.benefit === "string" && typeof d.measure === "string" && (d.better === "lower" || d.better === "higher")
    ? { benefit: d.benefit, measure: d.measure, unit: d.unit ?? null, better: d.better, baseline: typeof d.baseline === "number" ? d.baseline : null, at: row.ts } : null;
}

/** Keeps a person's statement of what the proposal is expected to change. A later one replaces it; the earlier stays in the record. */
export function stateExpectation(t: Pick<TimelineCtx, "sqlite" | "org">, proposal: string, raw: Record<string, unknown>): string | null {
  const word = (v: unknown, n: number): string => (typeof v === "string" ? maskForModel(v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, n)) : "");
  const benefit = word(raw["benefit"], 400), measure = word(raw["measure"], 80), unit = word(raw["unit"], 40) || null, better = raw["better"], baseline = raw["baseline"];
  if (!benefit) return "State the expected benefit.";
  if (!measure) return "Name the measure.";
  if (better !== "lower" && better !== "higher") return "better is lower or higher.";
  if (baseline !== undefined && baseline !== null && !(typeof baseline === "number" && Number.isFinite(baseline))) return "baseline is a number.";
  recordAction(t.sqlite, { kind: "proposal.expect", target: proposal, result: "ok", org: t.org, detail: JSON.stringify({ benefit, measure, unit, better, baseline: baseline ?? null }) });
  return null;
}

/** When the last release of this request went live; a release taken back counts as none. */
const releasedAt = (records: readonly DeliveryRecord[]): string | null =>
  records.filter((r) => r.state !== "taken_back" && r.live_at).map((r) => r.live_at!).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;

function readBack(e: Expectation, signals: readonly Sig[], live: string | null): Reading {
  if (!live) return { state: "not released", value: null, say: "Not read: no release of this request is recorded as live." };
  const mine = signals.flatMap((s) => { const m = measureOf(s); return m && m.name === e.measure && m.unit === e.unit ? [{ ...m, at: s.at, source: s.source, standIn: !!s.stand_in }] : []; })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const after = mine.filter((m) => !m.standIn && Date.parse(m.at) > Date.parse(live)).at(-1);
  if (!after) return { state: "not measured", value: null, say: `Not measured: no real reading of ${e.measure} has arrived since the release at ${live}.` };
  const before = e.baseline ?? mine.filter((m) => !m.standIn && Date.parse(m.at) <= Date.parse(live)).at(-1)?.value ?? null;
  const unit = e.unit ? ` ${e.unit}` : "", now = `${e.measure} is ${after.value}${unit}, read by ${after.source} at ${after.at}`;
  if (before === null) return { state: "not measured", value: after.value, say: `${now}. There is no reading from before the release to compare it with.` };
  const state = after.value === before ? "same" : (after.value < before) === (e.better === "lower") ? "better" : "worse";
  return { state, value: after.value, say: `${now}. It was ${before}${unit} before.` };
}

interface Scope { proposals: PRow[]; items: Item[]; runs: Run[]; records: { repo: string; r: DeliveryRecord; why: "made" | "cause" }[]; repairs: { ts: string; result: string; target: string }[]; notes: string[] }

/** Everything that belongs to one request, each already held to what this reader may see. The id is a proposal, a queued piece of work or a change. */
function scopeOf(t: TimelineCtx, id: string): Scope {
  const q = t.sqlite, org = t.org, owner = tenantOf(t.db, null);
  const proposals = new Map<string, PRow>(), items = new Map<string, Item>(), runs = new Map<string, Run>(), changes = new Set<string>();
  const itemIds = new Set<string>(), causes = new Set<string>(), notes = new Set<string>();
  const addProposal = (p: PRow | null): void => {
    if (!p || proposals.has(p.id) || !seesRepo(t, p.repo)) return;
    if (p.kind === "feedback" && (!t.reader || !p.repo)) return;
    proposals.set(p.id, p);
    if (p.item_id) itemIds.add(p.item_id);
    for (const a of q.query("select detail from actions where kind = 'proposal.accept' and target = ? and org_id = ? and result = 'ok'").all(p.id, org) as { detail: string | null }[]) {
      const work = parsed<{ work?: unknown }>(a.detail)?.work;
      if (typeof work === "string") itemIds.add(work);
    }
  };
  addProposal(q.query("select * from proposals where id = ? and org_id = ?").get(id, org) as PRow | null);
  if (!proposals.size) { itemIds.add(id); changes.add(id); }

  const readRuns = (): void => {
    const c = [...changes], by = [...itemIds].map((x) => `queue:${x}`);
    if (!c.length && !by.length) return;
    const where = [c.length ? `change_id in (${marks(c.length)})` : "", by.length ? `started_by in (${marks(by.length)})` : ""].filter(Boolean).join(" or ");
    for (const r of q.query(`select source_id, run_id, change_id, started_by, origin_repo, org_id, started_at, ended_at, verdict, tampered, attested, sig_checked, reread from runs where ${where}`).all(...c, ...by) as Run[]) {
      if ((r.org_id ?? owner ?? "") !== org) continue;
      if (t.reader && t.reader.kind !== "owner" && !runInOrg(t.db, r.source_id, r.run_id, t.reader)) continue;
      runs.set(`${r.source_id}\n${r.run_id}`, r);
      if (r.change_id) changes.add(r.change_id);
      if (r.started_by?.startsWith("queue:")) itemIds.add(r.started_by.slice(6));
    }
  };
  const readItems = (): void => {
    const i = [...itemIds], c = [...changes];
    if (!i.length && !c.length) return;
    const where = [i.length ? `id in (${marks(i.length)})` : "", c.length ? `change_id in (${marks(c.length)})` : ""].filter(Boolean).join(" or ");
    for (const x of q.query(`select id, change_id, repo, state, created_at, finished_at from queue_items where org_id = ? and (${where})`).all(org, ...i, ...c) as Item[]) {
      if (!seesRepo(t, x.repo)) continue;
      items.set(x.id, x);
      itemIds.add(x.id);
      if (x.change_id) changes.add(x.change_id);
    }
  };
  const follow = (): void => { readItems(); readRuns(); readItems(); };
  // asked by a piece of work or a change: the proposal it came from is part of the request
  const expand = (): void => {
    follow();
    const i = [...itemIds];
    if (!i.length) return;
    const had = proposals.size;
    for (const p of q.query(`select * from proposals where org_id = ? and item_id in (${marks(i.length)})`).all(org, ...i) as PRow[]) addProposal(p);
    if (proposals.size > had) follow();
  };
  expand();

  const records = new Map<string, Scope["records"][number]>(), repairs = new Map<string, Scope["repairs"][number]>();
  const readRecordsOf = (): void => {
    const repos = new Map<string, string>();
    for (const repo of [...[...proposals.values()].map((p) => p.repo), ...[...items.values()].map((x) => x.repo), ...[...runs.values()].map((r) => r.origin_repo)])
      if (repo && seesRepo(t, repo)) repos.set(repo.toLowerCase(), repo);
    for (const p of proposals.values()) if (p.repo) for (const c of causeChanges(p)) causes.add(`${p.repo.toLowerCase()}#${c.change}`);
    const runIds = new Set([...runs.values()].map((r) => r.run_id));
    for (const [low, repo] of repos) {
      const all = t.records(repo);
      if (all === null) { notes.add(`The release records of ${repo} could not be read here, so releases of it are not known.`); continue; }
      for (const r of all) {
        const made = !!(r.ids?.work && changes.has(r.ids.work)) || !!(r.run_id && runIds.has(r.run_id));
        if (made || causes.has(`${low}#${r.change}`)) records.set(`${low}#${r.change}`, { repo, r, why: made ? "made" : "cause" });
      }
    }
  };
  readRecordsOf();
  // a repair of a released change belongs to the request that made the change
  let grew = false;
  for (const [key, x] of records) {
    if (x.why !== "made") continue;
    for (const a of q.query("select ts, result, detail from actions where kind = 'delivery.repair' and lower(target) = ? and org_id = ? and result in ('ok', 'failed') order by id").all(key, org) as { ts: string; result: string; detail: string | null }[]) {
      repairs.set(`${key}\n${a.ts}\n${a.result}`, { ts: a.ts, result: a.result, target: `${x.repo}#${x.r.change}` });
      const item = parsed<{ item?: unknown }>(a.detail)?.item;
      if (typeof item === "string" && !itemIds.has(item)) { itemIds.add(item); grew = true; }
    }
    for (const p of q.query("select * from proposals where org_id = ? and kind = 'incident' and lower(repo) = ?").all(org, x.repo.toLowerCase()) as PRow[])
      if (causeChanges(p).some((c) => c.change === x.r.change)) addProposal(p);
  }
  if (grew) { expand(); readRecordsOf(); }
  return { proposals: [...proposals.values()], items: [...items.values()], runs: [...runs.values()], records: [...records.values()], repairs: [...repairs.values()], notes: [...notes] };
}

/** Release records that could not be read leave the release unknown, which is not the same as not released. */
function readingOf(e: Expectation, signals: readonly Sig[], s: Scope): Reading {
  const live = releasedAt(s.records.filter((x) => x.why === "made").map((x) => x.r));
  if (!live && s.notes.length) return { state: "not measured", value: null, say: "Not measured: the release records could not be read." };
  return readBack(e, signals, live);
}

/** What a proposal said it would change, and the reading since its release. Null expected: nothing was stated. */
export function expectedFor(t: TimelineCtx, proposal: string): { expected: Expectation | null; reading: Reading | null } {
  const expected = expectationOf(t, proposal);
  if (!expected) return { expected, reading: null };
  const s = scopeOf(t, proposal);
  return { expected, reading: readingOf(expected, signalsOf(t, proposal), s) };
}

/** The timeline of one request, or null when nothing this reader may see belongs to that id. */
export function timelineOf(t: TimelineCtx, id: string): Timeline | null {
  const s = scopeOf(t, id);
  if (!s.proposals.length && !s.items.length && !s.runs.length) return null;
  const rows: TimelineRow[] = [], links: LinkRow[] = [];
  const request = s.items.find((x) => x.change_id)?.change_id ?? s.runs.find((r) => r.change_id)?.change_id ?? id;

  const proposals = s.proposals.map((p) => {
    const signals = signalsOf(t, p.id), expected = expectationOf(t, p.id);
    for (const g of signals) rows.push({ at: g.at, kind: "signal", say: `${g.source}${g.stand_in ? " (stand-in)" : ""}: ${g.text}`, proposal: p.id });
    const title = p.kind === "feedback" ? "Customer regression example" : p.title;
    rows.push({ at: p.kind === "feedback" ? p.at : signals[0]?.at ?? p.at, kind: p.kind === "incident" ? "incident" : "proposed", say: `${p.kind === "incident" ? "Incident" : "Proposed"}: ${title}`, proposal: p.id });
    if (expected) rows.push({ at: expected.at, kind: "expected", say: `Expected: ${expected.benefit} Measure: ${expected.measure}, ${expected.better} is better.`, proposal: p.id });
    if (p.decided_at) rows.push({ at: p.decided_at, kind: "decision", say: p.state === "proposed" ? "A decision was taken back. It waits for a person." : `The proposal is ${p.state}.`, proposal: p.id });
    const m = signals.map(measureOf).find((x) => x);
    return { id: p.id, title, state: p.state, expected, reading: expected ? readingOf(expected, signals, s) : null, suggested_measure: m ? { name: m.name, unit: m.unit } : null };
  });
  for (const x of s.items) rows.push({ at: x.created_at, kind: "work", say: `Work ${x.id} was queued. It is ${x.state}.` });
  for (const r of s.runs) rows.push({ at: r.started_at, kind: "run", say: r.ended_at ? `A run ended: ${readResult(r).word ?? "verdict not known"}.` : "A run started. No end is recorded.", source: r.source_id, run: r.run_id });
  for (const { repo, r, why } of s.records) {
    const name = `${repo} change ${r.change}`;
    if (why === "cause") {
      rows.push({ at: r.live_at ?? r.opened_at, kind: "release", say: `${name} is named as the cause of the incident.` });
      continue;
    }
    rows.push({ at: r.opened_at, kind: "release", say: `${name} was opened.` });
    if (r.merged_at) rows.push({ at: r.merged_at, kind: "release", say: `${name} was merged.` });
    if (r.live_at) rows.push({ at: r.live_at, kind: "release", say: `${name} went live.` });
    if (r.state === "taken_back") rows.push({ at: r.ended_at, kind: "release", say: `${name} was taken back.` });
    links.push({ id: `${repo}#${r.change}:${request}`, from: { type: "artifact", id: `${repo}#${r.change}`, repo }, to: { type: "request", id: request, repo }, kind: "from_request",
      source: { type: "delivery", record: `${repo}#${r.change}` }, author: null, date: r.opened_at, corrects: null, withdrawn: false });
  }
  for (const a of s.repairs) rows.push({ at: a.ts, kind: "repair", say: a.result === "ok" ? `A repair of ${a.target} was started.` : `A repair of ${a.target} could not start.` });
  // a row with no time goes last: it is not known when it happened
  rows.sort((a, b) => (a.at === null ? 1 : b.at === null ? -1 : Date.parse(a.at) - Date.parse(b.at)));
  return { request, proposals, rows, links, notes: s.notes };
}
