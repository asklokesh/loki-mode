// Who a production deploy affected, from what is configured or already received. New file: no module owns this question.
// Two sources, never added together: a number the target declares with kind "affected" (read with a plain GET, only for the
// build that is live now) and the error, alert and slow signals this organisation received about the deploy. A source that
// reads nothing is unknown, never zero. Customer names are counted and never returned.
import type { Database } from "bun:sqlite";
import { readCount } from "../../../../loki-ts/src/ship/after_deploy.ts";
import { readShip, settled, standings, type ReadLine } from "../../../../loki-ts/src/ship/ledger.ts";
import { addressRefusal } from "../../../../loki-ts/src/ship/number.ts";
import { productionPolicy, type TargetSpec, type WatchedNumberSpec } from "../../../../loki-ts/src/ship/targets.ts";
import { recordDir } from "../../../../loki-ts/src/util/repo_record.ts";
import { isIncident } from "../../../../loki-ts/src/integrations/signal.ts";

export interface AffectedRow {
  source: string;
  from: "configured" | "signals";
  what: string;
  /** null: this source did not say. Never read as zero. */
  value: number | null;
  unit: string | null;
  read_at: string | null;
  /** from and to: the times of the signals counted. window_s: the period a configured number declares. null: not stated by the source */
  period: { from: string | null; to: string | null; window_s: number | null };
  limit: { direction: "max" | "min"; limit: number; outside: boolean } | null;
  stand_in: boolean;
  note: string | null;
}
export interface AffectedDeploy { deploy: string; target: string; commit: string; live_from: string; live_until: string | null; rehearsal: boolean; state: "read" | "unknown"; say: string; rows: AffectedRow[] }
export interface AffectedAnswer { repo: string; deploys: AffectedDeploy[]; say: string }

interface Ask {
  sql: Database;
  org: string;
  repo: string;
  /** the folder of the repository, and the key of its ship record */
  dir: string;
  key: string;
  /** Loki's own copy holds no rules a person set, so no configured source is read from it */
  copy: boolean;
  deploy: string | null;
  /** false for a reader of the organisation: a deploy enrolled for a team's incident work is not listed to them */
  owner: boolean;
}

type Site = { deploy: string; target: string; commit: string; from: string; until: string | null; rehearsal: boolean; live: boolean };

/** The production builds asked about: the one named, else what stands in production for each target now and its newest deploy (one taken back is still asked about). */
function sitesOf(lines: ReadLine[], a: Ask): Site[] {
  const moves = settled(lines).filter((l) => l.trusted && (l.kind === "deploy" || l.kind === "rollback") && l.environment === "production" && l.target !== null);
  const live = new Set(standings(lines).filter((s) => s.environment === "production" && s.commit !== null).map((s) => s.deploy));
  const newest = new Map(moves.filter((l) => l.kind === "deploy").map((l) => [l.target, l.id]));
  const siteOf = (l: ReadLine): Site => {
    const next = live.has(l.id) ? undefined : moves.find((m) => m.target === l.target && m.id !== l.id && lines.indexOf(m) > lines.indexOf(l));
    return { deploy: l.id, target: l.target!, commit: l.commit!, from: lines.find((x) => x.id === l.id)?.at ?? l.at, until: next?.at ?? null, rehearsal: l.data["rehearsal"] === true,
      // live: what stands there now, and that is this build (a failed move leaves the one before it).
      live: live.has(l.id) && (l.data["now"] as { commit?: unknown } | null | undefined)?.commit === l.commit };
  };
  return moves.filter((l) => (a.deploy ? l.id === a.deploy : live.has(l.id) || newest.get(l.target) === l.id) &&
    l.commit !== null && (a.owner || l.data["incident_scope"] === undefined)).map(siteOf);
}

const originOf = (url: string): string | null => { try { return new URL(url).origin; } catch { return null; } };

async function configured(a: Ask, spec: TargetSpec, n: WatchedNumberSpec, site: Site): Promise<AffectedRow> {
  const row: AffectedRow = { source: n.name, from: "configured", what: "the number the target declares for who is affected", value: null, unit: n.unit ?? null,
    read_at: null, period: { from: null, to: null, window_s: n.window_s ?? null }, limit: null, stand_in: false, note: null };
  if (site.rehearsal) return { ...row, note: "This deploy was a rehearsal, so the source was not read." };
  if (!site.live) return { ...row, note: "This build is not what runs on this target, so a number read now is not about it." };
  if (site.until !== null) return { ...row, note: "A later move happened on this target, so a number read now is not about this build." };
  const origin = originOf(n.url);
  if (!origin || (await addressRefusal(origin))) return { ...row, note: "This address cannot be read." };
  // The monitor key goes only to the address the target's error count already uses.
  const keyed = spec.errors !== undefined && originOf(spec.errors.url) === origin;
  const value = await readCount({ ...spec, errors: { url: n.url, field: n.field } }, "production", {}, keyed ? recordDir(a.key) : undefined);
  const read_at = new Date().toISOString();
  if (value === null) return { ...row, read_at, note: "The source did not answer with a whole number." };
  const outside = n.direction === "max" ? value > n.limit : value < n.limit;
  return { ...row, value, read_at, limit: { direction: n.direction, limit: n.limit, outside }, note: "The source decides which period this number covers." };
}

