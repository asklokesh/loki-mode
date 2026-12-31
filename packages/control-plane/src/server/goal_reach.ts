// Two read-only answers about one long goal, before it is launched and before it is stopped: who owns what it touches, and what a stop would leave.
// New file: routes/programs.ts reads a goal, routes/stop.ts stops it, and neither works out its reach. Nothing here changes a goal, a run or a limit.
// What nobody can read is "unknown", never none and never zero. The caller has already passed the goal read's own checks (routes/stop.ts).
import { and, eq, inArray, like } from "drizzle-orm";
import { ownersOf, type Edge } from "../../../../loki-ts/src/knowledge/edges.ts";
import { contractOf } from "../../../../loki-ts/src/knowledge/change_order.ts";
import { judgedCosts } from "../../../../loki-ts/src/plan/ledger.ts";
import { isProgram, programRecordPath, spentFloor, type ProgramPart, type ProgramRecord } from "../../../../loki-ts/src/plan/record.ts";
import { listCaps, teamsOfRepo } from "../db/caps.ts";
import { queueItems, teams } from "../db/schema.ts";
import { tenantOf } from "../db/tenancy.ts";
import { originSlug } from "./routes/workspace.ts";
import type { RouteCtx } from "./routes/index.ts";
import { readerFor } from "./wide_deps.ts";

/** The goal as the goal read found it. */
export interface ReadGoal { dir: string; rec: Record<string, unknown> }

interface PlannedRepo { name: string; repo: string | null; folder: string | null }
type Owners = { state: "known" | "unknown"; teams: { id: string; name: string }[]; declared: { owner: string; source: string }[] };
type Consumer = { repo: string; via: string; possible: boolean; owners: Owners };

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** A part's repository by the name the record uses for it, as owner/name; null when it cannot be read. */
function repoNamed(rec: ProgramRecord, dir: string, name: string | undefined): PlannedRepo {
  const alias = name === undefined ? "." : contractOf(name) ?? name;
  const approved = rec.workspace_approval?.members.find((m) => m.alias === alias);
  if (approved) return { name: alias, repo: approved.repo, folder: null };
  const member = alias === "." ? rec.workspace?.home : rec.workspace?.members[alias];
  const other = rec.repos?.[alias];
  if (other) return { name: alias, repo: originSlug(other.path), folder: other.path };
  if (alias === ".") return { name: alias, repo: member ?? originSlug(dir), folder: dir };
  return { name: alias, repo: member ?? null, folder: null };
}

const partsOf = (rec: ProgramRecord): ProgramPart[] => rec.waves.flatMap((w) => Object.values(w.parts));
/** A part that still belongs to the goal: one a later part re-scoped, or a line change set aside, does not. */
const live = (p: ProgramPart): boolean => !p.superseded_by && !p.withdrawn;

/** The repositories the goal changes. A receiver approved to be read beside the change is a consumer, not one of them. */
function plannedRepos(rec: ProgramRecord, dir: string): { changed: PlannedRepo[]; readOnly: string[] } {
  const paired = !!rec.hub_request?.assignment?.receiver_sha256;
  const readOnly = paired ? (rec.workspace_approval?.members ?? []).filter((m) => m.alias !== ".").map((m) => m.repo) : [];
  const names = [undefined, ...Object.keys(rec.repos ?? {}), ...(rec.workspace_approval?.members ?? []).map((m) => m.alias),
    ...Object.keys(rec.workspace?.members ?? {}), ...partsOf(rec).filter(live).map((p) => p.repo)];
  const seen = new Map<string, PlannedRepo>();
  for (const n of names) {
    const r = repoNamed(rec, dir, n), key = r.repo ? r.repo.toLowerCase() : `name:${r.name}`;
    if (r.repo && readOnly.some((x) => same(x, r.repo!))) continue;
    const held = seen.get(key);
    if (!held) seen.set(key, r);
    else if (!held.folder && r.folder) held.folder = r.folder;
  }
  return { changed: [...seen.values()], readOnly };
}

function ownersFor(ctx: RouteCtx, repo: string | null, folder: string | null): Owners {
  let held: Owners["teams"] = [], declared: Owners["declared"] = [];
  try {
    const org = repo ? tenantOf(ctx.db, repo) : null;
    if (org && repo) {
      const ids = teamsOfRepo(ctx.db, org, repo);
      const names = new Map(ids.length ? ctx.db.select({ id: teams.id, name: teams.name }).from(teams).where(and(eq(teams.orgId, org), inArray(teams.id, ids))).all().map((t) => [t.id, t.name]) : []);
      held = ids.map((id) => ({ id, name: names.get(id) ?? id }));
    }
  } catch { /* unreadable: the state below stays unknown */ }
  try { if (folder) declared = ownersOf(folder).map((o) => ({ owner: o.owner, source: o.source })); } catch { /* as above */ }
  return { state: held.length || declared.length ? "known" : "unknown", teams: held, declared };
}

