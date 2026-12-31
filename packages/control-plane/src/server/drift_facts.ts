// What moves over time: versions held in repositories, cost per accepted change and how each model's changes fare, each over named windows with its sample size.
// New file: routes/holes.ts and routes/targets.ts both read windows and missing tables this way, and no module owns a value set against earlier ones.
import type { Database } from "bun:sqlite";
import { rowsOf, scoped, NONE } from "../../../../loki-ts/src/measures/compute.ts";
import { KEPT_MIN, STAY_DAYS } from "../../../../loki-ts/src/measures/kept.ts";
import type { Facts, Period, Piece, Scope } from "../../../../loki-ts/src/measures/types.ts";
import type { Pkg, FileRead } from "../../../../loki-ts/src/supply/lock_read.ts";
import { covers, type View } from "../db/company.ts";

const DAY_MS = 86_400_000;
export const WINDOW_DAYS = 30;
export const WINDOWS = 6;

/** The last WINDOWS windows of WINDOW_DAYS whole UTC days, oldest first; the newest takes in today. */
export function windowsOf(now: number): Period[] {
  const end = Math.floor(now / DAY_MS) * DAY_MS + DAY_MS, len = WINDOW_DAYS * DAY_MS;
  return Array.from({ length: WINDOWS }, (_, i) => ({ from: new Date(end - (WINDOWS - i) * len).toISOString(), to: new Date(end - (WINDOWS - i - 1) * len).toISOString() }));
}

/** False when the store has no such table yet. table is a name written here, never one from a request. */
export function hasTable(sqlite: Database, table: "hole_packages" | "cost_limits"): boolean {
  try { sqlite.query(`select 1 from ${table} limit 1`).get(); return true; } catch { return false; }
}

// ---- versions held ----
interface PkgRow { org_id: string; repo: string; ecosystem: string; name: string; version: string; file: string; first_seen: string; scan_id: string }
const keyOf = (r: { file: string; ecosystem: string; name: string; version: string }): string => JSON.stringify([r.file, r.ecosystem, r.name, r.version]);

/** Keeps the packages one scan listed. A package of a file that was not read in full is left as it was, under the earlier scan's id. false: no table. */
export function keepPackages(sqlite: Database, org: string, repo: string, packages: readonly Pkg[], reads: readonly FileRead[], scanId: string, at: string): boolean {
  if (!hasTable(sqlite, "hole_packages")) return false;
  const unread = new Set(reads.filter((r) => r.state !== "read").map((r) => r.path));
  const listed = new Map<string, Pkg>();
  for (const p of packages) {
    if (p && typeof p.name === "string" && typeof p.version === "string" && typeof p.file === "string" && typeof p.ecosystem === "string" && p.name && p.version) listed.set(keyOf(p), p);
  }
  sqlite.transaction(() => {
    const had = new Map((sqlite.query("select org_id, repo, ecosystem, name, version, file, first_seen, scan_id from hole_packages where org_id = ? and repo = ?").all(org, repo) as PkgRow[]).map((r) => [keyOf(r), r]));
    const drop = sqlite.query("delete from hole_packages where org_id = ? and repo = ? and file = ? and ecosystem = ? and name = ? and version = ?");
    for (const [k, r] of had) if (!listed.has(k) && !unread.has(r.file)) drop.run(org, repo, r.file, r.ecosystem, r.name, r.version);
    const add = sqlite.query("insert into hole_packages (org_id, repo, ecosystem, name, version, file, first_seen, scan_id) values (?, ?, ?, ?, ?, ?, ?, ?) on conflict (org_id, repo, file, ecosystem, name, version) do update set scan_id = excluded.scan_id");
    for (const [k, p] of listed) add.run(org, repo, p.ecosystem, p.name, p.version, p.file, had.get(k)?.first_seen ?? at, scanId);
  })();
  return true;
}

const daysSince = (at: string, now: number): number | null => { const t = Date.parse(at); return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / DAY_MS)) : null; };

export interface VersionDrift { org: string; ecosystem: string; name: string; versions: { version: string; repos: string[]; in_scans_since: string; days_in_scans: number | null }[] }
export interface Versions { known: boolean; why: string | null; rows: VersionDrift[]; repos_without_list: string[] }

/** Packages held in more than one version across the repositories of one organisation, from the newest answered scan of each.
 *  scanned: those scans. A repository whose newest scan left no list is named, never read as having no difference. */
export function versionDrift(sqlite: Database, view: View | undefined, scanned: readonly { org: string; repo: string; scanId: string }[], now: number): Versions {
  if (!hasTable(sqlite, "hole_packages")) return { known: false, why: "Not available: this Hub does not keep the package list of a scan yet.", rows: [], repos_without_list: scanned.map((s) => s.repo).sort() };
  const groups = new Map<string, { org: string; ecosystem: string; name: string; versions: Map<string, { repos: Set<string>; since: string }> }>();
  const without: string[] = [];
  const q = sqlite.query("select org_id, repo, ecosystem, name, version, file, first_seen, scan_id from hole_packages where org_id = ? and repo = ? and scan_id = ?");
  for (const s of scanned) {
    if (view && !covers(view, s.org, s.repo)) continue;
    const rows = q.all(s.org, s.repo, s.scanId) as PkgRow[];
    if (rows.length === 0) without.push(s.repo);
    for (const r of rows) {
      const k = JSON.stringify([r.org_id, r.ecosystem, r.name]);
      const g = groups.get(k) ?? { org: r.org_id, ecosystem: r.ecosystem, name: r.name, versions: new Map() };
      const v = g.versions.get(r.version) ?? { repos: new Set<string>(), since: r.first_seen };
      v.repos.add(r.repo);
      if (r.first_seen < v.since) v.since = r.first_seen;
      g.versions.set(r.version, v);
      groups.set(k, g);
    }
  }
  const out = [...groups.values()].filter((g) => g.versions.size > 1).map((g): VersionDrift => ({
    org: g.org, ecosystem: g.ecosystem, name: g.name,
    versions: [...g.versions].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })).map(([version, v]) => ({ version, repos: [...v.repos].sort(), in_scans_since: v.since, days_in_scans: daysSince(v.since, now) })),
  })).sort((a, b) => b.versions.length - a.versions.length || a.name.localeCompare(b.name));
  return { known: true, why: null, rows: out, repos_without_list: without.sort() };
}

