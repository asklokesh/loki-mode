// GOALS: the Hub reads a long goal (a program, `loki start --program`) and acts on it.
// New file: no route file owns a program. routes/steer.ts owns a direction to one run, routes/control.ts a run's stop and resume. routes/index.ts lists registerPrograms.
//
// No second store: the program's own record (<folder>/.loki/milestones/<id>.json) is the only truth. Reading goes through the CLI's own `loki status --json`
// in each folder; nothing is written to the Hub's database but the audit row every action leaves.
//
// GET  /v1/programs                { read_at, fresh, programs: Goal[], skipped: [{ repo, why }] }: one goal per folder this machine knows, the one `loki status` names there.
//                                  A folder that is slow, fails or holds a damaged record is in skipped with its sentence; it never holds the others up.
// GET  /v1/programs/:id            that Goal, and on each part `run`: the Hub's own row for the part's run, or null. ?repo=<name> when two folders hold the same goal.
// POST /v1/programs/:id/steer      { text, repo? }: one direction. While the goal's driver is the only run in the folder: the inbox `loki steer` writes, read before the
//                                  next round (plan/record.ts takeSteer). Else the goal's record, where `loki answer` puts one: a single run would empty the inbox first.
// GET  /v1/programs/:id/plan       { program_id, text, lines, shown, waiting, how }: the plan a goal waits to build, and the words that change a line or say go (LOKI_PLAN_WAIT).
// POST /v1/programs/:id/plan       { repo?, change?, go? }: those words, written to the goal's record as `loki answer --text` writes them; 400 when they change nothing,
//                                  409 once the build has started.
// POST /v1/programs/:id/answer     { folder: { name, dir } } for a goal held on a repository's folder (one of the goal's repo_folders); or { run_id, text } or { run_id, decide: true }: a part's question, answered in the goal's record as `loki answer <run>` does. The
//                                  run's own answer route cannot do it: it leaves a file only `loki answer` in a single run's folder reads, and no part is resumed by hand.
// POST /v1/programs/:id/stop       { repo? }: marks the goal stopped in its record, as `loki stop` does. No process is signalled: the driver reads it before the next part.
// Starting and continuing a goal is POST /v1/start with program: true (routes/start.ts).
//
// Guards: registered on `act` only (a non-loopback bind never has these routes), the real loopback peer, same-origin for a browser (a plain GET here starts a
// process), JSON for the actions, and the owner's scope (auth.ts ROUTE_SCOPES declares them machine).
import { spawn } from "node:child_process";
import { closeSync, constants, existsSync, openSync, readdirSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { inArray } from "drizzle-orm";
import type { Context } from "hono";
import { openProgramRecords, setProgramFields } from "../../../../../loki-ts/src/commands/control.ts";
import { DECIDE_ANSWER } from "../../../../../loki-ts/src/engine10/events.ts";
import { recordProgramAnswer } from "../../../../../loki-ts/src/features/blocked_answer.ts";
import { goalLines, lineChanges } from "../../../../../loki-ts/src/plan/ledger.ts";
import { programRecordPath, programRunIds, type ProgramRecord } from "../../../../../loki-ts/src/plan/record.ts";
import { actIds } from "../../../../../loki-ts/src/ship/ledger.ts";
import { contractOf } from "../../../../../loki-ts/src/knowledge/change_order.ts";
import { PROGRAM_COMPOSITE_SCHEMA, programHolds, workspaceHold, type WorkspaceEvidence } from "../../../../../loki-ts/src/util/composite_seal.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { registeredCheckouts } from "../../../../../loki-ts/src/util/repo_record.ts";
import { liveRuns } from "../../../../../loki-ts/src/util/run_control.ts";
import { readIntentRevisions } from "../../../../../loki-ts/src/util/steer.ts";
import type { Db } from "../../db/migrate.ts";
import { localRepos, queueItems, runs } from "../../db/schema.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { audit } from "../audit.ts";
import { managedWorktree, ownCheckout } from "../repos.ts";
import { displayFor, parseRun } from "../runs.ts";
import { childEnv, registryRepos } from "../spawn.ts";
import { sameOrigin } from "./session_control.ts";
import { cleanSteerText, directiveHeader, hubSource, inboxState, STEER_BODY_MAX, writeDirective, type Clean } from "./steer.ts";
import { listRunners } from "./runners.ts";
import { originSlug } from "./workspace.ts";
import type { RouteCtx } from "./index.ts";

// STATUS_WAIT_MS is how long a page waits for a folder before it gets the answer from before, or a sentence that the folder is still being read.
// STATUS_KEEP_MS is how long the answer of a goal that is running or waiting is shared; STATUS_REST_MS is how old the answer of a goal at rest gets before it is asked again behind the page.
export const STATUS_TIMEOUT_MS = 25_000, STATUS_WAIT_MS = 6_000, STATUS_AT_ONCE = 4, STATUS_KEEP_MS = 5_000, STATUS_REST_MS = 600_000;
const ID = /^[0-9a-f]{16}$/, MAX_OUT = 16 * 1024 * 1024;
type Rec = Record<string, unknown>;
/** name: what the page shows and sends back as `repo`, different for every folder; own: the name the Hub has for the folder itself. */
export interface Checkout { dir: string; name: string; own: string }
/** What one folder answered: its goal (null: it has none), or the sentence saying why it could not be read. */
export type Answer = { program: Rec | null } | { why: string };

/** What every list needs of a goal: its id, the list it is on, and the words and places a search or a repository pick goes by. The route sends the rest of `loki status` too. */
export interface GoalView extends Rec { program_id: string; goal: string; bucket: GoalBucket; repo: string; origin: string | null; /** since when it waits for each thing (askedAt) */ asked_at?: Record<string, string> }
export type GoalBucket = "needs" | "running" | "delivered" | "history";
/** The one rule for which list a goal is on, by the same names as a piece of work (work.ts waitingOf). It waits on a person whether or not its process is still alive:
 *  an open question of a part or about the goal, a line Loki wants to leave out, a hold (sign-in, credit, the spending cap), an answer it waits for, or a plan it shows before it builds (while its process counts the time). A usage limit is the provider's wait, so the goal is still running.
 *  Finished is Delivered; stopped is History. */
export function goalBucket(g: { state?: unknown; wanted?: unknown; questions?: unknown; waiting_for?: unknown; plan_waits?: unknown; ledger?: unknown }): GoalBucket {
  const asks = (g.ledger as { asks?: { open?: unknown } } | null | undefined)?.asks?.open, asked = Array.isArray(asks) && asks.some((a: { kind?: unknown } | null) => a?.kind === "question" || a?.kind === "drop");
  const why = (g.waiting_for as { reason?: unknown } | null | undefined)?.reason;
  if (g.state === "finished") return "delivered";
  if (g.wanted === "stopped") return "history";
  if ((Array.isArray(g.questions) && g.questions.length > 0) || asked || g.wanted === "held" || why === "login" || why === "an answer") return "needs";
  return g.state === "stopped" ? "history" : g.plan_waits === true ? "needs" : "running";
}
/** Who gave the words, as the goal's record keeps it: what they agree to leave out is read back as agreed by them. */
const inHub = (): string => { const who = actorLabel(); return `${who.startsWith("service:") ? "a person" : who === "owner" ? "the owner" : who} in the Loki Hub`; };
/** The build has started: some part has an attempt, a run or a result, so a line can no longer be changed before it. */
const built = (rec: ProgramRecord): boolean => (rec.waves ?? []).some((w) => Object.values(w.parts ?? {}).some((x) => !!x.attempt || !!x.run_id || x.state === "started" || x.state === "done"));
/** The plan was shown and waits for a person, and nobody's go was read yet (reading it answers the plan's own ask, plan/ledger.ts applyAnswers): the one rule for the goal's page, Needs you, Work and Montrics. */
const planWaits = (rec: ProgramRecord): boolean => !!rec.plan?.shown?.waits && !built(rec) && !rec.asks?.findLast((q) => q.kind === "plan")?.answered && rec.wanted !== "stopped" && rec.complete !== true;
/** Since when each thing the goal asks waits: its open asks by their id, the newest open hold as "hold", and the plan it showed as "plan". What the record gives no time for is not in it. */
const askedAt = (rec: ProgramRecord): Record<string, string> => ({
  ...Object.fromEntries((rec.asks ?? []).filter((q) => !q.answered && q.at).flatMap((q) => [[q.id, q.at], ...(q.kind === "hold" || q.kind === "repository" ? [["hold", q.at]] : [])])),
  ...(rec.plan?.shown?.at ? { plan: rec.plan.shown.at } : {}),
});
/** A goal is in a repository (owner/name, or a folder's name) by its folder's origin, else by the folder's own name. */
export function goalInRepo(g: Pick<GoalView, "repo" | "origin">, repo: string): boolean {
  const r = repo.toLowerCase(), o = (g.origin ?? "").toLowerCase(), n = g.repo.toLowerCase();
  return n === r || (o ? o === r || o.endsWith(`/${r}`) : n.endsWith(`/${r}`) || r.endsWith(`/${n}`));
}
/** The goal a change is a part of: every part run of a goal carries the change id program-<the goal's id>. Null for any other change. */
export const goalOfChange = (changeId: string | null | undefined): string | null => /^program-([0-9a-f]{16})$/.exec(changeId ?? "")?.[1] ?? null;

/** Every folder on this machine that may hold a goal. */
export const goalCheckouts = (db: Db, repoDir: string): Checkout[] => checkoutsWith(db, repoDir, "milestones");
/** Every folder this Hub knows on this machine, by its real path, each once. */
function knownFolders(db: Db, repoDir: string): { dir: string; own: string }[] {
  const out = new Map<string, { dir: string; own: string }>();
  const add = (p: string, name?: string): void => { try { const dir = realpathSync(p); if (!out.has(dir) && statSync(dir).isDirectory()) out.set(dir, { dir, own: name ?? basename(dir) }); } catch { /* moved or deleted */ } };
  for (const r of db.select({ p: localRepos.realpath, n: localRepos.name }).from(localRepos).all()) add(r.p, r.n);
  for (const p of [repoDir, ...registryRepos(), ...registeredCheckouts()]) add(p);
  return [...out.values()];
}
/** The known folders a goal may be given for the repository it asks about: the folder's own name, its origin's owner/name or name is the asked one.
 *  Never the goal's own folder (`own`), a worktree or a folder that is no checkout: the goal would refuse it and ask again. */
export function foldersNamed(db: Db, repoDir: string, name: string, own: string): string[] {
  const want = name.toLowerCase();
  let home = own; try { home = realpathSync(own); } catch { /* the goal's folder moved */ }
  return knownFolders(db, repoDir).map((c) => c.dir).filter((dir) => {
    if (dir === home || managedWorktree(dir) || !ownCheckout(dir) || dir.includes("\n")) return false;
    const slug = originSlug(dir)?.toLowerCase() ?? "";
    return [basename(dir).toLowerCase(), slug, slug.slice(slug.indexOf("/") + 1)].includes(want);
  }).sort();
}
/** The repository a held goal asks about, from the words `loki status` sets; null when they name none. */
const askedRepo = (held: unknown): string | null => (typeof held === "string" ? / names the repository "([^"\s]+)"/.exec(held)?.[1] ?? null : null);
/** Every folder on this machine whose .loki folder has this part: the ones this Hub discovered, the registered projects, and every folder a `loki start` ran in
 *  (so a new clone is found before the Hub is restarted). Existing folders only, each once; Loki's own worktrees hold parts of work, never the whole. */
