// The Hub's one answer for every number (GET /v1/montrics and what hangs off it). Nothing here counts: the facts are read once (montrics_facts.ts) and every figure, row, list,
// split and CSV below is the measures module's (loki-ts/src/measures), so the number on the page, the rows behind it, the CSV and the command line cannot disagree.
// A figure's n and the total of its rows both come from one rowsOf call. Every query is held to the caller's view: their organisation, or the organisations of their company.
import { journeyFacts } from "../journey_links.ts";
import { and, eq, gte, inArray, lt, ne, sql } from "drizzle-orm";
import type { Context } from "hono";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { costPerKeptText, csvOf, figure, kindName, levelsAnswer, rowsOf, scoped, sentence, split, splitNote, usdText, weeks } from "../../../../../loki-ts/src/measures/compute.ts";
import { checkerModels } from "../../../../../loki-ts/src/runner/router/policy.ts";
import { approved, MEASURES, OUTSIDE_DEFINITIONS, outsideOf, SIX, STANDS } from "../../../../../loki-ts/src/measures/defs.ts";
import { contradictedHolds, wrongHolds } from "../../../../../loki-ts/src/metrics/improve_causes.ts";
import { endSealSeq, SEAL_TYPES } from "../integrity.ts";
import { readerReads, stageRows, type Looks, type PieceTimes, type RunStep, type RunTime, type StageCost, type StageSpan, type TokenSplit } from "../../../../../loki-ts/src/measures/stages.ts";
import { receiptSplit, runSpans, trySeconds } from "../../../../../loki-ts/src/measures/local.ts";
import { effectBytes, paymentIncidentScope, readShipJournal, type PaymentIncidentScope } from "../../../../../loki-ts/src/ship/ledger.ts";
import { parseOnce, signedRecordProblem } from "../../../../../loki-ts/src/util/receipt_signer.ts";
import { lastDays, type Figure, type MeasureId, type Period, type Row, type Scope, type Whose } from "../../../../../loki-ts/src/measures/types.ts";
import { within, type View } from "../../db/company.ts";
import type { Db } from "../../db/migrate.ts";
import { actions, events, looks, montricsSettings, orgs, runs, scorecards, teamRepos } from "../../db/schema.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { actorLabel } from "../actor.ts";
import { audit, recordAction } from "../audit.ts";
import { askedView, currentActor, viewOf } from "../auth.ts";
import { ACCEPTED_COST, acceptedCost } from "./cost_ledger.ts";
import { address, checkSetsOf, deliveryBaseline, factsOf, ruleFor, removedRuns, type MontricsFacts } from "../montrics_facts.ts";
import { lastCheck } from "./drift.ts";
import { runFileOf } from "../repos.ts";
import { byLokiVersion } from "./stats.ts";
import { enterpriseIncidentName, shipRecords, withEnterpriseIncidentJournal } from "./ship.ts";
import type { RouteCtx } from "./index.ts";
import { deliveryNeeds, deliveryRepos, heldDeployNeeds, jobRepos, wideRepos } from "./needs.ts";
import { wideNeeds } from "./wide.ts";
import { goalsSeenBy, ownerHere } from "./work.ts";

const VERSION_KEYS = ["sourceId", "runId", "lokiVersion", "endedAt", "wallS", "labelVersion", "verdict", "tampered", "attested", "sigChecked", "reread"] as const;
type VersionRow = Pick<typeof runs.$inferSelect, (typeof VERSION_KEYS)[number]>;
const VERSION_COLUMNS = sql.join(VERSION_KEYS.map((k) => sql`${runs[k]} as ${sql.identifier(k)}`), sql`, `);
const DAY_MS = 86_400_000, HOUR_MS = 3_600_000, ROWS_PAGE = 200;
const BY = ["repo", "team", "model", "org", "person"] as const;
type By = (typeof BY)[number];
const err = (c: Context, status: 400 | 403 | 404, error: string, code: string): Response => c.json({ error, code }, status);

/** What the caller may read: the owner everything; a person held to repositories their own organisation's; a company reader every organisation of the company. */
function viewFor(): View | undefined {
  const a = currentActor();
  if (!a || a.kind === "owner") return undefined;
  if (a.repos === null && a.company) return { orgs: a.company.orgs, repos: null };
  return viewOf(a) ?? { orgs: [], repos: null };
}

