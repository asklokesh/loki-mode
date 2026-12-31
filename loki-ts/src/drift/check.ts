// The check that names drift: two places that say different things about the same work. Read only. It names a difference with both values and
// both places and changes no number; the one thing it can do, when asked to mend, is count a runs row again from its own stored events.
// The measure functions, the Hub's facts and the trace spans come in through `Kit`, so a check can be made with stand-ins.
import { usdText } from "../measures/compute.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../engine10/events.ts";
import type { EventEnvelope } from "../engine10/types.ts";
import { hubHeaders, hubUrl } from "../util/credential_env.ts";
import { repoRuns } from "../util/repo_record.ts";
import { costUsdOf } from "../util/child_ledger.ts";
import type { Db } from "../../../packages/control-plane/src/db/migrate.ts";
import { hubKeys } from "../../../packages/control-plane/src/server/changes.ts";
import { loadEvents, projectRun, rebuildRun, underReceipt } from "../../../packages/control-plane/src/server/runs.ts";
import { runSource } from "../../../packages/control-plane/src/shipper/ship.ts";

export interface Difference {
  what: string;
  a: { where: string; value: string };
  b: { where: string; value: string };
  mend: "counted again from its events" | "send the missing lines" | "none";
  mended: boolean;
  say: string;
}
export interface DriftReport { checked_at: string; compared: number; not_compared: number; differences: Difference[]; say: string }

/** What the check needs from the measures, the Hub's facts and the trace. Every member may be absent: a part that needs a missing member is counted as
 *  not compared, never as agreeing. */
export interface Kit {
  ids: readonly string[];
  rowsOf?: (id: never, f: never, s: never, p: never) => readonly unknown[];
  figure?: (id: never, f: never, s: never, p: never, address: never) => { n: number; value: number | null; text: string };
  csvOf?: (figs: never, p: never) => string;
  factsOf?: (db: Db, view: undefined, now?: number) => unknown;
  address?: (scope: never, p: never) => never;
  spansOf?: (events: readonly EventEnvelope[], traceId: string) => readonly { kind: string }[];
  localFacts?: (repoDir: string, now?: number) => unknown;
}

/** The columns of a runs row this check reads (raw SQL: this folder has no drizzle of its own). traceId is absent on a store from before the trace column. */
interface RunRow { sourceId: string; runId: string; verdict: string | null; costUsd: number | null; partialUsd: number; totalSessions: number; endedAt: string | null; lastSeq: number; traceId?: string | null; reread?: string | null }
const COLUMNS = "source_id as sourceId, run_id as runId, verdict, cost_usd as costUsd, partial_usd as partialUsd, total_sessions as totalSessions, ended_at as endedAt, last_seq as lastSeq";
function newestRuns(db: Db, n: number): RunRow[] {
  const q = (cols: string) => db.$client.query(`select ${cols} from runs order by started_at desc limit ?`).all(n) as RunRow[];
  try { return q(`${COLUMNS}, trace_id as traceId, reread`); } catch { return q(COLUMNS); }
}

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const NEWEST = 500;
const EPS = 1e-6;
const STORED_FRESH_MS = 60 * MINUTE;

/** The measure, Hub-facts and trace functions, loaded when a check runs. The addresses are written out so a bundled build carries them. A part that cannot be loaded is absent. */
export async function loadKit(): Promise<Kit> {
  const got = async <T>(load: () => Promise<T>): Promise<Partial<T>> => { try { return await load(); } catch { return {}; } };
  const [defs, compute, facts, spans, local] = await Promise.all([
    got(() => import("../measures/defs.ts")), got(() => import("../measures/compute.ts")), got(() => import("../../../packages/control-plane/src/server/montrics_facts.ts")),
    got(() => import("../trace/spans.ts")), got(() => import("../measures/local.ts")),
  ]);
  const { rowsOf, figure, csvOf } = compute, { factsOf, address } = facts, { spansOf } = spans, { localFacts } = local;
  return { ids: Object.keys(defs.MEASURES ?? {}), rowsOf, figure, csvOf, factsOf, address, spansOf, localFacts } as unknown as Kit;
}