/** Versions with a known hole for which a fixed version is named. holed_days: since a scan first listed the hole, not since the version was released. */
export function behindAFix(rows: readonly { org: string; f: { repo: string; file: string; ecosystem: string; name: string; versions: string[]; fixed: string[]; first_seen: string; gone_at: string | null; judged: boolean } }[], now: number) {
  return rows.filter((r) => r.f.gone_at === null && r.f.fixed.length > 0)
    .map(({ org, f }) => ({ org, repo: f.repo, file: f.file, ecosystem: f.ecosystem, name: f.name, held: f.versions, fixed_in: f.fixed, holed_since: f.first_seen, holed_days: daysSince(f.first_seen, now), judged_by_newest_scan: f.judged }))
    .sort((a, b) => (b.holed_days ?? -1) - (a.holed_days ?? -1) || a.name.localeCompare(b.name));
}

// ---- cost per accepted change against a limit ----
export interface CostWindow { from: string; to: string; accepted: number; per_accepted_usd: number | null; /** the least it can be when some runs have no cost */ at_least_usd: number | null; missing: number; /** null: no limit, or not known */ over: boolean | null; say: string }
const usd = (n: number): string => `$${n.toFixed(2)}`;

export function costWindow(p: Period, c: { accepted: number; known_usd: number; missing: number; per_accepted_usd: number | null }, limit: number | null): CostWindow {
  const per = c.per_accepted_usd, floor = per === null && c.accepted > 0 && c.missing > 0 ? c.known_usd / c.accepted : null;
  const over = limit === null ? null : per !== null ? per > limit : floor !== null && floor > limit ? true : null;
  const what = c.accepted === 0 ? "No accepted change, so no cost per change."
    : per !== null ? `${usd(per)} per accepted change, ${c.accepted} accepted.`
    : `Cost not fully known: ${c.missing} part${c.missing === 1 ? "" : "s"} unmeasured, ${c.accepted} accepted.`;
  const held = limit === null ? "" : over === true ? ` Over the limit of ${usd(limit)}.` : over === false ? ` Within the limit of ${usd(limit)}.` : ` Not known against the limit of ${usd(limit)}.`;
  return { from: p.from, to: p.to, accepted: c.accepted, per_accepted_usd: per, at_least_usd: floor === null ? null : Math.round(floor * 1e6) / 1e6, missing: c.missing, over, say: `${what}${held}` };
}

// ---- accepted and held per model ----
export interface Rate { n: number; of: number; rate: number | null; text: string }
export interface ModelWindow { from: string; to: string; accepted: Rate; held: Rate }
export interface ModelRates { model: string | null; windows: ModelWindow[] }

const rateOf = (n: number, of: number): Rate =>
  of < KEPT_MIN ? { n, of, rate: null, text: `too few to say (${n} of ${of}, ${KEPT_MIN} are needed)` } : { n, of, rate: n / of, text: `${n} of ${of} (${Math.round((n / of) * 100)}%)` };

const within = (at: string | null, p: Period): boolean => at !== null && Date.parse(at) >= Date.parse(p.from) && Date.parse(at) < Date.parse(p.to);
const closedAt = (x: Piece): string | null => x.tries[x.tries.length - 1]?.ended_at ?? null;

/** accepted: of the changes merged or closed in the window, the merged ones. held: of those merged in the window, STAY_DAYS or more ago and read, the ones still standing.
 *  A change two models worked on counts under each. model null: not recorded. */
export function modelRates(f: Facts, s: Scope, periods: readonly Period[]): ModelRates[] {
  const keys = new Set<string>();
  for (const x of scoped(f, s).pieces) for (const t of x.tries) keys.add(t.model || NONE);
  return [...keys].sort().map((key) => {
    const sc: Scope = { ...s, model: key }, mine = scoped(f, sc);
    const windows = periods.map((p): ModelWindow => {
      let merged = 0, done = 0;
      for (const x of mine.pieces) {
        if (x.pr?.state === "merged" && within(x.pr.merged_at, p)) { merged++; done++; }
        else if (x.pr?.state === "closed" && !x.elsewhere && within(closedAt(x), p)) done++;
      }
      const old = (id: "standing" | "standing_known"): number => rowsOf(id, f, sc, p).filter((r) => r.at !== null && Date.parse(f.now) - Date.parse(r.at) >= STAY_DAYS * DAY_MS).length;
      return { from: p.from, to: p.to, accepted: rateOf(merged, done), held: rateOf(old("standing"), old("standing_known")) };
    });
    return { model: key === NONE ? null : key, windows };
  }).filter((m) => m.windows.some((w) => w.accepted.of > 0 || w.held.of > 0));
}