export function checkoutsWith(db: Db, repoDir: string, part: "milestones" | "transform"): Checkout[] {
  const all = knownFolders(db, repoDir).filter((c) => existsSync(join(c.dir, ".loki", part)) && !managedWorktree(c.dir)), tail = (dir: string, n: number): string => dir.split("/").slice(-n).join("/");
  const named = all.map((c) => { // two folders called good are shown as x/good and y/good, with as many folders above as it takes to tell them apart
    const same = all.filter((o) => o.own === c.own); let n = 2;
    while (same.length > 1 && n < 64 && new Set(same.map((o) => tail(o.dir, n))).size < same.length) n++;
    return { ...c, name: same.length > 1 ? tail(c.dir, n) : c.own };
  });
  return named.sort((a, b) => a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir));
}
/** The folders a person means by `repo`: the name the list shows, else the folder's own name or the end of its path (a name grows when a namesake appears). */
const calledBy = <T extends Checkout>(at: T[], repo: string): T[] => { const exact = at.filter((c) => c.name === repo); return exact.length ? exact : at.filter((c) => c.own === repo || c.dir.endsWith(`/${repo}`)); };
/** A goal's record: its fields, null when the file is not there or is not a goal's, "damaged" when it is there and cannot be read. */
function readRecord(path: string): Rec | "damaged" | null {
  let text: string; try { text = readFileSync(path, "utf8"); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : "damaged"; }
  try { const r = JSON.parse(text) as Rec | null; return r && Array.isArray(r.waves) && Array.isArray(r.acceptance) && typeof r.goal === "string" ? r : null; } catch { return "damaged"; }
}
/** The sentence for a folder's records that cannot be read, or null. `loki status` passes over such a file without a word. */
function damagedIn(dir: string): string | null {
  let names: string[] = []; try { names = readdirSync(join(dir, ".loki", "milestones")); } catch { return null; }
  const bad = names.filter((n) => /^[0-9a-f]{16}\.json$/.test(n) && readRecord(join(dir, ".loki", "milestones", n)) === "damaged").sort().map((n) => `.loki/milestones/${n}`);
  return !bad.length ? null : bad.length === 1 ? `The record of a goal in this folder is damaged and cannot be read (${bad[0]}).` : `The records of ${bad.length} goals in this folder are damaged and cannot be read (${bad.join(", ")}).`;
}
/** The one folder named `repo` whose record is for this goal, so a continued goal starts where it was even when two folders share a name; else null. */
export function goalFolder(db: Db, repoDir: string, repo: string, goal: string): string | null {
  const hits = calledBy(goalCheckouts(db, repoDir).filter((c) => existsSync(programRecordPath(c.dir, goal))), repo);
  return hits.length === 1 ? hits[0]!.dir : null;
}

