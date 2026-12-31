// What the verify stage stored as its reading of a change (events row type "stage.completed", stage "verify", data.risk), served as one view, and a person's
// say that the reading was wrong. Read only: no tier, label, approval or run is ever written here (the label code is loki-ts util/check_result.ts classifyRisk).
// After "too low" it says how a person protects the folder. Loki does not start that as work: a run never delivers a file under .loki/ (e10ext/commit_filter.ts).
// A run with no stored reading has no view: no reading is never "routine".
import type { Db } from "../db/migrate.ts";
import type { Actor } from "./actor.ts";
import { isAgentActor } from "./agent_actor.ts";
import { audit } from "./audit.ts";
import type { NeedAction } from "./routes/needs.ts";
import { loadEvents, reachView } from "./runs.ts";
import { CHECKS_MAX_ITEMS, checkFolder, checksReadFor } from "./routes/work.ts";

export interface RiskView {
  tier: "high" | "medium" | "low"; reading: "look" | "routine"; reasons: string[];
  look: { path: string; line: number | null; why: string; href: string | null }[];
  not_checked: string[]; kind: string; record: { kind: string; calls: number; wrong: number };
  mine: "too_high" | "too_low" | null; wrong_call: NeedAction; protect: { glob: string; text: string } | null;
}
type Rec = Record<string, unknown>;
const TIERS = ["high", "medium", "low"] as const;
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const mine = (a: Actor | null): string => a?.label ?? "owner";
const orgOf = (a: Actor | null): string | null => (a && a.kind !== "owner" ? a.orgId : null);

/** The newest stored reading of a run, as written; null when the run has none or the row is not readable. */
function stored(db: Db, source: string, run: string): Rec | null {
  const row = db.$client.query("select data d from events where source_id = ? and run_id = ? and type = 'stage.completed' and stage = 'verify' order by seq desc limit 1").get(source, run) as { d: string } | null | undefined;
  if (!row) return null;
  try {
    const d = JSON.parse(row.d) as Rec, r = d["risk"];
    return r && typeof r === "object" && !Array.isArray(r) && (TIERS as readonly string[]).includes(String((r as Rec)["tier"])) ? (r as Rec) : null;
  } catch { return null; }
}
const kindOf = (r: Rec): string => {
  const s = (r["stats"] && typeof r["stats"] === "object" ? r["stats"] : {}) as Rec;
  return strs(s["critical"])[0] ?? strs(s["sensitive"])[0] ?? (strs(s["api"]).length ? "api" : "other");
};

/** How often a person said Loki read changes of this kind wrongly, in the caller's organisation (the owner reads all). */
function recordOf(db: Db, kind: string, org: string | null): RiskView["record"] {
  try {
    const q = `select count(distinct source_id || '/' || run_id) c, count(*) w from risk_calls where kind = ?${org === null ? "" : " and org_id = ?"}`;
    const r = db.$client.query(q).get(...(org === null ? [kind] : [kind, org])) as { c: number; w: number } | null | undefined;
    return { kind, calls: r?.c ?? 0, wrong: r?.w ?? 0 };
  } catch { return { kind, calls: 0, wrong: 0 }; }
}

/** The repository of a run as owner/name; null when it is not known or is only a checkout on one machine. */
function repoOfRun(db: Db, source: string, run: string): string | null {
  const row = db.$client.query("select origin_repo r from runs where source_id = ? and run_id = ?").get(source, run) as { r: string | null } | null | undefined;
  const repo = row?.r ?? "";
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && !repo.startsWith("checkout.local/") ? repo : null;
}

/** Said only upward. The path is data from a repository and a person copies it, so only plain folder names are named; the root is never named. */
function protectOf(path: string, repo: string): RiskView["protect"] {
  const dirs = path.split("/").slice(0, -1);
  if (!dirs.length || dirs.some((d) => d === "." || d === ".." || !/^[A-Za-z0-9_.@+-]+$/.test(d))) return null;
  const glob = `/${dirs.join("/")}/**`;
  return { glob, text: `To always look at changes under ${glob} in ${repo}, add "${glob}" to the critical_paths list in .loki/config.json and commit that file yourself (git add -f .loki/config.json, because git leaves .loki out). It counts once it is on the branch Loki starts from.` };
}

/** True when the caller belongs to an organisation and the run is not one of its runs. */
function notTheirs(db: Db, source: string, run: string, org: string | null): boolean {
  if (org === null) return false;
  const own = db.$client.query("select org_id o from runs where source_id = ? and run_id = ?").get(source, run) as { o: string | null } | null | undefined;
  return !own || own.o !== org;
}