/** The period asked for: from inclusive, to exclusive, UTC. Neither given: the last 30 days, as the page has them. */
function periodOf(c: Context): Period | Response {
  const f = c.req.query("from"), t = c.req.query("to");
  for (const [k, v] of [["from", f], ["to", t]] as const) if (v !== undefined && Number.isNaN(Date.parse(v))) return err(c, 400, `${k} must be a date or a time, in UTC`, "bad_period");
  if (f === undefined && t === undefined) return lastDays(30, Date.now());
  const to = t !== undefined ? Date.parse(t) : Date.now(), from = f !== undefined ? Date.parse(f) : to - 30 * DAY_MS;
  if (from >= to) return err(c, 400, "from must be before to", "bad_period");
  if (to - from > 3660 * DAY_MS) return err(c, 400, "a period is at most ten years", "bad_period");
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

/** Count signed acceptances only. Rollbacks, unsigned history and legacy
 * change-only sightings have no immutable installation scope here. */
function installationDeployments(root: string, scope: PaymentIncidentScope, period: Period) {
  const journal = readShipJournal(root), counts = { preview: 0, staging: 0, production: 0 };
  if (!journal.complete) throw new Error("Unconfirmed installation history");
  const accepted = journal.lines.filter(l => l.kind === "deploy" && l.data.end === "accepted");
  const selected = accepted.filter(l => isDeepStrictEqual(paymentIncidentScope(l.data.incident_scope), scope));
  const seen = new Map<string, number>();
  for (const line of accepted) seen.set(line.id, (seen.get(line.id) ?? 0) + 1);
  let withheld = false, anchored = false;
  for (const l of selected) {
    const when = Date.parse(l.at);
    const validTime = Number.isFinite(when) && new Date(when).toISOString() === l.at && when <= Date.now();
    const inPeriod = validTime && l.at >= period.from && l.at < period.to;
    if (validTime && !inPeriod && anchored) continue;
    try {
      if (!validTime || seen.get(l.id) !== 1 || !/^ship-\d{8}T\d{6}Z-[0-9a-f]{6}$/.test(l.id) ||
          !l.environment || !Object.hasOwn(counts, l.environment) || !l.target ||
          !l.commit || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(l.commit) ||
          l.data.rehearsal !== false || l.data.scope === "rehearsal" || l.data.scope === "offline_simulation" ||
          typeof l.data.provider !== "string" || !l.data.provider || l.data.provider === "rehearsal" ||
          l.data.statement !== `deploys/${l.id}.json`) throw new Error("Unconfirmed deployment");
      const raw = effectBytes(root, `deploys/${l.id}.json`, 256 * 1024).toString("utf8");
      const statement = parseOnce(raw, "installation deployment") as Record<string, unknown>;
      if (signedRecordProblem(statement, "installation deployment") || statement.schema !== "loki.deploy/1" ||
          statement.kind !== "deploy" || statement.id !== l.id || statement.end !== "accepted" ||
          statement.target !== l.target || statement.destination !== l.environment || statement.head_sha !== l.commit ||
          statement.provider !== l.data.provider || statement.rehearsal !== false || statement.finished_at !== l.at ||
          statement.recorded_at !== l.at || !isDeepStrictEqual(paymentIncidentScope(statement.incident_scope), scope))
        throw new Error("Unconfirmed deployment statement");
      anchored = true;
      if (inPeriod) counts[l.environment]++;
    } catch {
      if (!validTime || inPeriod) withheld = true;
    }
  }
  if (!isDeepStrictEqual(journal, readShipJournal(root))) throw new Error("Installation history changed");
  const total = counts.preview + counts.staging + counts.production;
  return { state: !anchored || (!total && withheld) ? "unavailable" : withheld ? "partial" : "recorded",
    counts: !anchored || (!total && withheld) ? null : { ...counts, total } };
}

const namesOn = (db: Db, orgIds: readonly string[]): boolean => {
  if (orgIds.length === 0) return false;
  const on = new Set(db.select().from(montricsSettings).all().filter((s) => s.peopleNames === 1).map((s) => s.orgId));
  return orgIds.every((o) => on.has(o));
};

interface Asked { view: View | undefined; scope: Scope; p: Period; f: MontricsFacts; names: boolean; /** the deploys held on this machine that Needs you counts and Waiting on people does not */ heldDeploys: number; /** the long goals the caller sees */ goals: ReturnType<typeof goalsSeenBy>; /** the same for its cards about recurring jobs */ jobCards: number; /** and for its cards about one change in every repository */ wideCards: number; /** and for its delivery and service review cards */ deliveryCards: number }
/** The view, filters, period and facts of one request, or the answer that refuses it. */
function ask(ctx: RouteCtx, c: Context): Asked | Response {
  const { db } = ctx;
  const p = periodOf(c);
  if (p instanceof Response) return p;
  const view = viewFor(), org = c.req.query("org") || undefined;
  if (org !== undefined && view !== undefined && !view.orgs.includes(org)) return err(c, 404, "no such organisation in your company", "org_not_found");
  const goals = goalsSeenBy(ctx, c);
  const f = { ...factsOf(db, view, c.req.query("team") ? Date.now() : undefined, goals, shipRecords), ...journeyFacts(ctx) };
  const inScope = org ? [org] : view ? [...view.orgs] : [...new Set(f.pieces.map((x) => x.org).filter((o): o is string => !!o))];
  const names = namesOn(db, inScope);
  const scope: Scope = {};
  for (const k of ["org", "team", "repo", "model", "person", "goal", "cause", "wait", "stand"] as const) {
    const v = c.req.query(k);
    if (v === undefined || v === "") continue;
    if (v.length > 300) return err(c, 400, `${k} is at most 300 characters`, "bad_filter");
    if (k === "stand" && !(STANDS as readonly string[]).includes(v)) return err(c, 400, `stand must be one of ${STANDS.join("; ")}`, "bad_filter");
    scope[k] = k === "repo" ? v.toLowerCase() : v;
  }
  if (scope.person !== undefined && !names) return err(c, 403, "People's names are off for this organisation. An admin turns them on in the Montrics settings.", "names_off");
  // a deploy has a repository and nothing else the filters name; only the owner on this machine has them in Needs you (routes/work.ts GET /v1/work)
  const only = scope.repo, heldDeploys = !ownerHere(ctx, c) || scope.org || scope.team || scope.model || scope.person || scope.goal ? 0 : heldDeployNeeds(ctx).filter((n) => !only || n.repo?.toLowerCase() === only || n.repo?.toLowerCase().endsWith(`/${only}`)).length;
  const jobCards = scope.org || scope.team || scope.model || scope.person || scope.goal ? 0 : jobRepos(ctx.jobs?.needs(c) ?? []).filter((rs) => !only || rs.some((r) => r === only || r.endsWith(`/${only}`))).length;
  const cardsIn = (all: string[][]): number => (scope.org || scope.team || scope.model || scope.person || scope.goal ? 0 : all.filter((rs) => !only || rs.some((r) => r === only || r.endsWith(`/${only}`))).length);
  const wideCards = cardsIn(wideRepos(wideNeeds(ctx, currentActor()))), deliveryCards = cardsIn(deliveryRepos(deliveryNeeds(ctx)));
  return { view, scope, p, f, names, goals, heldDeploys, jobCards, wideCards, deliveryCards };
}

const piecesOf = (a: Asked, ids: readonly string[]): Map<string, Asked["f"]["pieces"][number]> => { const want = new Set(ids); return new Map(a.f.pieces.filter((x) => want.has(x.id)).map((x) => [x.id, x])); };

const BUCKETS: readonly [string, number, number][] = [["Under 4 hours", 0, 4 * HOUR_MS], ["4 to 24 hours", 4 * HOUR_MS, DAY_MS], ["1 to 3 days", DAY_MS, 3 * DAY_MS], ["Over 3 days", 3 * DAY_MS, Infinity]];

type RunRef = { source: string; run: string; title: string };
type Piece = Asked["f"]["pieces"][number];
/** What the last seal of each run says held it, read over the signed lines only: a line added after the seal of the end names nothing, and neither does a log with no such seal. */
function heldByOf(db: Db, keys: readonly { source: string; run: string }[]): Map<string, { kind: string; cause: string | null }[]> {
  const want = new Set(keys.map((k) => `${k.source}/${k.run}`)), lines = new Map<string, { seq: number; type: string; data: Record<string, unknown> }[]>(), ids = [...new Set(keys.map((k) => k.run))];
  for (let i = 0; i < ids.length; i += 500) {
    for (const e of db.select({ s: events.sourceId, r: events.runId, seq: events.seq, type: events.type, data: events.data }).from(events).where(and(inArray(events.runId, ids.slice(i, i + 500)), inArray(events.type, SEAL_TYPES))).orderBy(events.seq).all()) {
      const k = `${e.s}/${e.r}`;
      if (want.has(k)) (lines.get(k) ?? lines.set(k, []).get(k)!).push({ seq: e.seq, type: e.type, data: e.data as Record<string, unknown> });
    }
  }
  return new Map([...lines].map(([k, evs]) => {
    const upTo = endSealSeq(evs.map((e) => ({ v: 1 as const, ts: "", run: "", stage: null, ...e })) as Parameters<typeof endSealSeq>[0]);
    const held = evs.findLast((e) => e.type === "receipt.sealed" && upTo !== null && e.seq <= upTo)?.data["held_by"];
    return [k, (Array.isArray(held) ? held : []).flatMap((h) => { const x = h as { kind?: unknown; cause?: unknown } | null; return typeof x?.kind === "string" ? [{ kind: x.kind, cause: typeof x.cause === "string" ? x.cause : null }] : []; })];
  }));
}

/** One-sided 95% Wilson upper bound for a binomial proportion, the bound commands/verify_pr_history.ts puts on its calibration figures. No sample: no bound. */
function upper95(count: number, of: number): number | null {
  if (of === 0) return null;
  const p = count / of, z = 1.6448536269514722, z2 = z * z;
  return Math.min(1, (p + z2 / (2 * of) + z * Math.sqrt((p * (1 - p) + z2 / (4 * of)) / of)) / (1 + z2 / of));
}
const bounded = (n: number, of: number) => ({ n, of, upper_95: upper95(n, of) });

/** Exactly what the decision figures were counted over: the period, the filters that apply to them, the organisations and repositories the caller is held to
 *  (null: every one on this Hub), and the filters asked for that do not narrow them. */
function decisionScope({ scope: s, p, view }: Asked) {
  return {
    from: p.from, to: p.to, tz: "UTC" as const,
    org: s.org ?? null, team: s.team ?? null, repo: s.repo ?? null, goal: s.goal ?? null, model: s.model ?? null, person: s.person ?? null,
    organisations: view ? [...view.orgs] : null, repositories: view?.repos ? [...view.repos] : null,
    not_applied: (["cause", "wait", "stand"] as const).filter((k) => s[k] !== undefined),
    sample: "changes merged in the period with a known outcome", undecided: "pieces of work with a try that ended in the period and no known outcome",
  };
}

/** The changes merged in the period with a known outcome (defs.ts outsideOf), judged by Loki version and hold kind: the run is the one the piece is shown by. */
function judged(db: Db, a: Asked, versionOf: (keys: readonly { source: string; run: string }[]) => Map<string, string | null>) {
  const { scope: s, p } = a;
  // a check that failed after the merge is wrong too (metrics/scorecard.ts outsideOf); the facts keep none, so it is read from the cards
  const failed = new Set(db.select({ body: scorecards.body }).from(scorecards).where(a.view ? inArray(scorecards.orgId, [...a.view.orgs]) : undefined).all().flatMap((c) => {
    try { return (JSON.parse(c.body) as { rows?: { pr_url?: string; outcome?: { merge_checks?: { failed?: number } | null } }[] }).rows?.flatMap((r) => (r?.outcome?.merge_checks?.failed && r.pr_url ? [r.pr_url] : [])) ?? []; } catch { return []; }
  }));
  const known = a.f.pieces.flatMap((x) => {
    const outside = x.pr?.state === "merged" && failed.has(x.pr.url) ? "wrong" as const : outsideOf(x.pr), t = (x.shown && x.tries.find((y) => y.source_id === x.shown!.source_id && y.run_id === x.shown!.run_id)) ?? x.tries[x.tries.length - 1];
    if (!outside || !t || !x.pr!.merged_at || x.pr!.merged_at < p.from || x.pr!.merged_at >= p.to) return [];
    if ((s.org && x.org !== s.org) || (s.repo && x.repo !== s.repo) || (s.team && !x.teams.includes(s.team)) || (s.goal && x.goal_id !== s.goal) || (s.model && t.model !== s.model) || (s.person && t.person !== s.person)) return [];
    return /^TAMPERED/i.test(t.label) ? [] : [{ source: t.source_id, run: t.run_id, title: x.title, label: t.label, outside }];
  });
  const versions = versionOf(known), held = heldByOf(db, known), refs = new Map<string, RunRef>();
  const rows = known.map((k) => {
    const id = `${k.source}/${k.run}`;
    refs.set(id, { source: k.source, run: k.run, title: k.title });
    return { run: id, version: versions.get(id) ?? null, label: k.label, held_by: held.get(id) ?? [], outside: k.outside };
  });
  const listed = (ids: readonly string[]): RunRef[] => ids.flatMap((id) => refs.get(id) ?? []);
  const holds = new Map<string, { version: string | null; kind: string; against: number; agreed: number; judged: number; against_runs: RunRef[]; agreed_runs: RunRef[] }>();
  const at = (version: string | null, kind: string, of: number) => {
    const key = `${version ?? ""}\0${kind}`;
    return holds.get(key) ?? holds.set(key, { version, kind, against: 0, agreed: 0, judged: of, against_runs: [], agreed_runs: [] }).get(key)!;
  };
  const named = (v: string): string | null => (v === "unknown" ? null : v); // the report's word for a run that recorded no version
  for (const h of contradictedHolds(rows)) Object.assign(at(named(h.version), h.kind, h.judged), { against: h.contradicted, against_runs: listed(h.runs) });
  for (const h of wrongHolds(rows)) Object.assign(at(named(h.version), h.kind, h.judged), { agreed: h.contradicted, agreed_runs: listed(h.runs) });
  const back = new Map<string | null, { version: string | null; n: number; of: number; runs: RunRef[] }>();
  for (const r of rows) {
    if (!/^VERIFIED/i.test(r.label)) continue;
    const have = back.get(r.version) ?? back.set(r.version, { version: r.version, n: 0, of: 0, runs: [] }).get(r.version)!;
    have.of++;
    if (r.outside === "wrong") { have.n++; have.runs.push(refs.get(r.run)!); }
  }
  const newest = (x: { version: string | null }, y: { version: string | null }): number => (y.version ?? "").localeCompare(x.version ?? "", "en", { numeric: true });
  // Each error over its own decided set. Work the outside record says nothing about is counted, never dropped.
  const wrong = rows.filter((r) => r.outside === "wrong"), right = rows.filter((r) => r.outside === "right");
  const decided = new Set(rows.map((r) => r.run));
  const undecided = a.f.pieces.filter((x) => (!s.org || x.org === s.org) && (!s.repo || x.repo === s.repo) && (!s.team || x.teams.includes(s.team)) && (!s.goal || x.goal_id === s.goal) &&
    x.tries.some((t) => t.ended_at !== null && t.ended_at >= p.from && t.ended_at < p.to && (!s.model || t.model === s.model) && (!s.person || t.person === s.person)) &&
    !x.tries.some((t) => decided.has(`${t.source_id}/${t.run_id}`))).length;
  const decisions = {
    wrong_approvals: bounded(wrong.filter((r) => approved(r.label)).length, wrong.length),
    wrong_holds: bounded(right.filter((r) => !approved(r.label)).length, right.length),
    undecided,
    scope: decisionScope(a),
  };
  return { holds: [...holds.values()].sort((x, y) => newest(x, y) || y.against - x.against || x.kind.localeCompare(y.kind)), verified_taken_back: [...back.values()].sort(newest), decisions, definitions: OUTSIDE_DEFINITIONS };
}

const IMPROVED_RULE = "Said only of the later version (b) over the same work: every piece either version tried was finished by both, no run of b executed fewer checks than the run of a, both check lists are recorded, no piece lost an approval and at least one gained one. It does not say the new approvals were right.";

/** Two Loki versions over the same work: the pieces both finished, of those the ones whose label differs, the pieces one version tried and the other has no finished run of,
 *  and the runs of b that executed fewer checks than a's. Asked for by name, else the two newest here. */
function compared(db: Db, pieces: readonly Piece[], tried: ReadonlySet<string>, versions: ReadonlyMap<string, string | null>, want: { a?: string; b?: string }) {
  const names = [...new Set([...versions.values()].filter((v): v is string => !!v))].sort((x, y) => y.localeCompare(x, "en", { numeric: true }));
  const b = want.b && names.includes(want.b) ? want.b : names.find((v) => v !== want.a) ?? null;
  const a = want.a && names.includes(want.a) ? want.a : names.find((v) => v !== b && (b === null || v.localeCompare(b, "en", { numeric: true }) < 0)) ?? names.find((v) => v !== b) ?? null;
  type Side = RunRef & { label: string };
  const flipped: { title: string; a: Side; b: Side }[] = [], pairs: { title: string; a: Side; b: Side }[] = [];
  const missing: { title: string; lacks: "a" | "b"; run: Side }[] = [];
  if (a !== null && b !== null && a !== b) {
    for (const x of pieces) {
      const of = (version: string) => x.tries.filter((t) => tried.has(`${t.source_id}/${t.run_id}`) && versions.get(`${t.source_id}/${t.run_id}`) === version);
      const last = (ts: Piece["tries"]) => ts.filter((t) => t.ended_at !== null).sort((m, n) => n.ended_at!.localeCompare(m.ended_at!))[0];
      const triedA = of(a), triedB = of(b), one = last(triedA), two = last(triedB);
      const ref = (t: Piece["tries"][number]): Side => ({ source: t.source_id, run: t.run_id, title: x.title, label: t.label });
      if (one && two) {
        const pair = { title: x.title, a: ref(one), b: ref(two) };
        pairs.push(pair);
        if (one.label !== two.label) flipped.push(pair);
      } else if (triedA.length || triedB.length) {
        // the side that lacks a finished run; neither finished: b is the one the claim is about
        const lacks = one ? "b" : two ? "a" : triedB.length ? (triedA.length ? "b" : "a") : "b";
        const shown = one ?? two ?? (lacks === "b" ? triedA : triedB).at(-1) ?? triedB.at(-1)!;
        missing.push({ title: x.title, lacks, run: ref(shown) });
      }
    }
  }
  const sets = checkSetsOf(db, pairs.flatMap((x) => [x.a, x.b]));
  const shrunk: { title: string; a: Side; b: Side; lost: string[] }[] = [], unknown: { title: string; a: Side; b: Side }[] = [];
  for (const pair of pairs) {
    const [one, two] = [pair.a, pair.b].map((r) => (/^TAMPERED/i.test(r.label) ? undefined : sets.get(`${r.source}/${r.run}`)));
    if (!one || !two) { unknown.push(pair); continue; }
    const lost = [...one].filter(([name, folders]) => (two.get(name)?.size ?? 0) < folders.size).map(([name]) => name).sort();
    if (lost.length) shrunk.push({ ...pair, lost });
  }
  const gained = flipped.filter((x) => !approved(x.a.label) && approved(x.b.label)).length;
  const dropped = flipped.filter((x) => approved(x.a.label) && !approved(x.b.label)).length;
  const refused = [
    ...(pairs.length === 0 ? ["no piece of work was finished by both versions"] : []),
    ...(missing.length ? [`${missing.length} ${missing.length === 1 ? "piece" : "pieces"} of work tried by one version has no finished run of the other`] : []),
    ...(shrunk.length ? [`${shrunk.length} ${shrunk.length === 1 ? "run" : "runs"} executed fewer checks`] : []),
    ...(unknown.length ? [`${unknown.length} ${unknown.length === 1 ? "pair has" : "pairs have"} no check list to compare`] : []),
    ...(dropped ? [`${dropped} ${dropped === 1 ? "piece" : "pieces"} of work lost an approval`] : []),
    ...(pairs.length && !gained ? ["no piece of work gained an approval"] : []),
  ];
  return { versions: names, a, b, both: pairs.length, flipped, missing, shrunk, checks_unknown: unknown, improved: refused.length === 0, refused, rule: IMPROVED_RULE };
}

/** The labels that let a change through. */
const unclassifiedReason = "Legacy Change reports lack independently confirmed deployment scope or identity.";
function deploymentCoverage(db: Db, { f, scope: s, p }: Asked) {
  const teamScope = s.team ? db.select().from(teamRepos).where(eq(teamRepos.teamId, s.team)).all() : null;
  const holds = f.ship_holds.filter(h => (!s.org || h.org === s.org) && (!s.repo || h.repo === s.repo) &&
    (!teamScope || teamScope.some(t => t.orgId === h.org && t.repo.toLowerCase() === h.repo)) &&
    (!h.at || (Date.parse(h.at) >= Date.parse(p.from) && Date.parse(h.at) < Date.parse(p.to))));
  const reasons = [...new Set(holds.map(h => h.reason))].sort();
  if (!reasons.length) return;
  const signed = rowsOf("deploys", f, s, p).length;
  const dates = s.person || s.model || s.goal || s.cause || s.wait || s.stand ? [] : holds.flatMap(h =>
    h.reason === "change_unconfirmed" && h.at ? [new Date(h.at).toISOString()] : []).sort();
  return { state: signed ? "partial" as const : "unavailable" as const, reasons, signed, attributed_legacy: 0,
    ...(dates.length ? { unclassified: { count: dates.length, first_at: dates[0]!, last_at: dates.at(-1)!,
      reason: "change_unconfirmed" as const } } : {}) };
}

function deploymentFigure(value: Figure, coverage: ReturnType<typeof deploymentCoverage>): Figure {
  if (!coverage) return value;
  const counted = value.n > 0 && value.value !== null;
  const count = value.id === "deploys" || value.id === "rollbacks" || value.id === "deploys_held";
  return { ...value, value: counted ? value.value : null, text: counted ? (count ? `${value.n} recorded` : value.text) : "Not measured", change: null,
    unmeasured: "Some deployment records lack a confirmed repository, deployment identity or change." };
}

function page(db: Db, a: Asked, pick: { a?: string; b?: string } = {}) {
  const { f, scope: s, p } = a, addr = address(s, p);
  const days = Math.max(1, Math.round((Date.parse(p.to) - Date.parse(p.from)) / DAY_MS));
  const before: Period = { from: new Date(Date.parse(p.from) - (Date.parse(p.to) - Date.parse(p.from))).toISOString(), to: p.from };
  const fig = (id: MeasureId): Figure => figure(id, f, s, p, addr);
  const coverage = deploymentCoverage(db, a);
  const shipFigure = (id: MeasureId): Figure => {
    return deploymentFigure(fig(id), coverage);
  };
  const beside = [...(a.heldDeploys ? [`${a.heldDeploys} held ${a.heldDeploys === 1 ? "deploy" : "deploys"}`] : []), ...(a.jobCards ? [`${a.jobCards} ${a.jobCards === 1 ? "card" : "cards"} about recurring jobs`] : []), ...(a.wideCards ? [`${a.wideCards} ${a.wideCards === 1 ? "card" : "cards"} about a change in every repository`] : []), ...(a.deliveryCards ? [`${a.deliveryCards} ${a.deliveryCards === 1 ? "card" : "cards"} about delivery or a service review`] : [])];
  const gone = removedRuns(db, a.view, p);
  const held = beside.length ? `${beside.join(" and ")} ${a.heldDeploys + a.jobCards + a.wideCards + a.deliveryCards === 1 ? "is" : "are"} counted in Needs you, not here` : "";
  // Compose the sentence from the same six figures, before the page adds separate notices to the waiting note.
  const figures = SIX.map(fig);
  const six = figures.map((x) => (x.id === "waiting" && held ? { ...x, note: x.n ? `${x.note}; ${held}` : held } : x));
  const delivered = six[0]!, spent = six[5]!;
  const per = delivered.n === 0 ? "Nothing delivered" : spent.n === 0 || spent.value === null || spent.unmeasured
    ? "Not measured in full" : usdText(spent.value / delivered.n);

  const started = f.pieces.filter((x) => (!s.org || x.org === s.org) && (!s.repo || x.repo === s.repo) && (!s.team || x.teams.includes(s.team)) && (!s.goal || x.goal_id === s.goal) && x.tries.some((t) => t.started_at !== null && t.started_at >= p.from && t.started_at < p.to && (!s.model || t.model === s.model) && (!s.person || t.person === s.person)));
  const tryPeople = new Set<string>(), tried = new Set<string>();
  for (const x of started) for (const t of x.tries) {
    if (t.started_at === null || t.started_at < p.from || t.started_at >= p.to) continue;
    if (t.person) tryPeople.add(t.person);
    if ((!s.model || t.model === s.model) && (!s.person || t.person === s.person)) tried.add(`${t.source_id}/${t.run_id}`);
  }
  // a range on the runs_started index; the caller's view and filters are the tries above
  // named by the store itself, as montrics_facts.ts runRows does: every run of the period is read
  const mine = db.all<VersionRow>(sql`select ${VERSION_COLUMNS} from ${runs} where ${and(gte(runs.startedAt, p.from), lt(runs.startedAt, p.to))}`).filter((r) => tried.has(`${r.sourceId}/${r.runId}`));
  const versions = byLokiVersion(mine);
  // a change merged in the period may have been built before it, so its version is read by the run
  const versionOf = (keys: readonly { source: string; run: string }[]): Map<string, string | null> => {
    const ids = [...new Set(keys.map((k) => k.run))], out = new Map<string, string | null>();
    for (let i = 0; i < ids.length; i += 500) for (const r of db.select({ s: runs.sourceId, r: runs.runId, v: runs.lokiVersion }).from(runs).where(inArray(runs.runId, ids.slice(i, i + 500))).all()) out.set(`${r.s}/${r.r}`, r.v);
    return out;
  };
  const outside = judged(db, a, versionOf), compare = compared(db, started, tried, new Map(mine.map((r) => [`${r.sourceId}/${r.runId}`, r.lokiVersion])), pick);

  const byId = piecesOf(a, rowsOf("not_delivered", f, s, p).map((r) => r.piece_id ?? ""));
  const causes = new Map<string, { cause: string; whose: Whose; n: number; rows: string }>();
  for (const [, piece] of byId) {
    const t = piece.tries[piece.tries.length - 1]!, name = t.cause ?? "Not known", whose = t.whose ?? "not known", k = `${name}|${whose}`;
    const have = causes.get(k);
    if (have) have.n++; else causes.set(k, { cause: name, whose, n: 1, rows: addr("not_delivered", { cause: name }) });
  }
  const waits = new Map<string, { on: string; n: number; oldest: string | null; rows: string }>();
  const waitingPieces = piecesOf(a, rowsOf("waiting", f, s, p).map((r) => r.piece_id ?? ""));
  for (const [, piece] of waitingPieces) {
    const w = piece.waiting;
    if (!w) continue;
    const have = waits.get(w.on);
    if (have) { have.n++; if (w.since && (have.oldest === null || w.since < have.oldest)) have.oldest = w.since; } else waits.set(w.on, { on: w.on, n: 1, oldest: w.since, rows: addr("waiting", { wait: w.on }) });
  }
  const stood = new Map<string, number>();
  for (const r of rowsOf("asked", f, s, p)) stood.set(r.result, (stood.get(r.result) ?? 0) + 1);
  const account = { asked: fig("asked"), stands: STANDS.flatMap((stand) => { const n = stood.get(stand); return n ? [{ stand, n, rows: addr("asked", { stand }) }] : []; }), came_back: fig("came_back") };
  const times = rowsOf("time_to_delivered", f, s, p).map((r) => r.ms).filter((m): m is number => m !== null);
  const uniq = (xs: (string | null | undefined)[]): string[] => [...new Set(xs.filter((x): x is string => !!x))].sort();
  return {
    scorecard: [fig("first_useful"), fig("approved_waiting"), shipFigure("unattended"), shipFigure("recovery_in_policy")],
    versions, outside, compare, period: p, before, days, scope: s, tz: "UTC" as const, read_at: f.read_at, late: f.late, say: sentence(f, s, p, figures), six, cost_per_delivered: per, cost_per_kept: costPerKeptText(f, s, p),
    activity: { sessions: fig("sessions"), pieces: started.length, running: fig("running"), lost: fig("lost"), not_now: fig("not_now"), repositories: new Set(started.map((x) => x.repo).filter(Boolean)).size, people: tryPeople.size },
    weeks: weeks(f, s, 13),
    account,
    causes: [...causes.values()].sort((x, y) => y.n - x.n || x.cause.localeCompare(y.cause)),
    waits: [...waits.values()].sort((x, y) => y.n - x.n || x.on.localeCompare(y.on)),
    deploys: { made: shipFigure("deploys"), taken_back: shipFigure("rollbacks"), held: shipFigure("deploys_held"), ...(coverage ? { coverage } : {}) },
    delivery: { person_acts: shipFigure("person_acts"), opened_to_live: shipFigure("opened_to_live") },
    ...(s.team ? { delivery_baseline: deliveryBaseline(db, a.view, s, p, f) } : {}),
    time_buckets: BUCKETS.map(([label, lo, hi]) => ({ label, n: times.filter((t) => t >= lo && t < hi).length })),
    removed: gone > 0 ? `${gone} ${gone === 1 ? "run was" : "runs were"} removed from this Hub in this period. The numbers above count what is still here.` : null,
    check: lastCheck(db),
    rule: ruleFor(db, a.view, p),
    filters: { orgs: uniq(f.pieces.map((x) => x.org)), teams: uniq(f.pieces.flatMap((x) => x.teams)), repos: uniq(f.pieces.map((x) => x.repo)), models: uniq(f.pieces.flatMap((x) => x.tries.map((t) => t.model))) },
    // whoever sees the whole Hub gets every organisation's name, with work or without: the limits say whose they are when there are several
    names: a.view ? f.names ?? { orgs: {}, teams: {} } : { teams: f.names?.teams ?? {}, orgs: Object.fromEntries(db.select({ id: orgs.id, name: orgs.name }).from(orgs).all().map((o) => [o.id, o.name || o.id])) },
    people_names: a.names,
    definitions: (Object.values(MEASURES) as (typeof MEASURES)[MeasureId][]).map((m) => ({ id: m.id, name: m.name, say: m.say, rule: m.rule, unmeasured: m.unmeasured })),
  };
}

/** A sealed receipt never changes, so its split is read from disk once; one not found is looked for again after ten minutes (a runner may still send it). */
const splits = new Map<string, { at: number; split: Record<string, number> | null }>();
function splitOf(db: Db, source: string, run: string, sha: unknown): Record<string, number> | null {
  if (typeof sha !== "string") return null;
  const have = splits.get(sha);
  if (have && (have.split || Date.now() - have.at < 600_000)) return have.split;
  let split: Record<string, number> | null = null;
  try {
    const file = runFileOf(db, source, run, "receipt.json");
    if (file) split = receiptSplit(sha, JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>);
  } catch { /* unreadable: the stage events' own durations */ }
  splits.set(sha, { at: Date.now(), split });
  return split;
}

/** Where the time, dollars and tokens of the pieces delivered in the period went. Read only; the events read are those of the runs of pieces the caller's view already holds. */
function stagesOf(db: Db, a: Asked) {
  const pieces: PieceTimes[] = [...piecesOf(a, rowsOf("delivered", a.f, a.scope, a.p).map((r) => r.piece_id ?? "")).values()].map((x) => ({
    id: x.id,
    asked_at: x.asked_at,
    started_at: x.tries[0]?.started_at ?? null,
    ended_at: x.tries[x.tries.length - 1]?.ended_at ?? null,
    merged_at: x.pr?.merged_at ?? null,
    live_at: (a.f.delivered ?? []).filter((d) => d.piece_id === x.id && d.live_at !== null).map((d) => d.live_at!).sort()[0] ?? null,
    runs: x.tries.map((t) => `${t.source_id}/${t.run_id}`),
  }));
  const delivered = new Set(pieces.map((x) => x.id));
  // runs started in the period and scope whose work is not delivered; a piece merged in another period is not "not merged"
  const open = scoped(a.f, a.scope).pieces
    .filter((x) => !delivered.has(x.id) && !x.pr?.merged_at)
    .flatMap((x) => x.tries.filter((t) => t.started_at !== null && t.started_at >= a.p.from && t.started_at < a.p.to))
    .map((t) => `${t.source_id}/${t.run_id}`);
  const want = new Set([...pieces.flatMap((x) => x.runs), ...open]);
  const ids = [...new Set([...want].map((k) => k.slice(k.indexOf("/") + 1)))];
  const lengths = new Map<string, number | null>([...a.f.pieces].flatMap((x) => x.tries.map((t) => [`${t.source_id}/${t.run_id}`, trySeconds(t)] as const)));
  const staged = new Map<string, { type: string; stage: string | null; seq: number; data: unknown }[]>();
  const spans: StageSpan[] = [], fullSuite: { run: string; seconds: number }[] = [];
  const spent: (Omit<StageCost, "own_agents">)[] = [], ownAgents = new Set<string>(), steps: RunStep[] = [];
  const reads = new Map<string, Parameters<typeof readerReads>[1][number][]>();
  const back = new Map<string, { seq: number; back: number }>(); // the newest seal of a run that carries a story
  for (let i = 0; i < ids.length; i += 500) {
    const found = db.select({ s: events.sourceId, r: events.runId, type: events.type, stage: events.stage, seq: events.seq, d: events.data }).from(events).where(and(inArray(events.type, ["stage.completed", "stage.failed", "receipt.sealed", "cost", "session.started", "work.step", "judge", "review.early", "review.cost", "review.discarded"]), inArray(events.runId, ids.slice(i, i + 500)))).all();
    for (const e of found) {
      const run = `${e.s}/${e.r}`, d = e.d as { duration_s?: unknown; checks?: unknown; session_id?: unknown; usd?: unknown; duration_ms?: unknown; source?: unknown; ultracode?: unknown; input_tokens?: unknown; cache_read_tokens?: unknown; cache_creation_tokens?: unknown; output_tokens?: unknown; step?: unknown; key?: unknown; level?: unknown; story?: { rounds?: { totals?: { rounds?: unknown } } } };
      if (!want.has(run)) continue;
      if (e.type === "receipt.sealed" || e.type === "stage.completed" || e.type === "stage.failed") {
        const have = staged.get(run) ?? [];
        have.push({ type: e.type, stage: e.stage, seq: e.seq, data: e.d });
        staged.set(run, have);
        if (e.type === "receipt.sealed") continue;
      }
      if (e.type === "work.step") {
        if (typeof d.step === "string") steps.push({ run, step: d.step });
        continue;
      }
      const session = typeof d.session_id === "string" ? d.session_id : "";
      if (e.type === "session.started") {
        if (session && d.ultracode) ownAgents.add(`${run} ${session}`);
        continue;
      }
      if (e.type === "cost") {
        // the placeholder zero of an unmetered invoker is not a measured session
        const usd = typeof d.usd === "number" && !(d.source === "cli-invoker-unmetered" && d.usd === 0) ? d.usd : null;
        const tokens: TokenSplit | null = typeof d.input_tokens === "number" && typeof d.cache_read_tokens === "number" && typeof d.cache_creation_tokens === "number" && typeof d.output_tokens === "number"
          ? { fresh: d.input_tokens, read: d.cache_read_tokens, written: d.cache_creation_tokens, out: d.output_tokens }
          : null;
        spent.push({ run, stage: e.stage ?? "", session, usd, seconds: typeof d.duration_ms === "number" ? d.duration_ms / 1000 : null, tokens });
        continue;
      }
      if (e.type.startsWith("review.")) {
        const have = reads.get(run) ?? [];
        have.push({ type: e.type, stage: e.stage, seq: e.seq, data: d });
        reads.set(run, have);
        continue;
      }
      if (e.type === "judge") {
        // a judge call is never a session with a cost event, so nothing is counted twice; a reused answer is logged with usd 0 and adds nothing
        if (typeof d.usd === "number" && d.usd > 0) spent.push({ run, stage: e.stage ?? "", session: `judge:${String(d.key ?? "")}`, usd: d.usd, seconds: null, tokens: null });
        continue;
      }
      if (e.stage === null) continue;
      // a seal with no story is not told from one of an older Loki, so it is no record rather than zero rounds
      if (e.type === "stage.completed" && e.stage === "seal" && d.story && e.seq >= (back.get(run)?.seq ?? e.seq)) {
        const n = d.story.rounds === undefined ? 0 : d.story.rounds.totals?.rounds;
        if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) back.set(run, { seq: e.seq, back: n });
      }
      if ((e.stage !== "verify" && e.stage !== "deep") || !Array.isArray(d.checks)) continue;
      for (const c of d.checks as { name?: unknown; duration_s?: unknown; reused?: unknown }[]) if (typeof c?.name === "string" && c.name.startsWith("full suite") && !c.reused && typeof c.duration_s === "number") fullSuite.push({ run, seconds: c.duration_s });
    }
  }
  const runTimes = new Map<string, RunTime>();
  for (const run of pieces.flatMap((x) => x.runs)) {
    const own = staged.get(run) ?? [], cut = run.indexOf("/");
    const sealed = own.filter((e) => e.type === "receipt.sealed").sort((x, y) => y.seq - x.seq)[0]?.data as { receipt_sha256?: unknown } | undefined;
    const split = splitOf(db, run.slice(0, cut), run.slice(cut + 1), sealed?.receipt_sha256);
    spans.push(...runSpans(run, own, split));
    runTimes.set(run, { seconds: lengths.get(run) ?? null, receipt: split !== null });
  }
  for (const [run, of] of reads) spent.push(...readerReads(run, of));
  const costs: StageCost[] = spent.map((x) => ({ ...x, own_agents: ownAgents.has(`${x.run} ${x.session}`) }));
  const usdOf = new Map<string, number>();
  for (const x of costs) if (x.usd !== null) usdOf.set(x.run, (usdOf.get(x.run) ?? 0) + x.usd);
  const notDelivered = [...new Set(open)].map((run) => ({ run, usd: usdOf.get(run) ?? null }));
  return { ...stageRows(pieces, spans, fullSuite, costs, notDelivered, steps, [...back].map(([run, x]) => ({ run, back: x.back })), runTimes), period: a.p, scope: a.scope, read_at: a.f.read_at, ...looksOf(db, a) };
}