/** The line of a failed command that says what went wrong: the last one that names an error or that Loki wrote, else the last one left once Bun's banner,
 *  the stack and the source lines it prints around an error are taken out; null when nothing is left. */
function reasonIn(err: string): string | null {
  const left = redactSecrets(err.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")).split("\n").map((l) => l.trim()).filter((l) => l && !/^(?:Bun v\d|at |\d+ \||\^+$)/.test(l));
  return (left.findLast((l) => /^(?:\w*error|loki)\b/i.test(l)) ?? left.at(-1))?.replace(/^error: /, "").slice(0, 300) ?? null;
}

/** `loki status --json` in one folder: fixed argv, no shell, no Hub secrets. Never rejects; what went wrong is a sentence for a person. */
export function askStatus(bin: string, dir: string, timeoutMs = STATUS_TIMEOUT_MS): Promise<Answer> {
  return new Promise((resolve) => {
    let out = "", err = "", done = false, timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (a: Answer): void => { if (!done) { done = true; clearTimeout(timer); resolve(a); } };
    const env = { ...childEnv(), LOKI_CONTROL: "0", LOKI_TELEMETRY_DISABLED: "true" }; // it need not look for this Hub, and nobody ran a command: a page that reads is not usage
    for (const k of ["LOKI_DIR", "LOKI_E10_REPO_DIR"]) delete (env as NodeJS.ProcessEnv)[k]; // a Hub started inside a run would otherwise answer every folder with that run's
    let child: ReturnType<typeof spawn>;
    try { child = spawn(bin, ["status", "--json"], { cwd: dir, env, shell: false, stdio: ["ignore", "pipe", "pipe"] }); } catch { return finish({ why: "The loki command could not be run there." }); }
    timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } finish({ why: `Loki did not answer there within ${Math.round(timeoutMs / 1000)} seconds. Run loki status in that folder to see why.` }); }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => { if (out.length < MAX_OUT) out += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { err = (err + d.toString("utf8")).slice(-4000); });
    child.on("error", () => finish({ why: "The loki command could not be run there." }));
    child.on("close", (code) => {
      try {
        const j = JSON.parse(out.split("\n").findLast((l) => l.startsWith("{")) ?? "") as Rec, p = j.program as Rec | undefined;
        return finish({ program: p && typeof p === "object" && typeof p.program_id === "string" && ID.test(p.program_id) && typeof p.goal === "string" ? p : null });
      } catch { /* said below */ }
      const said = reasonIn(err);
      finish({ why: code ? `Loki could not read that folder${said ? `: ${said}` : ". Run loki status there to see why."}` : "Loki's answer there could not be read. Run loki status in that folder to see why." });
    });
  });
}

/** What `loki status` reads of a folder's goals, as one string that differs when any of it did: every file beside the records, whether each open goal's driver
 *  is alive, and the events and receipt of every part's run (a part that started and has no run id yet may be any run there). Reads and stats only. */
export function goalStamp(dir: string): string {
  const box = join(dir, ".loki", "milestones"), out: string[] = [];
  const mark = (p: string): void => { try { const s = statSync(p); out.push(`${p}:${s.ino}:${s.size}:${s.mtimeMs}`); } catch { out.push(`${p}:-`); } };
  const names = (p: string): string[] => { try { return readdirSync(p).sort(); } catch { return []; } };
  for (const n of names(box)) {
    mark(join(box, n));
    const rec = /^[0-9a-f]{16}\.json$/.test(n) ? readRecord(join(box, n)) as ProgramRecord | "damaged" | null : null;
    if (!rec || rec === "damaged") continue;
    try {
      const by = rec.opened_by;
      if (!rec.complete && by?.host === hostname() && by.pid > 1) { let up = true; try { process.kill(by.pid, 0); } catch (e) { up = (e as NodeJS.ErrnoException).code === "EPERM"; } out.push(`${by.pid}:${up}`); }
      for (const x of rec.waves.flatMap((w) => Object.values(w.parts ?? {}))) {
        const root = join(x.worktree || dir, ".loki", "runs");
        for (const r of x.run_id ? [x.run_id] : x.state === "started" ? names(root) : []) { mark(join(root, r, "events.jsonl")); mark(join(root, r, "receipt.json")); }
        if (x.result?.receipt) mark(resolve(dir, x.result.receipt));
      }
    } catch { /* a record of another shape: its own file is in the stamp */ }
  }
  return out.join("\n");
}
/** Nothing works on this folder's goal: there is none, or it is finished or stopped and its driver is gone. Only a file that changes can change such an answer. */
const atRest = (a: Answer | null | undefined): boolean => !!a && "program" in a && (a.program === null || ((a.program.state === "finished" || a.program.state === "stopped") && (a.program.opened_by as { alive?: unknown } | undefined)?.alive !== true));

