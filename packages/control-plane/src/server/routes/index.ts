// Route registry. Every planned route file has a stub module here, so later slices (CPE-04 onward) only fill their own file.
// `app` serves everywhere; `act` is the loopback-only router (the same Hono as `app` on a loopback bind, a detached one otherwise, so its routes are never registered).
import type { Database } from "bun:sqlite";
import type { Context, Hono } from "hono";
import type { Db } from "../../db/migrate.ts";
import { StartRequests, type runCheck, type spawnStart } from "../spawn.ts";
import { isLoopbackHost } from "../auth.ts";
import { codeHost } from "../../../../../loki-ts/src/integrations/code_hosts.ts";
import { githubAdapter } from "../../../../../loki-ts/src/integrations/github.ts";
import type { AdapterResult, SourceControlAdapter } from "../../../../../loki-ts/src/integrations/adapter.ts";
import { mountRepos, prReader, type GhRunner, type PrReader, type PrProofSource } from "../repos.ts";
import { mount as artifacts } from "./artifacts.ts";
import { mount as ask } from "./ask.ts";
import { mount as audit } from "./audit.ts";
import { mount as changes } from "./changes.ts";
import { mount as checkpoints } from "./checkpoints.ts";
import { mount as company } from "./company.ts";
import { mount as config } from "./config.ts";
import { mount as connections } from "./connections.ts";
import { mount as control } from "./control.ts";
import { mount as cost } from "./cost.ts";
import { mount as costLedger } from "./cost_ledger.ts";
import { mount as doctor } from "./doctor.ts";
import { mount as door, type DoorSeams } from "./door.ts";
import { mount as drift } from "./drift.ts";
import { mount as grants } from "./grants.ts";
import { mount as repoLevel } from "../repo_level.ts";
import { mount as holes } from "./holes.ts";
import { mount as fleet } from "./fleet.ts";
import { mount as improve } from "./improve.ts";
import { mount as journeyLinks } from "../journey_links.ts";
import { mount as customerEffect } from "../customer_effect.ts";
import { mount as knowledge } from "./knowledge.ts";
import { mount as lines, type Jobs } from "./lines.ts";
import { mount as memory } from "./memory.ts";
import { mount as metrics } from "./metrics.ts";
import { mount as montrics } from "./montrics.ts";
import { mount as targets } from "./targets.ts";
import { mount as moves } from "./moves.ts";
import { mount as needs } from "./needs.ts";
import { mount as safety } from "./safety.ts";
import { mount as stop } from "./stop.ts";
import { mount as sessionControl } from "./session_control.ts";
import { mount as providers } from "./providers.ts";
import { mount as proofPage } from "./proof_page.ts";
import { mount as queue } from "./queue.ts";
import { mount as campaigns } from "./campaigns.ts";
import { mount as ship } from "./ship.ts";
import { mount as start } from "./start.ts";
import { mount as service } from "./service.ts";
import { mount as scim } from "./scim.ts";
import { mount as sso } from "./sso.ts";
import { mount as trust } from "./trust.ts";
import { mount as undo } from "./undo.ts";
import { mount as outside } from "./outside.ts";
import { mount as stats } from "./stats.ts";
import { mount as stream } from "./stream.ts";
import { mount as verify } from "./verify.ts";
import { mount as views } from "./views.ts";
import { mount as workspace } from "./workspace.ts";
import { mount as work } from "./work.ts";
import { mount as wide } from "./wide.ts";
import { mount as orgReady } from "./org_ready.ts";
import { mount as chat } from "./chat.ts";
import { mount as playbooks } from "./playbooks.ts";
import { mount as tools } from "./tools.ts";
import { mount as toolConnect } from "./tool_connect.ts";
import { mount as toolItems } from "./tool_items.ts";
import { mount as signals } from "./signals.ts";
import { mount as assess } from "./assess.ts";
import { mount as looks } from "./looks.ts";
import { mount as book } from "./book.ts";
import { mount as a2a } from "./a2a.ts";
import { mount as switches } from "./switches.ts";
import { mount as expected } from "./expected.ts";
import { mount as choose } from "./choose.ts";
import { mount as envs } from "./envs.ts";
import { mount as footprint } from "./footprint.ts";
import { mount as backlog } from "./backlog.ts";
import { mount as preview } from "./preview.ts";
import { mount as estate } from "./estate.ts";
import { mount as teamPools } from "./team_pools.ts";
import { mount as numbers } from "./numbers.ts";
import { mount as events } from "./events.ts";
import { mount as edge } from "./edge.ts";
import { mount as talk } from "./talk.ts";
import { mount as push } from "./push.ts";
import { mount as mountReview, NOT_READ, type HostReview } from "./review.ts";
import { mount as stations } from "./stations.ts";
import { mount as backup } from "./backup.ts";
import { registerContract } from "./contract.ts";
import { registerDecisions } from "./decisions.ts";
import { registerPrograms, type GoalView } from "./programs.ts";
import { registerRunners } from "./runners.ts";
import { registerSteer } from "./steer.ts";
import { registerPractice } from "./practice.ts";