export type RanResult = "passed" | "failed" | "flaky" | "not_run";
export interface RanRow { name: string; cmd: string | null; cwd: string | null; result: RanResult; seconds: number | null; why: string | null }
export interface RanView {
  /** false: the run recorded no check result, so which checks ran is not known */ known: boolean;
  counts: Record<RanResult, number>; rows: RanRow[]; /** rows counted and not listed */ cut: number;
  /** what the code host's checks of the pull request read; null when not read */ host: { red: string[]; running: string[] } | null;
}
// a word this list does not know is not a pass
const RESULT: Readonly<Record<string, RanResult>> = { pass: "passed", fail: "failed", flaky: "flaky", not_run: "not_run" };
const RAN_ORDER: readonly RanResult[] = ["failed", "not_run", "flaky", "passed"];
const textOf = (v: unknown, max: number): string | null => (typeof v === "string" ? v.slice(0, max) : null);

// many checks share these names (every held-out test is "holdout", every failed checklist item "checklist"), so all of the latest verify attempt's are kept
const SHARED = ["holdout", "checklist"] as const;
/** The newest result of each check name. The verify stage's stored checks win over its events: a failed checklist item is only there. */
function recorded(db: Db, source: string, run: string): [string, Rec][] {
  const by = new Map<string, Rec[]>();
  const forget = (): void => { for (const n of SHARED) by.delete(n); };
  for (const e of loadEvents(db, source, run)) {
    const d = e.data as Rec | undefined;
    if (e.type === "test.result" && typeof d?.["name"] === "string") {
      const name = d["name"];
      by.set(name, (SHARED as readonly string[]).includes(name) ? [...(by.get(name) ?? []), d] : [d]);
    } else if (e.stage === "verify" && e.type === "stage.started") forget();
    else if (e.stage === "verify" && e.type === "stage.completed" && Array.isArray(d?.["checks"])) {
      forget();
      const last = new Map<string, Rec[]>();
      for (const c of d["checks"] as (Rec | null)[]) if (typeof c?.["name"] === "string") last.set(c["name"], [...(last.get(c["name"]) ?? []), c]);
      for (const [name, list] of last) by.set(name, list);
    }
  }
  return [...by].flatMap(([name, list]) => list.map((d): [string, Rec] => [name, d]));
}

/** The checks a run recorded (recorded above). Names, commands and reasons are a run's text: shown as text only. */
export function ranOf(db: Db, source: string, run: string, prUrl: string | null, actor: Actor | null): RanView | null {
  if (notTheirs(db, source, run, orgOf(actor))) return null;
  const all: RanRow[] = recorded(db, source, run).map(([name, d]) => {
    const cmd = textOf(d["cmd"], 2000);
    return { name, cmd, cwd: textOf(d["cwd"], 400) ?? (cmd ? checkFolder(name, cmd) : null), result: (Object.hasOwn(RESULT, String(d["result"])) ? RESULT[String(d["result"])]! : "not_run"),
      seconds: typeof d["duration_s"] === "number" ? d["duration_s"] : null, why: textOf(d["reason"], 600) };
  }).sort((a, b) => RAN_ORDER.indexOf(a.result) - RAN_ORDER.indexOf(b.result));
  const counts: Record<RanResult, number> = { passed: 0, failed: 0, flaky: 0, not_run: 0 };
  for (const r of all) counts[r.result]++;
  const own = db.$client.query("select org_id o from runs where source_id = ? and run_id = ?").get(source, run) as { o: string | null } | null | undefined;
  const host = own ? checksReadFor(db, own.o, prUrl) : null;
  return { known: all.length > 0, counts, rows: all.slice(0, CHECKS_MAX_ITEMS), cut: Math.max(0, all.length - CHECKS_MAX_ITEMS), host: host ? { red: host.red, running: host.running } : null };
}

const REACH_SHOWN = 10;
/** What an approver is told beside the deferred checks: what the change reaches that needs a yes, and what was not read about it. It only adds lines;
 *  the tier is the stored reading's and is never worked out from this. */