/** The looks asked for in the period. A look belongs to no run, so under a filter only a run has, none are given. */
function looksOf(db: Db, a: Asked): { looks?: Looks } {
  const s = a.scope;
  if (s.team || s.model || s.person || s.goal || s.cause || s.wait || s.stand) return {};
  const where = [gte(looks.at, a.p.from), lt(looks.at, a.p.to), ne(looks.state, "running")];
  if (a.view) where.push(within(a.view, looks.orgId, looks.repo));
  if (s.org) where.push(eq(looks.orgId, s.org));
  const found = db.select({ repo: looks.repo, usd: looks.usd }).from(looks).where(and(...where)).all()
    .filter((x) => !s.repo || x.repo.toLowerCase() === s.repo || x.repo.toLowerCase().endsWith(`/${s.repo}`));
  if (found.length === 0) return {};
  const priced = found.flatMap((x) => (x.usd === null ? [] : [x.usd]));
  return { looks: { n: found.length, usd: priced.length ? priced.reduce((n, v) => n + v, 0) : null, unpriced: found.length - priced.length } };
}

// ---- The company's own numbers, by goal. A company's system sends them; the Hub keeps each one with its source and the time it was measured, computes nothing from it
// and never mixes it into a figure Loki counts. They are rows of the actions table, so who sent or removed each one is on the record.
const BUSINESS = "montrics.business", BUSINESS_GONE = "montrics.business_removed";
const AHEAD_MS = 5 * 60_000; // a sender's clock a few minutes ahead of this one is not a number from the future
interface BusinessKey { goal: string; metric: string; source: string }
interface BusinessNumber extends BusinessKey { value: number; unit: string; measured_at: string }
const keyOfNumber = (org: string | null, k: BusinessKey): string => JSON.stringify([org, k.goal, k.metric, k.source]);
const wordsOf = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() !== "" && v.trim().length <= max && !/[\x00-\x1f\x7f]/.test(v) ? redactSecrets(v.trim()) : null);
const goalIdOf = (v: unknown): string | null => (typeof v === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(v) ? v : null);