export interface RouteCtx {
  /** Stop route-owned timers and listeners before this app gives up its store. */
  onClose?: (stop: () => void) => void;
  app: Hono;
  act: Hono;
  db: Db;
  repoDir: string;
  /** Bearer token when one is set (tokenGuard already enforces it on /v1/*). */
  token?: string;
  /** LOKI_TENANCY=1: orgs and projects come from the store (falling back to workspace.json) and the tenancy routes are mounted. */
  tenancy?: boolean;
  /** B1: LOKI_QUEUE=control on the server: the work queue routes (routes/queue.ts) are mounted. Off: /v1/queue is a 404. */
  queue?: boolean;
  /** The raw SQLite handle, for routes that need one immediate transaction (routes/queue.ts). */
  sqlite?: Database;
  /** The real socket peer is loopback (not the spoofable Host header; unknown peer fails closed). */
  peerIsLoopback: (c: Context) => boolean;
  /** peerIsLoopback plus a loopback Host plus a JSON content type: the guard for state-changing actions. */
  local: (c: Context) => boolean;
  /** Binary for spawned runs (default `loki`) and a spawn seam for tests. */
  startBin?: string;
  /** Trusted host dependencies for an offline worker. Never read from HTTP input. */
  localGoalInject?: import("./start.ts").GoalWorker["inject"];
  localOutcomeCorrection?: import("./programs.ts").LocalOutcomeCorrection;
  /** Optional local authority. An unconfigured installation exposes no scoped incident history. */
  incidentProvider?: import("../../../../../loki-ts/src/util/code_host.ts").IncidentProvider;
  incidentEnrollment?: import("./ship.ts").IncidentEnrollment;
  spawnImpl?: typeof spawnStart;
  /** Seam for POST /v1/start/check (`loki start ... --dry-run`); tests stub it. */
  checkImpl?: typeof runCheck;
  /** Where BLOCKED answers are written (createApp answerDir). */
  answerDir?: string;
  /** gh seam for GET /v1/repos/issues (tests stub it). */
  ghImpl?: GhRunner;
  prProofSource?: PrProofSource;
  /** The keys of every Hub start in flight (start.ts startKeys and issueKey; control.ts retry and resume), shared so one route sees another's
   *  start and the issues list can mark an issue that is starting now. registerRoutes makes one per app. */
  inflight?: Set<string>;
  /** HUB-ACTIONS: every start this Hub spawned (spawn.ts StartRequests), its log folder, and how long a click waits for the CLI's first answer
   *  (spawn.ts START_WATCH_MS; 0 with a spawn stub, which never exits). registerRoutes makes the registry when none is given. */
  requests?: StartRequests;
  requestsDir?: string | null;
  startWatchMs?: number;
  /** The one reader of pull request states (repos.ts prReader): the work list and GET /v1/pr-state start the same background read. registerRoutes makes it. */
  prs?: PrReader;
  /** The long goals as GET /v1/programs last read them (programs.ts), so the work list counts a goal and its parts once. registerRoutes makes the holder. */
  goals?: { rows: readonly GoalView[] };
  /** What waits on a person about the recurring jobs (routes/lines.ts sets it when it mounts), so Needs you, Work and Montrics count the same cards. */
  jobs?: Jobs;
  /** #743: this server's own lifecycle (routes/service.ts); absent when the server was not started by `loki control serve`. */
  service?: ServiceCtl;
  /** the version this process started as and the one on disk now (the /health fields), and E3 the newest published release (null: not known or the check is off). */
  versions?: () => { version: string; installed_version: string; latest_version: string | null };
  /** routes/door.ts: this app is the loopback one (browsers of this machine ask here) / the second app other machines reach (the owner token is never accepted, and of the browsers only a phone that came by a link) */
  loopback?: boolean;
  far?: boolean;
  /** on the second app: whether a request came over https (auth.ts cameSecure) */
  secure?: (c: Context) => boolean;
  /** the name the owner's actions are recorded under, and where share.json is (serve.ts); the tests' seams for the process lookup and the window of the operating system */
  owner?: string;
  shareFile?: string | null;
  shareState?: { problem: string | null };
  /** the address people open this Hub on, when its owner named one; links the Hub makes begin with it (door.ts hubAddress) */
  publicUrl?: string | null;
  door?: DoorSeams;
}