/** What the connected repositories say calls what, read as the Hub's owner reads it. Null: it could not be read. */
function knownMap(ctx: RouteCtx): { edges: Edge[]; folders: Map<string, string>; read: Set<string> } | null {
  try {
    const rd = readerFor(ctx, { org: null, asker: null, asked_by: { kind: "person", id: "owner" } });
    if ("refused" in rd) return null;
    const map = rd.k.map(rd.who);
    const code = map.sources.filter((s) => s.kind === "code");
    const folders = new Map(code.flatMap((s) => { const at = rd.k.store.source(s.id)?.location; return at ? [[s.name.toLowerCase(), at] as const] : []; }));
    return { edges: [...map.edges, ...(map.unresolved ?? [])], folders, read: new Set(code.filter((s) => !s.behind && !s.note).map((s) => s.name.toLowerCase())) };
  } catch { return null; }
}

function consumersOf(ctx: RouteCtx, rec: ProgramRecord, dir: string, target: PlannedRepo, readOnly: string[], map: ReturnType<typeof knownMap>): { state: "known" | "unknown"; list: Consumer[]; say: string } {
  const found = new Map<string, { repo: string; via: string; possible: boolean }>();
  const add = (repo: string, via: string, possible: boolean): void => {
    if (target.repo && same(repo, target.repo)) return;
    const had = found.get(repo.toLowerCase());
    if (!had || (had.possible && !possible)) found.set(repo.toLowerCase(), { repo, via, possible });
  };
  const via = (e: Edge): string => `${e.name} (${e.path}${e.line ? `:${e.line}` : ""})`;
  for (const e of rec.calls ?? []) {
    const to = repoNamed(rec, dir, e.to), from = repoNamed(rec, dir, e.from);
    if (to.name === target.name || (to.repo && target.repo && same(to.repo, target.repo))) add(from.repo ?? from.name, via(e), e.kind === "unresolved");
  }
  if (target.repo) for (const e of map?.edges ?? []) if (same(e.to, target.repo)) add(e.from, via(e), e.kind === "unresolved");
  if (target.name === ".") for (const repo of readOnly) add(repo, "approved to be read beside this change", false);
  const list = [...found.values()].sort((a, b) => a.repo.localeCompare(b.repo))
    .map((c) => ({ ...c, owners: ownersFor(ctx, c.repo, map?.folders.get(c.repo.toLowerCase()) ?? null) }));
  const connected = !!target.repo && !!map?.read.has(target.repo.toLowerCase());
  const say = !map ? "The connected repositories could not be read, so other consumers are unknown."
    : !connected ? "This repository is not connected, or its last reading is behind, so its other consumers are unknown."
    : list.length ? "Consumers seen among the connected repositories. Consumers outside them are unknown."
    : "No consumer is seen among the connected repositories. Consumers outside them are unknown.";
  return { state: list.length ? "known" : "unknown", list, say };
}

/** Who owns every repository the goal plans to change, and who owns each one known to use them. */
export function goalReach(ctx: RouteCtx, id: string, g: ReadGoal) {
  if (!isProgram(g.rec)) return { program_id: id, complete: false, repositories: null, say: "This goal's record has no plan that can be read, so its repositories, owners and consumers are unknown." };
  const rec = g.rec, { changed, readOnly } = plannedRepos(rec, g.dir), map = knownMap(ctx);
  const repositories = changed.map((r) => ({ repo: r.repo, name: r.name, owners: ownersFor(ctx, r.repo, r.folder ?? (r.repo ? map?.folders.get(r.repo.toLowerCase()) ?? null : null)),
    consumers: consumersOf(ctx, rec, g.dir, r, readOnly, map) }));
  return { program_id: id, complete: false, repositories,
    say: partsOf(rec).length ? "Owners and consumers are those this Hub and the repositories themselves name. There may be others."
      : "This goal has no planned parts yet, so the repositories it will change may not all be listed." };
}

const PART_SAY: Record<string, string> = {
  started: "was started and has not reported a result, so what it changed is unknown",
  held: "stopped short and is held, so what it changed stays where the run left it",
  lost: "was lost, so what it changed is unknown",
  done: "is done on the goal's own branch; the goal has not finished",
};