/** One sent number as it is kept, or the sentence saying what is wrong with it. */
function numberOf(x: unknown, source: unknown, now: number): BusinessNumber | string {
  const n = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  const goal = goalIdOf(n.goal), metric = wordsOf(n.metric, 100), from = wordsOf(source, 100), unit = n.unit === undefined || n.unit === "" ? "" : wordsOf(n.unit, 40);
  if (!from) return "source must name where the numbers come from, in at most 100 characters";
  if (!goal) return "goal must be a goal id: letters, digits, dot, dash or underscore, at most 128 characters";
  const unglued = goal.replace(/(?<=[A-Za-z0-9])sk-/g, "sk."); // "risk-..." and "task-..." are words, not a key prefix
  if (redactSecrets(unglued) !== unglued) return "goal looks like a secret, not a goal id";
  if (!metric) return "metric must be a name of at most 100 characters";
  if (unit === null) return "unit must be at most 40 characters";
  if (typeof n.value !== "number" || !Number.isFinite(n.value)) return "value must be a number";
  const at = typeof n.measured_at === "string" && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.test(n.measured_at) ? Date.parse(n.measured_at) : NaN;
  if (!Number.isFinite(at)) return "measured_at must be a date, or a time with its zone, such as 2026-01-31 or 2026-01-31T12:00:00Z";
  if (at > now + AHEAD_MS) return "measured_at is in the future";
  return { goal, metric, source: from, value: n.value, unit, measured_at: new Date(at).toISOString() };
}

