// What the verify stage stored as its reading of a change (events row type "stage.completed", stage "verify", data.risk), served as one view, and a person's
// say that the reading was wrong. Read only: no tier, label, approval or run is ever written here (the label code is loki-ts util/check_result.ts classifyRisk).
// After "too low" it says how a person protects the folder. Loki does not start that as work: a run never delivers a file under .loki/ (e10ext/commit_filter.ts).
// A run with no stored reading has no view: no reading is never "routine".
import type { Db } from "../db/migrate.ts";
import type { Actor } from "./actor.ts";
import { isAgentActor } from "./agent_actor.ts";
import { audit } from "./audit.ts";
import type { NeedAction } from "./routes/needs.ts";
import { loadEvents } from "./runs.ts";
import { CHECKS_MAX_ITEMS, checkFolder, checksFor } from "./routes/work.ts";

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

/** The checks a run recorded, the newest result of each. Names, commands and reasons are a run's text: shown as text only. */
export function ranOf(db: Db, source: string, run: string, prUrl: string | null, actor: Actor | null): RanView | null {
  if (notTheirs(db, source, run, orgOf(actor))) return null;
  const newest = new Map<string, Rec>();
  for (const e of loadEvents(db, source, run)) if (e.type === "test.result" && typeof e.data?.["name"] === "string") newest.set(e.data["name"] as string, e.data as Rec);
  const all: RanRow[] = [...newest].map(([name, d]) => {
    const cmd = textOf(d["cmd"], 2000);
    return { name, cmd, cwd: textOf(d["cwd"], 400) ?? (cmd ? checkFolder(name, cmd) : null), result: (Object.hasOwn(RESULT, String(d["result"])) ? RESULT[String(d["result"])]! : "not_run"),
      seconds: typeof d["duration_s"] === "number" ? d["duration_s"] : null, why: textOf(d["reason"], 600) };
  }).sort((a, b) => RAN_ORDER.indexOf(a.result) - RAN_ORDER.indexOf(b.result));
  const counts: Record<RanResult, number> = { passed: 0, failed: 0, flaky: 0, not_run: 0 };
  for (const r of all) counts[r.result]++;
  const own = db.$client.query("select org_id o from runs where source_id = ? and run_id = ?").get(source, run) as { o: string | null } | null | undefined;
  const host = own ? checksFor(db, own.o, prUrl) : null;
  return { known: all.length > 0, counts, rows: all.slice(0, CHECKS_MAX_ITEMS), cut: Math.max(0, all.length - CHECKS_MAX_ITEMS), host: host ? { red: host.red, running: host.running } : null };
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
    not_checked: strs(r["checks_deferred"]), kind, record: recordOf(db, kind, org), mine: said, wrong_call,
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