interface Received { source: string; customer: string | null; count: number; stand_in: number; at: string; last_at: string | null; kind: string | null; release: string | null; state: string | null }

/** Signals of this organisation on the incidents whose recorded cause is this deploy. */
function received(a: Ask, site: Site): AffectedRow[] {
  const incidents = (a.sql.query("select id, cause from proposals where org_id = ? and kind = 'incident' and lower(repo) = lower(?)").all(a.org, a.repo) as { id: string; cause: string | null }[])
    .filter((p) => {
      try {
        const c = JSON.parse(p.cause ?? "null") as { named_by?: string; deploy_id?: string; target?: string; environment?: string } | null;
        return c?.named_by === "deployment" && c.deploy_id === site.deploy && c.target === site.target && c.environment === "production";
      } catch { return false; }
    });
  const bySource = new Map<string, Received[]>();
  for (const p of incidents) {
    const rows = a.sql.query("select source, customer, count, stand_in, at, last_at, kind, release, state from signals where org_id = ? and proposal_id = ?").all(a.org, p.id) as Received[];
    for (const s of rows) {
      if (s.state === "resolved" || !isIncident({ kind: s.kind } as Parameters<typeof isIncident>[0])) continue;
      // A later build's trouble can join an older incident: one that names another commit, or came outside the time this build was live, is not counted.
      const hex = s.release && /^[a-f0-9]{7,64}$/i.test(s.release) ? s.release.toLowerCase() : null;
      const named = hex !== null && site.commit.toLowerCase().startsWith(hex);
      const at = Date.parse(s.at);
      if (!named && (hex !== null || !(at >= Date.parse(site.from)) || (site.until !== null && at >= Date.parse(site.until)))) continue;
      bySource.set(s.source, [...(bySource.get(s.source) ?? []), s]);
    }
  }
  return [...bySource].flatMap(([source, rows]) => {
    const times = rows.flatMap((s) => [s.at, ...(s.last_at ? [s.last_at] : [])]).sort();
    const base = { source, from: "signals" as const, read_at: times.at(-1) ?? null, period: { from: times[0] ?? null, to: times.at(-1) ?? null, window_s: null }, limit: null, stand_in: rows.some((s) => s.stand_in === 1) };
    const customers = new Set(rows.flatMap((s) => (s.customer ? [s.customer] : []))).size;
    return [
      { ...base, what: "customers named in its signals", value: customers || null, unit: "customers",
        note: customers ? "Only customers a signal named. Others may be affected." : "No signal named a customer." },
      { ...base, what: "occurrences its signals reported", value: rows.reduce((n, s) => n + s.count, 0), unit: "reports", note: "Reports received, not a count of requests." },
    ];
  });
}

export async function affectedFor(a: Ask): Promise<AffectedAnswer> {
  const sites = sitesOf(readShip(recordDir(a.key)), a);
  let targets: TargetSpec[] | null = null;
  if (!a.copy) try { targets = productionPolicy(a.dir).targets; } catch { /* unknown, said below */ }
  const deploys: AffectedDeploy[] = [];
  for (const site of sites) {
    const spec = targets?.find((t) => t.name === site.target);
    const numbers = spec?.numbers?.filter((n) => n.kind === "affected") ?? [];
    const rows: AffectedRow[] = [];
    for (const n of numbers) rows.push(await configured(a, spec!, n, site));
    rows.push(...received(a, site));
    const read = rows.some((r) => r.value !== null);
    const rules = targets === null ? " The deploy rules of this repository cannot be read here, so no configured source was read." : numbers.length ? "" : " The target declares no number for who is affected.";
    deploys.push({ deploy: site.deploy, target: site.target, commit: site.commit, live_from: site.from, live_until: site.until, rehearsal: site.rehearsal,
      state: read ? "read" : "unknown", say: `${read ? "Read from the sources below." : "Who was affected is unknown: nothing reads it."}${rules}`, rows });
  }
  return { repo: a.repo, deploys, say: deploys.length ? "" : a.deploy ? "No production deploy with that id is recorded." : "No build is recorded in production, so there is no deploy to ask about." };
}