/** The newest number of each goal, name and source in the caller's view; a removal takes away everything sent before it. */
function standingNumbers(db: Db, view: View | undefined): Map<string, BusinessNumber & { org: string | null; received_at: string }> {
  const out = new Map<string, BusinessNumber & { org: string | null; received_at: string }>();
  const rows = db.select().from(actions).where(and(inArray(actions.kind, [BUSINESS, BUSINESS_GONE]), view ? inArray(actions.orgId, [...view.orgs]) : undefined)).orderBy(actions.id).all();
  for (const r of rows) {
    let n: BusinessNumber;
    try { n = JSON.parse(r.detail ?? "") as BusinessNumber; } catch { continue; } // a damaged row says nothing
    const key = keyOfNumber(r.orgId, n);
    if (r.kind === BUSINESS_GONE) { out.delete(key); continue; }
    const have = out.get(key);
    if (!have || n.measured_at >= have.measured_at) out.set(key, { goal: n.goal, metric: n.metric, source: n.source, value: n.value, unit: n.unit, measured_at: n.measured_at, org: r.orgId, received_at: r.ts });
  }
  return out;
}

const maySendNumbers = (): boolean => { const a = currentActor(); return !a || a.kind === "owner" || (a.scopes.includes("org:admin") && a.repos === null); };