const money = (n: number | null | undefined): string => (n === null || n === undefined ? "not measured" : usdText(n));
/** Two amounts that round to the same cents are said as a small difference, never as two equal figures. */
const costSays = (a: number | null | undefined, b: number | null | undefined, unlike: string, alike: string): string => (money(a) === money(b) ? alike : unlike);
const same = (a: number | null | undefined, b: number | null | undefined): boolean => (a ?? null) === null || (b ?? null) === null ? (a ?? null) === (b ?? null) : Math.abs((a as number) - (b as number)) <= EPS;
const str = (x: unknown): string | null => (typeof x === "string" && x ? x : null);
const numOf = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

const summary = (now: number, compared: number, notCompared: number, differences: Difference[]): DriftReport => ({
  checked_at: new Date(now).toISOString(), compared, not_compared: notCompared, differences,
  say: differences.length === 0 ? (compared === 0 && notCompared > 0 ? "Not compared" : "Everything agrees") : differences.length === 1 ? "1 difference" : `${differences.length} differences`,
});

/** One CSV row into its cells (quoted cells may hold commas and doubled quotes). */
export function csvCells(line: string): string[] {
  const out: string[] = [];
  let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) { if (ch === "\"" && line[i + 1] === "\"") { cur += "\""; i++; } else if (ch === "\"") quoted = false; else cur += ch; }
    else if (ch === "\"") quoted = true;
    else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** The runs row of a stored run against the row its own events give. Returns the differences found, and mends when asked. */
function checkRunRow(db: Db, row: RunRow, evs: EventEnvelope[], mend: boolean, kit: Kit): { diffs: Difference[]; compared: number; notCompared: number } {
  const id = `${row.sourceId}/${row.runId}`;
  const p = underReceipt(projectRun(evs, row.sourceId, row.runId, () => null, hubKeys(db)), row.reread ?? null) as Record<string, unknown> & ReturnType<typeof projectRun>;
  const found: { what: string; a: string; b: string; say: string }[] = [];
  const add = (what: string, stored: string, again: string, say: string): void => { found.push({ what, a: stored, b: again, say }); };
  if ((row.verdict ?? null) !== (p.verdict ?? null)) add("label", String(row.verdict), String(p.verdict), `Run ${id} is labelled ${row.verdict ?? "not yet"} in the list but its own events give ${p.verdict ?? "not yet"}.`);
  if (!same(row.costUsd, p.costUsd)) add("cost", money(row.costUsd), money(p.costUsd), costSays(row.costUsd, p.costUsd, `Run ${id} costs ${money(row.costUsd)} in the list but its own events give ${money(p.costUsd)}.`, `Run ${id} has a cost in the list that differs from its own events by less than a cent.`));
  if (!same(row.partialUsd, p.partialUsd)) add("known cost", money(row.partialUsd), money(p.partialUsd), costSays(row.partialUsd, p.partialUsd, `Run ${id} has ${money(row.partialUsd)} of known cost in the list but its own events give ${money(p.partialUsd)}.`, `Run ${id} has a known cost in the list that differs from its own events by less than a cent.`));
  if (row.totalSessions !== p.totalSessions) add("sessions", String(row.totalSessions), String(p.totalSessions), `Run ${id} counts ${row.totalSessions} sessions in the list but its own events give ${p.totalSessions}.`);
  if ((row.endedAt ?? null) !== (p.endedAt ?? null)) add("end", String(row.endedAt), String(p.endedAt), `Run ${id} ends at ${row.endedAt ?? "no end"} in the list but its own events give ${p.endedAt ?? "no end"}.`);
  if (row.lastSeq !== p.lastSeq) add("lines", String(row.lastSeq), String(p.lastSeq), `Run ${id} holds lines up to ${row.lastSeq} in the list but its events reach ${p.lastSeq}.`);
  const rowTrace = row.traceId;
  if (rowTrace !== undefined) {
    const again = str(p["traceId"]) ?? str(evs.find((e) => e.type === "run.started")?.data["trace_id"]);
    if ((str(rowTrace) ?? null) !== again) add("trace id", String(str(rowTrace)), String(again), `Run ${id} has trace id ${str(rowTrace) ?? "none"} in the list but its first line gives ${again ?? "none"}.`);
  }
  let mended = false;
  if (found.length > 0 && mend) { try { rebuildRun(db, row.sourceId, row.runId); mended = true; } catch { mended = false; } }
  const diffs = found.map((f): Difference => ({
    what: `${id}: ${f.what}`, a: { where: "the runs list", value: f.a }, b: { where: "the run's own events", value: f.b },
    mend: "counted again from its events", mended, say: `${f.say} ${mended ? "It was counted again from its events." : "Counting it again from its events mends it."}`,
  }));
  return { diffs, compared: 1, notCompared: 0 };
}