/** One reader per Hub: at most STATUS_AT_ONCE folders are asked at a time however many pages are open, and a question on its way is shared. An answer is kept
 *  while the folder's stamp is the same: STATUS_KEEP_MS for a goal that runs or waits and for a folder that could not be read; for a goal at rest until
 *  STATUS_REST_MS, and then the page still gets it at once and the folder is asked behind it. A changed stamp is always asked again and waited for. A page
 *  waits at most waitMs: then it gets the folder's answer from before (read_at says when that was), or null when there is none yet, and the question goes on
 *  for the next page. ask never rejects. forget() is called after an action, so the next page sees its effect.
 *  atOnce (the list): an earlier answer is given without waiting, whatever its age; unless it was read less than STATUS_KEEP_MS ago and the stamp is the same it says
 *  fresh: false and one read goes on behind it, never a second while one is on its way. */
type Dated = Answer & { read_at: string; fresh?: boolean };
export function statusReader(ask: (dir: string) => Promise<Answer>, now: () => number = Date.now, waitMs = STATUS_WAIT_MS, stamp: (dir: string) => string = goalStamp): { read: (dir: string, atOnce?: boolean) => Promise<Dated | null>; forget: (dir: string) => void } {
  /** behind: asked only because a goal at rest was asked long ago, so no page waits for it. */
  type Asked = { p: Promise<Dated>; at: number | null; got: Dated | null; stamp: string; behind: boolean };
  const kept = new Map<string, Asked>(), waiting: (() => void)[] = [];
  let active = 0;
  const turn = async (dir: string): Promise<Answer> => {
    if (active >= STATUS_AT_ONCE) await new Promise<void>((go) => waiting.push(go)); else active++; // a finished one hands its place to the next in line
    try { return await ask(dir); } finally { const next = waiting.shift(); if (next) next(); else active--; }
  };
  /** An answer that came is old when its folder changed, its time is up, or the clock was set back behind it. */
  const old = (e: Asked, same: boolean): boolean => { const age = now() - e.at!; return !same || age < 0 || age >= (atRest(e.got) ? STATUS_REST_MS : STATUS_KEEP_MS); };
  return {
    read: async (dir, atOnce = false) => {
      const seen = stamp(dir); // taken before the question, so a change while Loki answers is seen by the next page
      let e = kept.get(dir); const same = e?.stamp === seen;
      const again = (): Asked => {
        const mine: Asked = { at: null, got: e?.got ?? null, stamp: seen, behind: same && atRest(e?.got), p: turn(dir).then((a) => { mine.at = now(); return (mine.got = { ...a, read_at: new Date().toISOString() }); }) };
        kept.set(dir, mine);
        return mine;
      };
      if (atOnce && e?.got) {
        const age = e.at === null ? null : now() - e.at, fresh = same && age !== null && age >= 0 && age < STATUS_KEEP_MS;
        if (!fresh && age !== null) again();
        return { ...e.got, fresh };
      }
      if (!e || (e.at === null ? e.behind && !same : old(e, same))) e = again();
      if (e.behind && e.got) return e.got;
      let timer: ReturnType<typeof setTimeout> | undefined; const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), waitMs); });
      try { return (await Promise.race([e.p, late])) ?? e.got; } finally { clearTimeout(timer); }
    },
    forget: (dir) => { kept.delete(dir); },
  };
}

/** The Hub's rows for a goal's part runs, by run id (a row of this goal's own change first). */
function partRuns(db: Db, ids: string[], changeId: string): Map<string, Rec> {
  const out = new Map<string, Rec>();
  if (!ids.length) return out;
  const rows = db.select().from(runs).where(inArray(runs.runId, ids)).all().sort((a, b) => Number(b.changeId === changeId) - Number(a.changeId === changeId));
  for (const row of rows) {
    if (out.has(row.runId)) continue;
    const r = parseRun(row);
    out.set(row.runId, { source_id: r.source_id, run_id: r.run_id, label: displayFor(db, r.source_id, r.run_id, r.effective_verdict).display_label, lowered: r.lowered, status: r.status, cost_usd: r.cost_usd, pr_url: r.pr_url, link: `#run/${encodeURIComponent(r.source_id)}/${encodeURIComponent(r.run_id)}` });
  }
  return out;
}