/** The numbers beside what Loki counted for the same goal in the same period. Only for a reader of the whole organisation: a number names no repository to hold it to. */
function companyNumbers(db: Db, a: Asked) {
  if (a.view && a.view.repos !== null) return undefined;
  const s = a.scope;
  const goalName = new Map(a.goals.map((g) => [g.program_id, g.goal])), worked = new Set(a.f.pieces.map((x) => x.goal_id));
  const counted = new Map<string, { delivered: Figure; spent: Figure } | null>();
  const countsOf = (org: string | null, goal: string) => {
    const key = JSON.stringify([org, goal]);
    let have = counted.get(key);
    if (have === undefined) {
      const scope: Scope = { ...s, goal, ...(org ? { org } : {}) }, addr = address(scope, a.p);
      have = goalName.has(goal) || worked.has(goal) ? { delivered: figure("delivered", a.f, scope, a.p, addr), spent: figure("spent", a.f, scope, a.p, addr) } : null;
      counted.set(key, have);
    }
    return have;
  };
  const rows = [...standingNumbers(db, a.view).values()]
    .filter((n) => (!s.org || n.org === s.org) && (!s.goal || n.goal === s.goal))
    .sort((x, y) => x.goal.localeCompare(y.goal) || x.metric.localeCompare(y.metric) || x.source.localeCompare(y.source))
    .map((n) => ({ ...n, goal_name: goalName.get(n.goal) ?? null, loki: countsOf(n.org, n.goal) }));
  return { rows, can: { remove: maySendNumbers() } };
}