/** Sessions in the log against session spans; model.call dollars plus the sessions' own dollars against the run's cost. */
function checkRunTrace(row: RunRow, evs: EventEnvelope[], kit: Kit): { diffs: Difference[]; compared: number; notCompared: number } {
  const id = `${row.sourceId}/${row.runId}`;
  const diffs: Difference[] = [];
  let compared = 0, notCompared = 0;
  const inLog = evs.filter((e) => e.type === "session.started").length;
  const traceId = str(evs.find((e) => e.type === "run.started")?.data["trace_id"]);
  if (kit.spansOf && traceId) {
    const spans = kit.spansOf(evs, traceId).filter((s) => s.kind === "session").length;
    compared++;
    if (spans !== inLog) diffs.push({ what: `${id}: sessions in the trace`, a: { where: "the log", value: String(inLog) }, b: { where: "the trace", value: String(spans) }, mend: "none", mended: false, say: `Run ${id} has ${inLog} sessions in its log but ${spans} session bars in its trace.` });
  } else notCompared++;
  const calls = evs.filter((e) => e.type === "model.call");
  if (row.endedAt && calls.length > 0 && row.costUsd !== null) {
    const sessionUsd = costUsdOf(evs) ?? 0;
    const callUsd = calls.reduce((s, e) => s + (numOf(e.data["usd"]) ?? 0), 0);
    compared++;
    if (Math.abs(sessionUsd + callUsd - row.costUsd) > EPS) diffs.push({ what: `${id}: cost against its calls`, a: { where: "the run's cost", value: money(row.costUsd) }, b: { where: "sessions plus model calls", value: money(sessionUsd + callUsd) }, mend: "none", mended: false, say: `Run ${id} costs ${money(row.costUsd)} but its sessions (${money(sessionUsd)}) and model calls (${money(callUsd)}) add up to ${money(sessionUsd + callUsd)}.` });
  } else notCompared++;
  return { diffs, compared, notCompared };
}