/** What a stop of this goal would leave behind, from its record and this Hub's rows. */
export function goalStopEffects(ctx: RouteCtx, id: string, g: ReadGoal) {
  if (!isProgram(g.rec)) return { program_id: id, complete: false, effects: null, say: "This goal's record has no plan that can be read, so what a stop would leave is unknown." };
  const rec = g.rec, parts = partsOf(rec).filter(live), done = rec.complete === true, { changed, readOnly } = plannedRepos(rec, g.dir);
  const effects = done ? [] : parts.filter((p) => p.state !== "planned").map((p) => ({
    part: p.id, title: p.title, repo: repoNamed(rec, g.dir, p.repo).repo, state: p.state, run_id: p.run_id, branch: p.branch ?? null,
    say: PART_SAY[p.state] ?? "is in a state this Hub does not know",
  }));
  const open = new Set(parts.filter((p) => p.state !== "done").map((p) => p.id));
  const dependants = done ? [] : parts.filter((p) => p.state === "planned").flatMap((p) => {
    const waits = [...new Set([...p.depends_on, ...(p.inputs ?? []).map((i) => i.from)])].filter((d) => open.has(d));
    return [{ part: p.id, title: p.title, waits_on: waits }];
  });
  const pulls = [{ name: ".", publish: rec.publish }, ...Object.entries(rec.repos ?? {}).map(([name, r]) => ({ name, publish: r.publish }))]
    .flatMap((r) => (r.publish?.url ? [{ repo: repoNamed(rec, g.dir, r.name).repo, url: r.publish.url, draft: r.publish.draft ?? null }] : []));

  const repos = new Set(changed.flatMap((r) => (r.repo ? [r.repo.toLowerCase()] : [])));
  const named = new Set(parts.flatMap((p) => (p.remote?.item ? [p.remote.item] : [])));
  let queued: { item: string; repo: string | null; state: string }[] | null = null;
  try {
    // two organisations may hold a goal of one id: only an item this record names, or one for a repository of this goal, counts
    queued = ctx.db.select({ item: queueItems.id, repo: queueItems.repo, state: queueItems.state }).from(queueItems)
      .where(and(like(queueItems.ref, `part:${id}:%`), inArray(queueItems.state, ["queued", "leased"]))).all()
      .filter((q) => named.has(q.item) || (!!q.repo && repos.has(q.repo.toLowerCase())));
  } catch { /* stays unknown */ }

  const map = knownMap(ctx), touched = new Set(effects.flatMap((e) => (e.repo ? [e.repo.toLowerCase()] : [])));
  const users = changed.filter((r) => r.repo && touched.has(r.repo.toLowerCase()))
    .map((r) => ({ of: r.repo!, ...consumersOf(ctx, rec, g.dir, r, readOnly, map) }));

  // money: a figure is given only when every charge behind it was measured
  const cap = typeof rec.constraints?.cap_usd === "number" && rec.constraints.cap_usd > 0 ? rec.constraints.cap_usd : null;
  const unmeasured = partsOf(rec).some((p) => p.state === "started" || (p.state !== "planned" && !p.spent?.length)) || (rec.waves.length > 0 && !rec.plan_usd?.length);
  // reading the goal and judging the plan are charged outside the parts (plan/ledger.ts judgedCosts)
  let judged: (number | null)[] = [null];
  try { judged = judgedCosts(programRecordPath(g.dir, rec.goal)); } catch { /* stays unknown */ }
  const floor = spentFloor(rec) + judged.reduce<number>((n, u) => n + (u ?? 0), 0), spent = !unmeasured && !judged.includes(null) && Number.isFinite(floor) ? floor : null;
  let held: number | null = null;
  try {
    const runIds = new Set(partsOf(rec).flatMap((p) => (p.run_id ? [p.run_id] : [])));
    const orgs = new Set([originSlug(g.dir), ...changed.map((r) => r.repo)].flatMap((r) => (r ? [tenantOf(ctx.db, r)] : [])).filter((o): o is string => !!o));
    const rows = [...orgs].flatMap((org) => listCaps(ctx.db, org).reserved).filter((h) => runIds.has(h.run_id) || h.run_id.startsWith(`plan-${id}-`));
    if (rows.length) held = rows.reduce((n, h) => n + Math.round((h.usd ?? 0) * 100), 0) / 100;
  } catch { /* stays unknown */ }

  return {
    program_id: id, complete: false, finished: done, stopped: rec.wanted === "stopped",
    say: done ? "This goal is finished, so a stop changes nothing. Its pull requests and releases stay as they are."
      : "What this goal's record and this Hub show. Effects outside them are unknown.",
    what_stop_does: [
      "Stop on the goal marks its record stopped. No process is signalled, so a part that is running goes on to its end; no later part starts.",
      "Stop for the whole goal from the Hub also cancels its queued and leased work and asks its boxes to stop. A token already handed out can live up to its own end.",
      "Neither one undoes a change, closes a pull request or reverses a release.",
    ],
    effects,
    effects_outside: { state: "unknown" as const, say: "Releases, deploys, data changes and messages to outside systems are not read here." },
    pull_requests: pulls,
    queued,
    dependants: {
      parts: dependants,
      lines_open: done ? [] : rec.acceptance.filter((l) => l.state === "open").map((l) => ({ id: l.id, text: l.text })),
      repositories: users,
      other_goals: { state: "unknown" as const, say: "Whether another goal waits for this one is not recorded." },
    },
    money: {
      cap_usd: cap,
      spent_usd: spent,
      not_spent_usd: cap !== null && spent !== null ? Math.max(0, Math.round((cap - spent) * 100) / 100) : null,
      held_on_hub_usd: held,
      released_by_stop_usd: null,
      say: "A stop releases no money by itself: what is held for a run is let go when the run reports its whole cost, when the month ends, or when an administrator releases it. What a stop saves is unknown.",
    },
    reversal: rec.agreement?.reversal ?? "not given",
    owner: rec.agreement?.owner ?? rec.agreement?.requester ?? "not given",
  };
}