/** The organisation a number is kept for: a signed-in caller's own; the Hub's owner names one or means their own. Null on a Hub with no organisations. */
function numbersOrg(db: Db, asked: unknown): string | null | undefined {
  const who = currentActor();
  if (who && who.kind !== "owner") return asked === undefined || asked === who.orgId ? who.orgId : undefined;
  if (asked === undefined) return db.select({ id: orgs.id }).from(orgs).where(eq(orgs.owner, 1)).get()?.id ?? null;
  return typeof asked === "string" && db.select({ id: orgs.id }).from(orgs).where(eq(orgs.id, asked)).get() ? asked : undefined;
}

function mountNumbers(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const bodyOf = async (c: Context): Promise<Record<string, unknown> | null> => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return null;
    const b = (await c.req.json().catch(() => null)) as unknown;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  };
  const whole = "Only a person or a token that administers the whole organisation sends or removes its numbers.";
  app.put("/v1/montrics/business", async (c) => {
    if (!maySendNumbers()) return err(c, 403, whole, "not_allowed");
    const b = await bodyOf(c);
    if (!b || !Array.isArray(b.numbers) || b.numbers.length === 0) return err(c, 400, "a JSON object with source and a list of numbers is required", "bad_body");
    const org = numbersOrg(db, b.org);
    if (org === undefined) return err(c, 404, "no such organisation", "org_not_found");
    const now = Date.now(), kept: BusinessNumber[] = [];
    for (const [i, x] of b.numbers.entries()) {
      const n = numberOf(x, b.source, now);
      if (typeof n === "string") return err(c, 400, `number ${i + 1}: ${n}. Nothing was recorded.`, "bad_number");
      kept.push(n);
    }
    db.$client.transaction(() => { for (const n of kept) recordAction(db.$client, { kind: BUSINESS, target: n.goal, result: "ok", detail: JSON.stringify(n), org }); })();
    return c.json({ ok: true, recorded: kept.length });
  });
  app.delete("/v1/montrics/business", async (c) => {
    if (!maySendNumbers()) return err(c, 403, whole, "not_allowed");
    const b = await bodyOf(c);
    const goal = goalIdOf(b?.goal), metric = wordsOf(b?.metric, 1000), source = wordsOf(b?.source, 1000); // wider than a send: redaction can make a stored name longer than 100, and it must still be named here
    if (!b || !goal || !metric || !source) return err(c, 400, "name the goal, the metric and the source", "bad_body");
    const org = numbersOrg(db, b.org);
    if (org === undefined) return err(c, 404, "no such organisation", "org_not_found");
    const key: BusinessKey = { goal, metric, source };
    if (!standingNumbers(db, org ? { orgs: [org], repos: null } : undefined).has(keyOfNumber(org, key))) return err(c, 404, "there is no such number", "not_found");
    recordAction(db.$client, { kind: BUSINESS_GONE, target: goal, result: "ok", detail: JSON.stringify(key), org });
    return c.json({ ok: true });
  });
}

/** One CSV cell: quoted when it needs it, and a leading = + - or @ defused so a spreadsheet never runs it as a formula. */
const cell = (v: string | number | boolean | null): string => {
  let t = v === null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(t) && typeof v === "string") t = `'${t}`;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const ROW_COLUMNS: readonly (keyof Row)[] = ["kind", "id", "title", "org", "repo", "result", "tries", "n", "usd", "priced", "at", "source_id", "run_id", "trace_id", "pr_url", "ms"];
/** The decision figures with their sample, bound and exact scope. An empty rate or bound cell is not known (no sample), never zero. */
function decisionsCsv(db: Db, a: Asked): string {
  const d = page(db, a).outside.decisions, s = d.scope, all = "all";
  const where = [s.from, s.to, s.tz, s.org ?? all, s.team ?? all, s.repo ?? all, s.goal ?? all, s.model ?? all, s.person ?? all,
    s.organisations ? s.organisations.join(" ") || "none" : all, s.repositories ? s.repositories.join(" ") || "none" : all, s.not_applied.join(" "), s.sample, a.f.read_at.runs, a.f.read_at.prs];
  const head = "figure,name,count,sample_size,rate,upper_95,from,to,tz,org,team,repo,goal,model,person,held_to_organisations,held_to_repositories,filters_not_applied,sample,runs_read_at,pull_requests_read_at,rule";
  const line = (id: string, name: string, n: number, of: number | null, upper: number | null, rule: string): string =>
    [id, name, n, of, of ? n / of : null, upper, ...where, rule].map(cell).join(",");
  const { wrong_approvals: wa, wrong_holds_of_correct: wh } = OUTSIDE_DEFINITIONS;
  return [head, line("wrong_approvals", wa.name, d.wrong_approvals.n, d.wrong_approvals.of, d.wrong_approvals.upper_95, wa.rule),
    line("wrong_holds", wh.name, d.wrong_holds.n, d.wrong_holds.of, d.wrong_holds.upper_95, wh.rule),
    line("undecided", "Undecided", d.undecided, null, null, s.undecided)].join("\n") + "\n";
}
type Extra = readonly (readonly [string, string])[];
const rowsCsv = (rows: readonly Row[], more: Extra): string => [[...ROW_COLUMNS, ...more.map(([k]) => k)].join(","), ...rows.map((r) => [...ROW_COLUMNS.map((k) => cell(r[k] as string | number | boolean | null)), ...more.map(([, v]) => cell(v))].join(","))].join("\n") + "\n";
/** A value that goes into a CSV column of its own: a leading = + - or @ is defused as in cell(). */
const defused = (v: string): string => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
const scopeName = (a: Asked, k: keyof Scope, v: string): string => (k === "org" ? a.f.names?.orgs[v] : k === "team" ? a.f.names?.teams[v] : undefined) ?? v;
/** The scope and the read time as columns of a CSV. An empty scope column: not narrowed by it, everything the caller may see. */
const csvScope = (a: Asked, keys: readonly (keyof Scope)[]): [string, string][] => [...keys.map((k): [string, string] => [`scope_${k}`, a.scope[k] ? defused(scopeName(a, k, a.scope[k]!)) : ""]), ["read_at", a.f.now]];
const SCOPE_WORDS: readonly (readonly [keyof Scope, string])[] = [["org", "organisation"], ["team", "team"], ["repo", "repository"], ["goal", "goal"], ["model", "model"], ["person", "person"], ["cause", "cause"], ["wait", "waiting on"], ["stand", "standing"]];
/** stand narrows Asked only, so the list of another number is not named by it; cost per accepted change refuses it instead. */
const onlyNarrowing = (a: Asked, id: string): void => { if (id !== "asked" && id !== ACCEPTED_COST.id) delete a.scope.stand; };
/** The scope of a list of rows, in words. */
const scopeWords = (a: Asked): string => SCOPE_WORDS.flatMap(([k, word]) => (a.scope[k] ? [`${word} ${scopeName(a, k, a.scope[k]!)}`] : [])).join(", ") || "all work you can see";
/** The tries behind "Cost per accepted change", for the caller GET /v1/montrics/accepted-cost answers and no other: a person held to repositories is refused there
 *  (auth.ts), so here too, and the view is that route's own. */