/** Where one part runs, in a sentence; waits: a person has something to do for it. */
export interface PartWhere { say: string; waits: boolean; no_runner?: true }
/** Read from the queue's own rows and the runners the Hub knows, held to the caller's organisation. Nothing is written. */
export function partWheres(db: Db, sqlite: RouteCtx["sqlite"], g: Rec, parts: Rec[]): (PartWhere | null)[] {
  const actor = currentActor(), orgId = actor && actor.kind !== "owner" ? actor.orgId : null;
  const itemOf = (p: Rec): string | null => { const item = (p.remote as { item?: unknown } | undefined)?.item; return typeof item === "string" ? item : null; };
  const ids = parts.flatMap((p) => itemOf(p) ?? []), hub = typeof g.remote_hub === "string" ? g.remote_hub : null, dead = (g.opened_by as { alive?: unknown } | undefined)?.alive === false;
  const rows = new Map((ids.length ? db.select().from(queueItems).where(inArray(queueItems.id, ids)).all() : []).filter((r) => orgId === null || r.orgId === orgId).map((r) => [r.id, r]));
  const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return "address not readable"; } };
  return parts.map((p): PartWhere | null => {
    const state = String(p.state), say = (words: string, waits = false): PartWhere => ({ say: words, waits });
    if (state === "done" || state === "superseded" || state === "lost") return null;
    if (!p.remote || !hub) return state === "running" && !dead ? say("Runs on this computer.") : null;
    const item = itemOf(p); if (!item) return null;
    const r = rows.get(item); if (!r) return say(`Its item is in the queue of another Hub (${hostOf(hub)}).`);
    const repo = r.repo ?? "this repository";
    if (r.state === "leased") {
      const owner = r.leaseOwner ?? "", host = /^([^:]+):\d+:loki-queue-/.exec(owner)?.[1] ?? (owner && !owner.includes(":") ? owner : null);
      return say(host ? `Runs on ${redactSecrets(host)}.` : `Runs on a runner that holds ${repo}.`);
    }
    if (r.state !== "queued") return state === "running" ? say("Came back from its runner. This computer checks and merges it.") : null; // a held part was already checked here
    if (r.heldReason) return say(`Waits for you on the Hub: ${redactSecrets(r.heldReason)}`, true);
    if (sqlite && r.repo && !listRunners(sqlite, db, { orgId, filter: { repo: r.repo, state: "live", kind: "queue" } }).runners.length) return { say: `No live runner has worked on ${repo} yet. If none holds it, start one there with loki queue work.`, waits: true, no_runner: true };
    return say(`Waits in the queue for a runner that holds ${repo}.`);
  });
}

const STILL = "Still reading this folder. It shows here when Loki answers.";
const NOT_HERE = "This goal is not on this machine. Its folder may have been moved or removed, or it was started on another machine.";
type Found = Checkout & { path: string; rec: Rec; complete: boolean };

/** Give the UI only a known service and its role in the rollout. The script,
 * assertion text, checkout names and output remain in the signed local record. */
export function workspaceObservations(w: WorkspaceEvidence) {
  const byKey = new Map(w.members.map((m) => [m.key, m]));
  return w.observations.map(({ phase, step, without, exit, result, commits }) => {
    const retirement = step ? contractOf(step) : null;
    const member = step && (phase === "forward" || phase === "reverse") ? byKey.get(retirement ?? step) : null;
    return { phase, without, exit, result, commits: Object.fromEntries(w.members.map(({ id }) => [id, commits[id]])),
      ...(member ? { service: member.id, change: retirement ? "retire" : member.expanded ? "expand" : "update" } : {}) };
  });
}

/** Only a goal's detail reads the signed workspace statement. Do not send the JWT, local paths, raw logs or a runner's unsigned copy of the observations. */
async function workspaceChecks(f: Found, id: string) {
  const saved = f.rec.workspace as ProgramRecord["workspace"];
  if (!saved) return undefined;
  const file = join(f.dir, ".loki", "milestones", `${id}.composite`, "composite.json");
  const missing = (held: string) => ({ checked: false, held });
  if (!existsSync(file)) return missing("No signed workspace record is available yet.");
  try {
    if (realpathSync(file) !== file || statSync(file).size > MAX_OUT) return missing("The workspace record cannot be read safely.");
    const { readProgramBuilds } = await import("../../../../../loki-ts/src/ship/program_deploy.ts");
    const { statement: c, refused, currentButHeld } = await readProgramBuilds(f.dir, { program: id }, process.env);
    if (!c) return missing("The signed workspace record or one of its receipts could not be confirmed.");
    if (refused.length && !currentButHeld) return missing("The signed record does not match the current workspace, goal or checkout.");
    if (c.schema !== PROGRAM_COMPOSITE_SCHEMA || (c.run_id !== id && c.run_id !== `prog-${id}`) || !f.rec.spec_sha256 || c.goal_sha256 !== f.rec.spec_sha256 ||
        !c.workspace || c.workspace.name !== saved.name || c.workspace.revision !== saved.revision) return missing("The workspace record does not match this goal and configuration.");
    const w = c.workspace;
    const ids = new Map([[".", saved.home], ...Object.entries(saved.members)] as [string, string][]);
    if (ids.size !== w.members.length || w.members.some((m) => ids.get(m.key) !== m.id)) return missing("The repositories in the signed workspace record have changed.");
    const held = workspaceHold(w) ?? programHolds(c)[0] ?? (c.verdict !== "VERIFIED" ? "The goal has not been proven." : null);
    const members = w.members.map(({ id, base, head, expanded }) => ({ id, base, head, expanded }));
    return { checked: true, name: w.name, held: held ? redactSecrets(held).slice(0, 300) : null, members,
      observations: workspaceObservations(w), ...(w.compatibility ? { steps: c.steps.length } : {}) };
  } catch { return missing("The workspace record could not be checked."); }
}
type Fail = { status: 404 | 409; code: string; error: string };
/** The goal's record, found by its id in the folders this machine knows. The same goal text in two folders is two goals with one id: say which, never guess. */
function locate(db: Db, repoDir: string, id: string, repo?: string): Found | Fail {
  const hits: Found[] = [], bad: Checkout[] = [];
  if (ID.test(id)) for (const c of goalCheckouts(db, repoDir)) {
    const path = join(c.dir, ".loki", "milestones", `${id}.json`), rec = readRecord(path);
    if (rec === "damaged") bad.push(c); else if (rec) hits.push({ ...c, path, rec, complete: rec.complete === true });
  }
  const of = repo ? calledBy(hits, repo) : hits, broken = (repo ? calledBy(bad, repo) : bad)[0];
  if (of.length === 1) return of[0]!;
  if (!of.length && broken) return { status: 409, code: "goal_damaged", error: `The record of this goal in ${broken.name} is damaged and cannot be read. It is the file .loki/milestones/${id}.json in that folder.` };
  if (!of.length) return { status: 404, code: "goal_not_found", error: NOT_HERE };
  return { status: 409, code: "goal_in_two_folders", error: `This goal is in ${of.length} folders on this machine (${of.map((h) => h.name).join(", ")}). Open the one you mean from the list.` };
}
/** A goal in its own words, by its id, from the first folder of this machine that keeps its record; null for an id no folder here knows. For the owner's pages that name a goal: the words are of this machine. */
export function goalWords(db: Db, repoDir: string): (id: string) => string | null {
  let at: Checkout[] | null = null; const had = new Map<string, string | null>();
  return (id) => {
    if (!ID.test(id)) return null;
    if (!had.has(id)) had.set(id, (at ??= goalCheckouts(db, repoDir)).map((c) => readRecord(join(c.dir, ".loki", "milestones", `${id}.json`))).map((r) => (r && r !== "damaged" && typeof r.goal === "string" ? r.goal : null)).find((g) => !!g) ?? null);
    return had.get(id)!;
  };
}
/** Why a message or an answer would not reach this goal now, or null. Both are read by the goal that goes on in the folder, so it must be this one. */
function unheard(f: Found, id: string, what: "message" | "answer"): { code: string; error: string } | null {
  if (f.complete) return { code: "goal_finished", error: `This goal is finished, so nothing would read your ${what}. Start a new goal for what is left.` };
  if (f.rec.wanted === "stopped") return { code: "goal_stopped", error: `This goal is stopped, so nothing would read your ${what}. Continue the goal first, then send it.` };
  const next = openProgramRecords(f.dir).find((p) => p.rec.wanted !== "stopped");
  return next && basename(next.path) === `${id}.json` ? null : { code: "goal_not_current", error: `A newer goal is open in ${f.name}, and it would read your ${what} instead of this one. Finish or stop that one first.` };
}