function reachOpen(db: Db, source: string, run: string): string[] {
  const rows = db.$client.query("select type, stage, data from events where source_id = ? and run_id = ? and (type = 'estate.reach' or (stage = 'plan' and type in ('stage.completed', 'stage.skipped', 'stage.failed'))) order by seq").all(source, run) as { type: string; stage: string | null; data: string }[];
  const v = reachView(rows.flatMap((r) => {
    try { return [{ type: r.type, stage: r.stage, data: JSON.parse(r.data) as Rec }]; } catch { return []; }
  }) as Parameters<typeof reachView>[0]);
  if (!v) return [];
  if ("before_build" in v) {
    const { systems, unread } = v.before_build!;
    if (systems === 0 || unread === 0) return [];
    return [unread === null ? "What depends on this change is unknown: the systems were not all read before the build." : `Not read before the build: ${unread}.`];
  }
  const some = (list: readonly string[]): string[] => [...list.slice(0, REACH_SHOWN), ...(list.length > REACH_SHOWN ? [`and ${list.length - REACH_SHOWN} more like the line above`] : [])];
  const elsewhere = v.counts.elsewhere ?? 0;
  return [
    ...(v.systems === null ? ["What this change reaches in the systems Loki reads is unknown."] : []),
    // a file that was not read is said once, by its own line below
    ...some(v.needs_yes.filter((n) => n.why !== "not_read").map((n) => `Needs a yes: ${n.what}: ${n.why}, ${n.detail}`)),
    ...some(v.unread.map((u) => `Not read: ${u.file}${u.line === null ? "" : `:${u.line}`}: ${u.why}`)),
    ...(elsewhere ? [`Not read in files this change did not touch: ${elsewhere}.`] : []),
    ...(v.left_out ? [`Rows of the reach record that could not be shown: ${v.left_out}.`] : []),
  ];
}

export function riskOf(db: Db, source: string, run: string, prUrl: string | null, actor: Actor | null): RiskView | null {
  const org = orgOf(actor);
  if (notTheirs(db, source, run, org)) return null;
  const r = stored(db, source, run);
  if (!r) return null;
  const kind = kindOf(r);
  const look = (Array.isArray(r["look"]) ? (r["look"] as unknown[]) : []).slice(0, 3).flatMap((x) => {
    const o = x as Rec | null;
    return o && typeof o["path"] === "string" ? [{ path: o["path"], line: typeof o["line"] === "number" ? o["line"] : null, why: typeof o["why"] === "string" ? o["why"] : "", href: prUrl ? `${prUrl}/files` : null }] : [];
  });
  let said: RiskView["mine"] = null;
  try {
    const m = db.$client.query("select said s from risk_calls where source_id = ? and run_id = ? and actor = ?").get(source, run, mine(actor)) as { s: string } | null | undefined;
    if (m?.s === "too_high" || m?.s === "too_low") said = m.s;
  } catch { /* the table is not there yet */ }
  const refused = !!actor && (isAgentActor(actor) || actor.kind === "service");
  const wrong_call: NeedAction = {
    id: "wrong_call", label: "Loki read the risk wrong", primary: false, method: "POST", path: "/v1/needs/wrong-call", body: { source_id: source, run_id: run },
    ask: [{ name: "said", label: "Too high or too low", required: true }, { name: "note", label: "Why", required: false }], confirm: null,
    instead: refused ? "A person says whether Loki read this change wrongly." : null,
  };
  const repo = said === "too_low" && look.length ? repoOfRun(db, source, run) : null;
  return {
    tier: r["tier"] as RiskView["tier"], reading: r["reading"] === "routine" ? "routine" : "look", reasons: strs(r["reasons"]).slice(0, 5), look,
    not_checked: [...strs(r["checks_deferred"]), ...reachOpen(db, source, run)], kind, record: recordOf(db, kind, org), mine: said, wrong_call,
    protect: repo ? protectOf(look[0]!.path, repo) : null,
  };
}

export function sayWrong(db: Db, a: { source: string; run: string; said: "too_high" | "too_low"; note: string | null; actor: string; org: string | null }): { ok: true; record: RiskView["record"] } | { status: 404 | 409; error: string } {
  const own = db.$client.query("select org_id o, trace_id t, goal_id g, session s from runs where source_id = ? and run_id = ?").get(a.source, a.run) as { o: string | null; t: string | null; g: string | null; s: string | null } | null | undefined;
  if (!own || (a.org !== null && own.o !== a.org)) return { status: 404, error: "This run is not here." };
  const r = stored(db, a.source, a.run);
  if (!r) return { status: 409, error: "Loki stored no reading for this run, so there is none to call wrong." };
  const kind = kindOf(r), at = new Date().toISOString();
  db.$client.query("insert into risk_calls (org_id, source_id, run_id, kind, tier, said, note, actor, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (source_id, run_id, actor) do update set said = excluded.said, note = excluded.note, kind = excluded.kind, tier = excluded.tier, at = excluded.at")
    .run(own.o, a.source, a.run, kind, String(r["tier"]), a.said, a.note, a.actor, at);
  audit(db, { actor: a.actor, kind: "risk.wrong_call", target: `${a.source}/${a.run}`, result: "ok", detail: JSON.stringify({ trace_id: own.t, source: a.source, run: a.run, goal: own.g, work: null, session: own.s, say: `${a.actor} said the reading was ${a.said === "too_high" ? "too high" : "too low"}.` }) });
  return { ok: true, record: recordOf(db, kind, a.org) };
}