/** Each measure and each organisation: the figure's n against the length of its rows, and the page answer against the CSV. */
function checkMeasures(db: Db, kit: Kit, now: number): { diffs: Difference[]; compared: number; notCompared: number } {
  const { rowsOf, figure, csvOf, factsOf, address } = kit;
  if (!rowsOf || !figure || !factsOf || !address || kit.ids.length === 0) return { diffs: [], compared: 0, notCompared: 1 };
  const diffs: Difference[] = [];
  let compared = 0;
  const period = { from: new Date(now - 30 * DAY).toISOString(), to: new Date(now).toISOString() };
  const orgs = (db.$client.query("select distinct org_id as o from runs where org_id is not null").all() as { o: string }[]).map((r) => r.o);
  const scopes: { name: string; scope: Record<string, string> }[] = [{ name: "all organisations", scope: {} }, ...orgs.map((o) => ({ name: `organisation ${o}`, scope: { org: o } }))];
  let facts: unknown;
  try { facts = factsOf(db, undefined, now); } catch { return { diffs, compared, notCompared: 1 }; }
  const call = (f: unknown, ...a: unknown[]): never => (f as (...x: unknown[]) => never)(...a);
  const addr = call(address, {}, period) as unknown;
  for (const { name, scope } of scopes) {
    const figs: { id: string; n: number; value: number | null; text: string }[] = [];
    for (const id of kit.ids) {
      const fig = call(figure, id, facts, scope, period, addr) as unknown as { n: number; value: number | null; text: string };
      const rows = call(rowsOf, id, facts, scope, period) as unknown as readonly unknown[];
      compared++;
      figs.push({ id, n: fig.n, value: fig.value, text: fig.text });
      if (fig.n !== rows.length) diffs.push({ what: `${id}, ${name}: number against rows`, a: { where: "the number", value: String(fig.n) }, b: { where: "its rows", value: String(rows.length) }, mend: "none", mended: false, say: `The number for ${id} (${name}) says ${fig.n} but its list holds ${rows.length} rows.` });
    }
    if (csvOf && name === "all organisations") {
      const lines = String(call(csvOf, figs, period)).split("\n").filter((l) => l !== "");
      const head = lines.length > 0 ? csvCells(lines[0]!) : [];
      const at = head.indexOf("value"), idAt = head.indexOf("measure");
      const byId = new Map(lines.slice(1).map((l) => csvCells(l)).map((c) => [c[idAt] ?? "", c[at] ?? ""]));
      for (const f of figs) {
        compared++;
        const csv = byId.get(f.id), page = f.value === null ? "" : String(f.value);
        if (csv !== page) diffs.push({ what: `${f.id}: page against CSV`, a: { where: "the page", value: page === "" ? "not measured" : page }, b: { where: "the CSV", value: csv === undefined ? "no row" : csv === "" ? "not measured" : csv }, mend: "none", mended: false, say: `The page shows ${page === "" ? "not measured" : page} for ${f.id} and the CSV shows ${csv === undefined ? "no row" : csv === "" ? "not measured" : csv}.` });
      }
    }
  }
  return { diffs, compared, notCompared: 0 };
}

/** mend: count a differing runs row again from its events, for every run or only for those it says yes to. */
export function checkHub(db: Db, opts: { mend?: boolean | ((sourceId: string, runId: string) => boolean); newest?: number; now?: number; kit?: Kit } = {}): DriftReport {
  const now = opts.now ?? Date.now(), kit = opts.kit ?? { ids: [] };
  const differences: Difference[] = [];
  let compared = 0, notCompared = 0;
  const add = (r: { diffs: Difference[]; compared: number; notCompared: number }): void => { differences.push(...r.diffs); compared += r.compared; notCompared += r.notCompared; };
  try { add(checkMeasures(db, kit, now)); } catch { notCompared++; }
  const rows = newestRuns(db, opts.newest ?? NEWEST);
  // a run older than the newest ones is not looked at: one not compared each, like a run whose events cannot be loaded
  notCompared += Math.max(0, Number((db.$client.query("select count(*) as n from runs").get() as { n: number }).n) - rows.length);
  for (const row of rows) {
    let evs: EventEnvelope[];
    try { evs = loadEvents(db, row.sourceId, row.runId); } catch { notCompared++; continue; }
    if (evs.length === 0) { notCompared++; continue; }
    try { add(checkRunRow(db, row, evs, typeof opts.mend === "function" ? opts.mend(row.sourceId, row.runId) : opts.mend === true, kit)); add(checkRunTrace(row, evs, kit)); } catch { notCompared++; }
  }
  return summary(now, compared, notCompared, differences);
}