/** One direction into the goal's inbox, as `loki steer` adds one: the first makes the file, a later one is added under it, and all are read together before
 *  the next round. It is addressed to the goal's driver, so a single run never takes it as its own. */
function tellGoal(dir: string, id: string, clean: Extract<Clean, { ok: true }>, actor: string, source: string): { ok: true; rev: number | null } | { ok: false; status: 409 | 500; code: string; error: string } {
  const lokiDir = join(dir, ".loki"), box = join(lokiDir, "HUMAN_INPUT.md");
  for (let i = 0; i < 5; i++) {
    const now = inboxState(lokiDir);
    if (now.kind === "other") return { ok: false, status: 409, code: "inbox_unusable", error: `Loki's message file there (.loki/HUMAN_INPUT.md) is ${now.why}. Remove it, then send your message again.` };
    if (now.kind === "absent") {
      const w = writeDirective(lokiDir, clean.body, actor, source);
      if (w.ok) return { ok: true, rev: w.rev };
      if (w.code !== "direction_pending") return { ok: false, status: w.code === "write_failed" ? 500 : 409, code: w.code, error: "Your message could not be written in that folder, so nothing was sent." };
      continue; // someone else's direction landed first: add this one under it
    }
    if (now.shas.includes(clean.sha256)) return { ok: true, rev: null }; // the same words are already waiting (a double click)
    const rev = readIntentRevisions(dir).length + now.sources.length + 1;
    let fd = -1;
    try { fd = openSync(box, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW); writeSync(fd, `${directiveHeader(rev, new Date(), actor, source)}\n${clean.body}\n\n`); return { ok: true, rev }; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, status: 500, code: "write_failed", error: "Your message could not be written in that folder, so nothing was sent." };
    } finally { if (fd >= 0) closeSync(fd); } // ENOENT: Loki took the file just now; try again as the first direction
  }
  return { ok: false, status: 409, code: "inbox_busy", error: "Loki is reading its messages right now. Send yours again in a moment." };
}