function acceptedFor(db: Db, c: Context, a: Asked): ReturnType<typeof acceptedCost> | Response {
  const who = currentActor();
  if (who && who.kind !== "owner" && who.repos !== null) return c.json({ error: "this is for people who see the whole organisation; you are held to some of its repositories", code: "whole_organisation" }, 403);
  const { model, person, cause, wait, stand, org, team, repo, goal } = a.scope;
  if (model || person || cause || wait || stand) return err(c, 400, "cost per accepted change is narrowed by organisation, team, repository or goal only", "bad_filter");
  const asked = askedView(c, db);
  return asked instanceof Response ? asked : acceptedCost(db, asked.view, { org, team, repo, goal, ...a.p });
}
const recordResult = (r: Row): Row => r.kind === "deploy" && r.result === "live" ? { ...r, result: "accepted" } : r;

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  mountNumbers(ctx);
  const csv = (c: Context, body: string): Response => c.body(body, 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="montrics.csv"' });
  const measureOf = (c: Context): MeasureId | Response => {
    const m = c.req.query("measure") ?? "";
    return Object.hasOwn(MEASURES, m) ? (m as MeasureId) : err(c, 400, `measure must be one of ${Object.keys(MEASURES).join(", ")}`, "bad_measure");
  };

  app.get("/v1/montrics", (c) => {
    const a = ask(ctx, c);
    if (a instanceof Response) return a;
    const company = companyNumbers(db, a);
    return c.json({ ...page(db, a, { a: c.req.query("va"), b: c.req.query("vb") }), ...(company ? { company } : {}) });
  });
  app.get("/v1/montrics/installation", async (c) => {
    const query = c.req.queries(), repo = c.req.query("repo"), name = repo && enterpriseIncidentName(repo);
    if (!name || Object.entries(query).some(([key, values]) => !["repo", "from", "to"].includes(key) || values.length !== 1))
      return err(c, 400, "Select one exact enterprise repository as host/owner/name.", "bad_installation_scope");
    const period = periodOf(c);
    if (period instanceof Response) return period;
    return withEnterpriseIncidentJournal(ctx, c, name, ({ scope, key, root }) =>
      c.json({ repo: `${scope.host}/${scope.repo}`, organization: scope.org, team: scope.team, period, ...installationDeployments(root, scope, period) },
        200, { "Cache-Control": "private, no-store" }));
  });
  app.get("/v1/montrics/stages", (c) => {
    const a = ask(ctx, c);
    return a instanceof Response ? a : c.json(stagesOf(db, a));
  });
  app.get("/v1/montrics.csv", (c) => {
    const of = c.req.query("of");
    if (of !== undefined && of !== "decisions") return err(c, 400, "of must be decisions", "bad_export");
    const a = ask(ctx, c);
    if (a instanceof Response) return a;
    if (of === "decisions") return csv(c, decisionsCsv(db, a));
    const addr = address(a.scope, a.p);
    const coverage = deploymentCoverage(db, a);
    const figures = (Object.keys(MEASURES) as MeasureId[]).map(id => {
      const fig = figure(id, a.f, a.scope, a.p, addr);
      return ["deploys", "rollbacks", "deploys_held", "opened_to_live", "person_acts", "unattended", "recovery_in_policy"].includes(id)
        ? deploymentFigure(fig, coverage) : fig;
    });
    const held = coverage?.unclassified;
    const more = csvScope(a, ["org", "team", "repo", "goal", "model", "person", "stand"]);
    const line = (values: (string | number | null)[]): string => [...values, ...more.map(([k, v]) => (k === "scope_stand" ? "" : v))].map(cell).join(",") + "\n";
    const unclassified = held ? line(["unclassified_change_activity", "Unclassified Change reports", held.count,
      "Excluded from deployment and recovery counts", held.first_at, held.last_at, unclassifiedReason]) : "";
    const got = acceptedFor(db, c, a);
    const per = got instanceof Response ? "" : line([ACCEPTED_COST.id, ACCEPTED_COST.name, got.summary.per_accepted_usd,
      !got.summary.accepted ? "No accepted changes" : got.summary.per_accepted_usd === null ? "Full cost unavailable" : usdText(got.summary.per_accepted_usd), a.p.from, a.p.to, ACCEPTED_COST.rule]);
    return csv(c, csvOf(figures, a.p, more) + per + unclassified);
  });
  app.get("/v1/montrics/split", (c) => {
    const by = c.req.query("by") ?? "repo";
    if (!(BY as readonly string[]).includes(by)) return err(c, 400, `by must be one of ${BY.join(", ")}`, "bad_by");
    const a = ask(ctx, c);
    if (a instanceof Response) return a;
    if (by === "person" && !a.names) return err(c, 403, "People's names are off for this organisation. An admin turns them on in the Montrics settings.", "names_off");
    const rows = split(a.f, a.scope, a.p, by as By, address(a.scope, a.p));
    return c.json({ by, rows, note: splitNote(by) });
  });
  app.get("/v1/montrics/levels", (c) => {
    const a = ask(ctx, c);
    if (a instanceof Response) return a;
    const never = Object.values(checkerModels(process.env, "claude", "")).map((m) => m.model).filter(Boolean);
    const answer = levelsAnswer(a.f, a.scope, a.p, address(a.scope, a.p), never), kind = c.req.query("kind");
    return c.json(kind ? { ...answer, rows: answer.rows.filter((r) => kindName(r.kind) === kindName(kind)) } : answer);
  });
  app.get("/v1/montrics/rows", (c) => {
    const accepted = c.req.query("measure") === ACCEPTED_COST.id;
    const id = accepted ? ACCEPTED_COST.id : measureOf(c);
    if (id instanceof Response) return id;
    const a = ask(ctx, c);
    if (a instanceof Response) return a;
    onlyNarrowing(a, id);
    const from = Math.max(Number.parseInt(c.req.query("cursor") ?? "0", 10) || 0, 0);
    let all: Row[];
    if (id === ACCEPTED_COST.id) {
      const got = acceptedFor(db, c, a);
      if (got instanceof Response) return got;
      all = got.rows;
    } else all = rowsOf(id, a.f, a.scope, a.p);
    const about = id === ACCEPTED_COST.id ? { ...ACCEPTED_COST, now: false } : MEASURES[id];
    const page = all.slice(from, from + ROWS_PAGE).map(raw => {
      const r = recordResult(raw);
      if (r.kind !== "deploy" || !r.repo || !/^ship-\d{8}T\d{6}Z-[0-9a-f]{6}$/.test(r.id)) return r;
      const ends = a.f.deploys.filter(d => d.id === r.id && d.org === r.org && d.repo === r.repo && d.at === r.at);
      const environment = ends[0]?.env;
      return ends.length === 1 && environment && ["preview", "staging", "production"].includes(environment)
        ? { ...r, deployment: { repo: `github.com/${r.repo}`, environment, id: r.id } } : r;
    });
    return c.json({ measure: id, name: about.name, say: about.say, shown: { from: a.p.from, to: a.p.to, now: about.now, scope: scopeWords(a) }, read_at: a.f.now, total: all.length, rows: page, next_cursor: from + ROWS_PAGE < all.length ? String(from + ROWS_PAGE) : null });
  });
  app.get("/v1/montrics/rows.csv", (c) => {
    const accepted = c.req.query("measure") === ACCEPTED_COST.id;
    const id = accepted ? ACCEPTED_COST.id : measureOf(c);
    if (id instanceof Response) return id;
    const a = ask(ctx, c);
    if (a instanceof Response) return a;
    onlyNarrowing(a, id);
    let all: Row[];
    if (id === ACCEPTED_COST.id) {
      const got = acceptedFor(db, c, a);
      if (got instanceof Response) return got;
      all = got.rows;
    } else all = rowsOf(id, a.f, a.scope, a.p);
    const about = id === ACCEPTED_COST.id ? { ...ACCEPTED_COST, now: false } : MEASURES[id];
    // a number counted now has no period
    return csv(c, rowsCsv(all.map(recordResult), [["measure", id], ["period_from", about.now ? "" : a.p.from], ["period_to", about.now ? "" : a.p.to], ...csvScope(a, ["org", "team", "repo", "goal", "model", "person", "cause", "wait", "stand"]), ["definition", about.rule]]));
  });
  app.put("/v1/montrics/settings", async (c) => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return err(c, 400, "a JSON object is required", "bad_body");
    const b = (await c.req.json().catch(() => null)) as { people_names?: unknown; org?: unknown } | null;
    if (typeof b?.people_names !== "boolean") return err(c, 400, "people_names must be true or false", "bad_body");
    const who = currentActor();
    const org = who && who.kind !== "owner" ? who.orgId : typeof b.org === "string" ? b.org : c.req.query("org");
    if (!org && who && who.kind !== "owner") return err(c, 400, "name the organisation", "org_required");
    const targets = db.select({ id: orgs.id }).from(orgs).where(org ? eq(orgs.id, org) : undefined).all(); // the Hub's owner naming none means every organisation of this Hub
    if (targets.length === 0) return err(c, 404, "no such organisation", "org_not_found");
    for (const { id } of targets) {
      const row = { orgId: id, peopleNames: b.people_names ? 1 : 0, setBy: actorLabel(), setAt: new Date().toISOString() };
      db.insert(montricsSettings).values(row).onConflictDoUpdate({ target: montricsSettings.orgId, set: { peopleNames: row.peopleNames, setBy: row.setBy, setAt: row.setAt } }).run();
      audit(db, { kind: "montrics.names", target: id, result: "ok", detail: b.people_names ? "on" : "off", org: id });
    }
    return c.json({ ok: true });
  });
}