const SENT_FILE = "trace-sent.json";
/** The lines of each local run against what the Hub holds; local figures against the Hub's page for the same repository; spans kept and not sent. */
export async function checkLocal(repoDir: string, hub: { url: string; headers: Record<string, string> } | null, opts: { env?: NodeJS.ProcessEnv; kit?: Kit; now?: number; fetchImpl?: typeof fetch } = {}): Promise<DriftReport> {
  const env = opts.env ?? process.env, now = opts.now ?? Date.now(), doFetch = opts.fetchImpl ?? fetch;
  const differences: Difference[] = [];
  let compared = 0, notCompared = 0, missingOnHub = false, elsewhere = false, repo: string | null = null;
  const base = hub ? hubUrl(env, hub.url).replace(/\/+$/, "") : null;
  const get = async (path: string): Promise<{ status: number; body: unknown } | null> => {
    if (!base || !hub) return null;
    try { const r = await doFetch(`${base}${path}`, { headers: hub.headers, signal: AbortSignal.timeout(15_000) }); return { status: r.status, body: await r.json().catch(() => null) }; } catch { return null; }
  };
  const here = new Set<string>();
  for (const { id, dir } of repoRuns(repoDir)) {
    here.add(id);
    let evs: EventEnvelope[];
    // a log that cannot be read says nothing about its run, so the local figures cannot be held against the Hub's either
    try { evs = readEvents(join(dir, "events.jsonl")); } catch { notCompared++; elsewhere = true; continue; }
    if (evs.length === 0) { notCompared++; continue; }
    const mine = evs.map((e) => e.seq);
    repo ??= str(evs.find((e) => e.type === "run.started")?.data["origin_repo"])?.toLowerCase() ?? null;
    const source = runSource(dir, repoDir), where = `${source}/${id}`;
    const sent = existsSync(join(dir, SENT_FILE)) ? (() => { try { return JSON.parse(readFileSync(join(dir, SENT_FILE), "utf8")) as { kept?: number }; } catch { return null; } })() : null;
    if (sent && typeof sent.kept === "number" && sent.kept > 0) {
      differences.push({ what: `${where}: trace spans not sent`, a: { where: "this machine", value: `${sent.kept} spans kept` }, b: { where: "the tracing tool", value: "not received" }, mend: "none", mended: false, say: `Run ${id} has ${sent.kept} trace spans kept here that were not sent yet; they go at the next loki start.` });
    }
    const hubRun = await get(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(id)}`);
    if (!hubRun) { notCompared++; continue; }
    if (hubRun.status === 404) {
      compared++; missingOnHub = true;
      differences.push({ what: `${where}: lines on the Hub`, a: { where: "this machine", value: `${mine.length} lines` }, b: { where: "the Hub", value: "none" }, mend: "send the missing lines", mended: false, say: `Run ${id} has ${mine.length} lines here and the Hub holds none of them. Send the missing lines.` });
      continue;
    }
    // the Hub's own lines, to catch a Hub that holds lines 4 to 8 and so reaches the same last line as this machine
    const held = new Set<number>();
    let after: number | null = null, more = true, ok = hubRun.status === 200;
    while (ok && more) {
      const page = await get(`/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(id)}/events?${after === null ? "" : `after=${after}&`}limit=1000`);
      const b = page?.body as { events?: { seq: number }[]; next_after?: number | null; has_more?: boolean } | null | undefined;
      if (!page || page.status !== 200 || !b || !Array.isArray(b.events)) { ok = false; break; }
      let last: number = after ?? -1;
      for (const e of b.events) {
        if (typeof e?.seq !== "number" || !Number.isSafeInteger(e.seq) || e.seq <= last) { ok = false; break; }
        held.add(e.seq);
        last = e.seq;
      }
      if (!ok) break;
      more = b.has_more === true;
      if (more) {
        const next = b.next_after;
        if (!b.events.length || next !== last || last > 999_999_999_999_999) { ok = false; break; }
        after = last;
      }
    }
    if (!ok) { notCompared++; continue; }
    compared++;
    const missing = mine.filter((s) => !held.has(s));
    if (missing.length > 0) {
      missingOnHub = true;
      differences.push({ what: `${where}: lines on the Hub`, a: { where: "this machine", value: `${mine.length} lines` }, b: { where: "the Hub", value: `${held.size} lines` }, mend: "send the missing lines", mended: false, say: `Run ${id} has ${mine.length} lines here and the Hub holds ${held.size}, so ${missing.length} are missing there. The record is not edited; send the missing lines.` });
    }
  }
  // runs the Hub holds for this repository that live on another machine: nothing here to compare them with, so they are counted as not compared
  if (base && repo) {
    // the Hub answers in pages; a list not read to its end may hide such a run
    let cursor = 0;
    for (;;) {
      const list = await get(`/v1/runs?repo=${encodeURIComponent(repo)}&limit=500${cursor ? `&cursor=${cursor}` : ""}`);
      const b = list?.body as { runs?: { run_id?: string; origin_repo?: string | null }[]; next_cursor?: string | null } | null | undefined;
      if (list?.status !== 200 || !b || !Array.isArray(b.runs)) { notCompared++; elsewhere = true; break; }
      for (const r of b.runs) if (typeof r.run_id === "string" && !here.has(r.run_id) && (r.origin_repo ?? "").toLowerCase() === repo) { notCompared++; elsewhere = true; }
      if (b.next_cursor === null || b.next_cursor === undefined) break;
      const next = Number(b.next_cursor);
      if (!Number.isSafeInteger(next) || next <= cursor) { notCompared++; elsewhere = true; break; }
      cursor = next;
    }
  }
  // local figures against the Hub's page for the same repository, only when the lines agree (a missing line explains any gap by itself) and no run of it
  // lives on another machine (the Hub then rightly counts more)
  const kit = opts.kit;
  if (base && repo && !missingOnHub && !elsewhere && kit?.localFacts && kit.figure && kit.address) {
    try {
      const period = { from: new Date(now - 30 * DAY).toISOString(), to: new Date(now).toISOString() };
      const facts = kit.localFacts(repoDir, now), scope = { repo };
      const addr = (kit.address as unknown as (s: unknown, p: unknown) => unknown)(scope, period);
      const fig = (kit.figure as unknown as (...a: unknown[]) => { n: number; value: number | null; text: string })("sessions", facts, scope, period, addr);
      const page = await get(`/v1/montrics?from=${encodeURIComponent(period.from)}&to=${encodeURIComponent(period.to)}&repo=${encodeURIComponent(repo)}`);
      const hubFig = (page?.body as { activity?: { sessions?: { n: number } } } | null | undefined)?.activity?.sessions;
      if (hubFig && typeof hubFig.n === "number") {
        compared++;
        if (hubFig.n !== fig.n) differences.push({ what: `${repo}: sessions`, a: { where: "this machine", value: String(fig.n) }, b: { where: "the Hub's page", value: String(hubFig.n) }, mend: "none", mended: false, say: `This machine counts ${fig.n} sessions for ${repo} in the last 30 days and the Hub's page counts ${hubFig.n}.` });
      } else notCompared++;
    } catch { notCompared++; }
  }
  return summary(now, compared, notCompared, differences);
}

/** True when a stored report is still fresh enough to answer. */
export const reportFresh = (checkedAt: string, now: number = Date.now()): boolean => now - Date.parse(checkedAt) < STORED_FRESH_MS;

/** The Hub address and headers a person's loki command uses (LOKI_CONTROL_URL, else a live local one), or null when none is reachable. */
export async function hubOf(env: NodeJS.ProcessEnv = process.env): Promise<{ url: string; headers: Record<string, string> } | null> {
  let raw: string | null = env["LOKI_CONTROL_URL"] ?? null;
  if (!raw) { try { raw = await (await import("../../../packages/control-plane/src/shipper/discover.ts")).discoverControlUrl(env); } catch { raw = null; } }
  if (!raw) return null;
  const url = hubUrl(env, raw);
  return { url, headers: hubHeaders(env, url) };
}

/** The plain lines `loki doctor --numbers` prints for a report. */
export function renderReport(r: DriftReport): string {
  const head = `${r.say}: ${r.compared} compared, ${r.not_compared} not compared`;
  if (r.differences.length === 0) return head;
  return [head, ...r.differences.map((d) => `- ${d.say} (${d.a.where}: ${d.a.value}; ${d.b.where}: ${d.b.value}; mend: ${d.mend})`)].join("\n");
}