export function registerPrograms(ctx: RouteCtx): void {
  const { act, db, repoDir } = ctx, status = statusReader((dir) => askStatus(ctx.startBin ?? "loki", dir));
  const FAR = { error: "Goals are read from the folders on the machine that serves the Hub, so open the Hub there.", code: "loopback_only" }, ORIGIN = { error: "origin not allowed", code: "origin_not_allowed" };
  const refuse = (c: Context): Response | null => (!ctx.peerIsLoopback(c) ? c.json(FAR, 403) : sameOrigin(c) ? null : c.json(ORIGIN, 403));
  /** The status object as it came, with the folder's name, the goal's change id, and what its record says it should be doing and why it stopped. */
  const goalOf = (c: Checkout, p: Rec): GoalView => {
    let rec: Rec = {}; try { rec = JSON.parse(readFileSync(join(c.dir, ".loki", "milestones", `${String(p.program_id)}.json`), "utf8")) as Rec; } catch { /* only the status is known */ }
    const g = { wanted: rec.wanted ?? null, stop_reason: rec.stop_reason ?? null, plan_waits: planWaits(rec as unknown as ProgramRecord), plan_until: (rec as unknown as ProgramRecord).plan?.shown?.until ?? null, asked_at: askedAt(rec as unknown as ProgramRecord), ...p };
    const asked = askedRepo(p.held), repo_folders = asked ? { name: asked, folders: foldersNamed(db, repoDir, asked, c.dir) } : null;
    return { ...g, repo_folders, program_id: String(p.program_id), goal: String(p.goal), bucket: goalBucket(g), repo: c.name, origin: originSlug(c.dir), change_id: `program-${String(p.program_id)}` };
  };

  act.get("/v1/programs", async (c) => {
    const no = refuse(c); if (no) return no;
    const programs: GoalView[] = [], skipped: { repo: string; why: string }[] = [], at = goalCheckouts(db, repoDir), got = await Promise.all(at.map((x) => status.read(x.dir, true)));
    at.forEach((x, i) => {
      const a = got[i]!, why = [a === null ? STILL : "why" in a ? a.why : null, damagedIn(x.dir)].filter(Boolean).join(" ");
      if (a && "program" in a && a.program) programs.push({ ...goalOf(x, a.program), read_at: a.read_at });
      if (why) skipped.push({ repo: x.name, why });
    });
    if (ctx.goals) ctx.goals.rows = programs; // the work list and its counts stand a goal's row for its parts from here on
    const kept = got.flatMap((a) => (a?.fresh === false ? [a.read_at] : [])).sort(); // answers from before: read_at is then the oldest of them
    return c.json({ read_at: kept[0] ?? new Date().toISOString(), fresh: !kept.length, programs, skipped });
  });

  act.get("/v1/programs/:id", async (c) => {
    const no = refuse(c); if (no) return no;
    const id = c.req.param("id") ?? "", f = locate(db, repoDir, id, c.req.query("repo"));
    if ("error" in f) return c.json({ error: f.error, code: f.code }, f.status);
    const a = await status.read(f.dir);
    if (a === null) return c.json({ error: "Loki is still reading this goal's folder. It shows here when Loki answers.", code: "status_slow" }, 503);
    if ("why" in a) return c.json({ error: a.why, code: "status_failed" }, 502);
    if (a.program?.program_id !== id && !f.complete && f.rec.wanted === "stopped") return c.json({ error: `This goal is stopped${typeof f.rec.stop_reason === "string" && f.rec.stop_reason ? ` (${f.rec.stop_reason})` : ""}. Start it again from New work with the same words, as a long goal, and it goes on from where it was.`, code: "goal_stopped" }, 409);
    if (a.program?.program_id !== id) return c.json({ error: `Loki shows one goal for each folder, and in ${f.name} that is not this one any more. Its record is kept there in .loki/milestones/${id}.json.`, code: "goal_not_current" }, 404);
    const g = goalOf(f, a.program), parts = Array.isArray(g.parts) ? g.parts as Rec[] : [], by = partRuns(db, parts.flatMap((p) => (typeof p.run_id === "string" ? [p.run_id] : [])), String(g.change_id));
    const where = partWheres(db, ctx.sqlite, g, parts);
    ctx.prs?.also?.((Array.isArray(g.repos) ? g.repos as Rec[] : []).flatMap((r) => (typeof r.pull_request === "string" ? [r.pull_request] : []))); // no run names these, and the page says whose turn it is from their state
    return c.json({ ...g, workspace_checks: await workspaceChecks(f, id), read_at: a.read_at, parts: parts.map((p, i) => ({ ...p, where: where[i] ?? null, run: (typeof p.run_id === "string" ? by.get(p.run_id) : undefined) ?? null })) });
  });

  type Acting = { c: Context; id: string; f: Found; body: Rec; done: (status: number, result: string, body: Rec, detail?: string) => Response };
  const action = (kind: "steer" | "answer" | "stop" | "plan", run: (a: Acting) => Promise<Response> | Response): void => {
    act.post(`/v1/programs/:id/${kind}`, async (c) => {
      const id = c.req.param("id") ?? "";
      const done: Acting["done"] = (st, result, body, detail) => { audit(db, { kind: `goal.${kind}`, target: `program-${id}`.slice(0, 300), result, detail: detail ?? (typeof body.code === "string" ? body.code : undefined) }); return c.json(body, st as 200); };
      if (!ctx.peerIsLoopback(c)) return done(403, "refused", FAR);
      if (!ctx.local(c)) return done(403, "refused", { error: "loopback JSON requests only", code: "loopback_only" });
      if (!sameOrigin(c)) return done(403, "refused", ORIGIN);
      const text = await c.req.text();
      if (text.length > STEER_BODY_MAX) return done(413, "refused", { error: "That is too long to send.", code: "body_too_large" });
      let body: Rec; try { body = (text.trim() ? JSON.parse(text) : {}) as Rec; if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error(); } catch { return done(400, "refused", { error: "the body must be a JSON object", code: "invalid_json" }); }
      const f = locate(db, repoDir, id, typeof body.repo === "string" && body.repo ? body.repo : undefined);
      if ("error" in f) return done(f.status, "refused", { error: f.error, code: f.code });
      return run({ c, id, f, body, done });
    });
  };
  const driving = (f: Found, id: string): boolean => liveRuns(join(f.dir, ".loki", "runs")).some((r) => r.id === `prog-${id}`);
  const IDLE = (what: "message" | "answer"): string => `Nothing is working on this goal now. Continue the goal, and it reads your ${what} before the next round of parts.`;

  action("steer", async ({ id, f, body, done }) => {
    const clean = cleanSteerText(body.text);
    if (!clean.ok) return done(clean.status, "refused", { error: clean.code === "text_too_long" ? "Your message is over 2000 characters, so nothing was sent. Shorten it and send it again." : "Write something first.", code: clean.code });
    const no = unheard(f, id, "message"); if (no) return done(409, "refused", no);
    // the inbox belongs to whichever run reads it first, so it is used only while that can be nobody but the goal's driver
    const live = liveRuns(join(f.dir, ".loki", "runs")), drives = live.some((r) => r.id === `prog-${id}`);
    let rev: number | null = null, same = false;
    if (drives && live.length === 1) {
      const r = tellGoal(f.dir, id, clean, actorLabel(), hubSource(clean.sha256.slice(0, 16), `prog-${id}`));
      if (!r.ok) return done(r.status, r.status === 500 ? "error" : "refused", { error: r.error, code: r.code });
      rev = r.rev; same = rev === null;
    } else {
      const source = inHub(), rec = f.rec as unknown as ProgramRecord;
      same = (Array.isArray(rec.answers) ? rec.answers : []).some((a) => a.source === source && a.text === clean.body && a.wave === rec.waves.length + 1); // the same words are already waiting (a double click)
      const r = same ? null : await recordProgramAnswer(f.dir, clean.body, source);
      if (typeof r === "string") return done(500, "error", { error: "Your message could not be written in the goal's record, so nothing was sent. Send it again.", code: "write_failed" }, r);
    }
    status.forget(f.dir);
    return done(same ? 200 : 202, same ? "deduped" : "ok", { ok: true, ...(same ? { deduped: true } : rev === null ? {} : { rev }), applies: drives ? "Read before the next round of parts." : IDLE("message") }, JSON.stringify({ sha256: clean.sha256, chars: clean.chars, rev, preview: redactSecrets(clean.text).slice(0, 200) }));
  });

  const PLAN_HOW = ["change L1: <new words>", "drop L1: <why>", "add line: <words>", "go"];

  act.get("/v1/programs/:id/plan", (c) => {
    const no = refuse(c); if (no) return no;
    const id = c.req.param("id") ?? "", f = locate(db, repoDir, id, c.req.query("repo"));
    if ("error" in f) return c.json({ error: f.error, code: f.code }, f.status);
    const rec = f.rec as unknown as ProgramRecord, shown = rec.plan?.shown ?? null;
    let text = ""; try { text = readFileSync(f.path.replace(/\.json$/, ".plan.md"), "utf8"); } catch { /* the plan is not shown yet */ }
    return c.json({ program_id: id, text, lines: goalLines(rec).map((l) => ({ id: l.id, text: l.text, state: l.state })), shown: shown ? { at: shown.at, on: shown.on, waits: shown.waits, until: shown.until ?? null } : null, waiting: planWaits(rec), how: PLAN_HOW });
  });

  action("plan", async ({ id, f, body, done }) => {
    const words = body.go === true ? "go" : typeof body.change === "string" ? body.change.trim() : "";
    const whose = actIds({}, { goal: id, work: `program-${id}`, run: `prog-${id}` }), ids = JSON.stringify({ ids: whose });
    if (!lineChanges(words).length) return done(400, "refused", { error: `Loki did not read a change in that. Write one of: ${PLAN_HOW.join(" | ")}`, code: "not_a_change" }, ids);
    if (built(f.rec as unknown as ProgramRecord)) return done(409, "refused", { error: "The build has started, so a line can no longer be changed before it. Use the message box: the next round reads it.", code: "plan_not_waiting" }, ids);
    const no = unheard(f, id, "answer"); if (no) return done(409, "refused", no, ids);
    const r = await recordProgramAnswer(f.dir, words, inHub());
    if (typeof r === "string") return done(500, "error", { error: "Your words could not be written in the goal's record, so nothing was sent. Send them again.", code: "write_failed" }, ids);
    status.forget(f.dir);
    return done(200, "ok", { ok: true, applies: driving(f, id) ? "Read within 5 seconds: a changed line makes Loki plan again and the time starts over, and go builds now." : IDLE("answer") }, JSON.stringify({ ids: whose, preview: redactSecrets(words).slice(0, 200) }));
  });

  action("answer", async ({ id, f, body, done }) => {
    const no = unheard(f, id, "answer"); if (no) return done(409, "refused", no);
    if (body.folder !== undefined) { // the folder of a repository the goal is held on: only one this Hub offers now, for the name the goal asks about now
      const { name, dir } = (body.folder ?? {}) as { name?: unknown; dir?: unknown };
      const asked = f.rec.wanted === "held" ? askedRepo(f.rec.stop_reason) : null;
      if (!asked || name !== asked || typeof dir !== "string" || !foldersNamed(db, repoDir, asked, f.dir).includes(dir)) return done(400, "refused", { error: "That folder is not one the Hub offers for this goal now. Reload the page to see the folders.", code: "folder_not_offered" });
      const text = `repo ${asked}: ${dir}`, source = inHub(), answers = (f.rec as unknown as ProgramRecord).answers;
      const same = Array.isArray(answers) && answers.at(-1)?.source === source && answers.at(-1)?.text === text;
      const r = same ? null : await recordProgramAnswer(f.dir, text, source);
      if (typeof r === "string") return done(500, "error", { error: "The folder could not be written in the goal's record, so nothing was sent. Send it again.", code: "write_failed" }, r);
      status.forget(f.dir);
      return done(200, same ? "deduped" : "ok", { ok: true, ...(same ? { deduped: true } : {}) }, JSON.stringify({ repository: asked, folder: redactSecrets(dir).slice(0, 200) }));
    }
    const run = typeof body.run_id === "string" ? body.run_id : "", rec = f.rec as unknown as ProgramRecord;
    const part = programRunIds(rec).has(run) ? rec.waves.flatMap((w) => Object.values(w.parts)).findLast((p) => p.run_id === run) : undefined;
    if (!part) return done(404, "refused", { error: "That question does not belong to this goal any more. Reload the page to see what is open.", code: "part_not_found" });
    const clean: Clean = body.decide === true ? { ok: true, text: DECIDE_ANSWER, body: "", sha256: "", chars: 0 } : cleanSteerText(body.text);
    if (!clean.ok) return done(clean.status, "refused", { error: clean.code === "text_too_long" ? "Your answer is over 2000 characters, so nothing was sent. Shorten it and send it again." : "Write an answer first.", code: clean.code });
    const source = `loki answer ${run} (part ${part.id})`, same = (Array.isArray(rec.answers) ? rec.answers : []).some((a) => a.source === source && a.text === clean.text);
    const r = same ? null : await recordProgramAnswer(f.dir, clean.text, source);
    if (typeof r === "string") return done(500, "error", { error: "Your answer could not be written in the goal's record, so nothing was sent. Send it again.", code: "write_failed" }, r);
    status.forget(f.dir);
    const applies = driving(f, id) ? "Read before the next round of parts. Other parts go on." : IDLE("answer");
    return done(200, same ? "deduped" : "ok", { ok: true, ...(same ? { deduped: true } : {}), part: part.id, applies }, JSON.stringify({ run, part: part.id, preview: redactSecrets(clean.text).slice(0, 200) }));
  });

  action("stop", ({ id, f, done }) => {
    if (f.complete) return done(409, "refused", { error: "This goal is finished, so there is nothing to stop.", code: "goal_finished" });
    // issues_run.ts runRound: the driver reads the stop when it is about to start another part, and ends the other parts then; with one part there is no other
    const busy = (f.rec as unknown as ProgramRecord).waves.flatMap((w) => Object.values(w.parts ?? {})).filter((p) => p.state === "started").length;
    const effect = driving(f, id) ? `No new part starts. ${busy > 1 ? "The parts that are running may finish their work first, or be stopped before they do." : "A part that is running now finishes its own work first."}` : "Nothing was working on this goal. It stays stopped until you continue it.";
    if (f.rec.wanted === "stopped") return done(200, "deduped", { ok: true, deduped: true, effect });
    if (!setProgramFields(f.path, f.rec.spec_sha256, { wanted: "stopped", stop_reason: "stopped by you in the Loki Hub" })) return done(500, "error", { error: "The goal's record could not be written, so it was not stopped. Try again.", code: "write_failed" });
    status.forget(f.dir);
    return done(200, "ok", { ok: true, effect });
  });
}