/** #743: what the restart and stop routes need. keeperPid null: no wrapper, so a restart would leave a dead dashboard (409). exit(75) asks the
 *  wrapper for a new server; exit(0) ends it. stateFile is where the stop record goes. */
export interface ServiceCtl { keeperPid: number | null; stateFile?: string; startedAt: number; exit: (code: number) => void; leaving?: () => boolean }

export const routeModules: ReadonlyArray<(ctx: RouteCtx) => void> = [artifacts, ask, stream, start, control, stats, cost, costLedger, doctor, fleet, metrics, checkpoints, memory, knowledge, sessionControl, config, providers, verify, audit, workspace, company, sso, scim, service, door, improve, journeyLinks, changes, customerEffect, queue, campaigns, work, needs, ship, moves, proofPage, montrics, targets, drift, registerDecisions, registerRunners, registerContract, registerSteer, registerPractice, registerPrograms, grants, trust, safety, stop, outside, undo, connections, lines, views, holes, wide, orgReady, chat, playbooks, tools, toolConnect, toolItems, signals, assess, looks, book, a2a, switches, expected, choose, envs, footprint, backlog, preview, estate, teamPools, numbers, events, edge, talk, push, stations, backup, repoLevel];

/** Reviews on the code host that owns a pull request's address; a host without a call answers one sentence. gh: the tests' seam. */
function hostReview(gh?: GhRunner): HostReview {
  const of = (url: string): SourceControlAdapter => {
    const h = codeHost(url.replace(/\/pull\/\d+$/, ""));
    return gh && h.system === "github" ? githubAdapter({ gh }) : h;
  };
  const said = async <T>(call: Promise<AdapterResult<T>> | undefined): Promise<T | { err: string; unsure?: true }> => {
    const r = await call;
    if (!r) return { err: NOT_READ };
    return r.ok ? r.value : { err: r.reason, ...(r.unsure ? { unsure: true as const } : {}) };
  };
  return {
    whoAmI: (url) => said(of(url).whoAmI?.({ url })),
    lineRemarks: (url) => said(of(url).lineRemarks?.({ url })),
    writeReview: (a) => said(of(a.url).writeReview?.(a)),
  };
}

export function registerRoutes(ctx: RouteCtx): void {
  const shared: RouteCtx = { ...ctx, inflight: ctx.inflight ?? new Set<string>(), requests: ctx.requests ?? new StartRequests(ctx.requestsDir ?? null), prs: ctx.prs ?? prReader(ctx.db, ctx.ghImpl), goals: ctx.goals ?? { rows: [] } };
  mountRepos(shared.act, shared.db, shared.peerIsLoopback, shared.repoDir, shared.ghImpl, shared.inflight, shared.prs, shared.prProofSource);
  for (const m of routeModules) m(shared);
  mountReview(shared, hostReview(shared.ghImpl));
}

/** Spawning/probing read routes: with a token set the bearer (enforced by tokenGuard) is the gate; without one they are loopback-only (peer and Host), like the act routes. */
export function probeAllowed(ctx: Pick<RouteCtx, "token" | "peerIsLoopback">, c: Context): boolean {
  return !!ctx.token || (ctx.peerIsLoopback(c) && isLoopbackHost(c.req.header("host")));
}

export const PROBE_CACHE_MS = 60_000;

/** One cached value per key for ttlMs; concurrent callers share the in-flight promise so a burst spawns once. */
export function ttlCache<T>(ttlMs = PROBE_CACHE_MS, now: () => number = Date.now): (key: string, load: () => Promise<T>) => Promise<T> {
  const m = new Map<string, { at: number; p: Promise<T> }>();
  return (key, load) => {
    const hit = m.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.p;
    const p = load();
    m.set(key, { at: now(), p });
    p.catch(() => { if (m.get(key)?.p === p) m.delete(key); });
    return p;
  };
}
