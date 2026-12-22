// What a wide change needs from this Hub: starts, run rows, pull requests, undo, the reading rights of the person who asked, and the driver that goes on
// after a restart. New file: lines_keeper.ts starts recurring jobs and follows none of them.
import { realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { takesBack } from "../../../../loki-ts/src/commands/undo_apply.ts";
import { signedIn, type Who as Reader } from "../../../../loki-ts/src/knowledge/access.ts";
import { CodeIndex } from "../../../../loki-ts/src/knowledge/code_index.ts";
import { Knowledge } from "../../../../loki-ts/src/knowledge/knowledge.ts";
import { isKept } from "../../../../loki-ts/src/knowledge/pushes.ts";
import { INDEX_FILE, knowledgeDir, KnowledgeStore, LOCAL } from "../../../../loki-ts/src/knowledge/store.ts";
import { LOST_AFTER_MS } from "../../../../loki-ts/src/measures/defs.ts";
import { readEvents } from "../../../../loki-ts/src/engine10/events.ts";
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";
import { liveRun, stopOrderOf, stopRunNow } from "../../../../loki-ts/src/util/run_control.ts";
import { runOwnerAlive } from "../../../../loki-ts/src/util/run_pid.ts";
import { askModel, findRun, GONE, rememberStart, startOf } from "../../../../loki-ts/src/wide/local_deps.ts";
import { step } from "../../../../loki-ts/src/wide/machine.ts";
import { allRefs, appendEvent, changeIdOf, load, locked, save, type WideRef } from "../../../../loki-ts/src/wide/record.ts";
import { readScope } from "../../../../loki-ts/src/wide/scope.ts";
import { emitSpan } from "../../../../loki-ts/src/wide/trace.ts";
import { LOKI, type Followed, type RunStory, type Started, type UndoLine, type WideDeps, type WideEvent, type WideItem, type WideRecord } from "../../../../loki-ts/src/wide/types.ts";
import { holdsOf, ownerOrg, standingNow } from "../db/tenancy.ts";
import { getProvider } from "../db/people.ts";
import { memberships, runs } from "../db/schema.ts";
import { BATCH, runSource, sourceId } from "../shipper/ship.ts";
import { actorStore, HUB_SERVICE, actorLabel } from "./actor.ts";
import { audit } from "./audit.ts";
import { ingest } from "./ingest.ts";
import { effectiveVerdict } from "./integrity.ts";
import { rememberRepo, runFolderOf } from "./repos.ts";
import { resultLines } from "./result_lines.ts";
import { pausedRuns, pausedSay } from "./routes/work.ts";
import { startClash, startKeys } from "./routes/start.ts";
import type { RouteCtx } from "./routes/index.ts";
import { planStart, runCollect, spawnStart, spawnWatched, StartRequests } from "./spawn.ts";

/** Said where a start is asked for on a Hub that other machines reach: it starts nothing on its own machine. */
export const STARTS_ELSEWHERE = "This Hub starts no work on its own machine, so a change in many repositories cannot be run from it. Run it on the machine that holds the checkouts.";
export const UNDO_OFF = "Undo from the Hub is off on this machine.";
const LOST = "Loki has not heard from this run for a while. If it stopped on the machine that ran it, stop this change and ask again.";
/** How long a run is silent before its process is looked at: the Hub reads a run's lines some seconds after they are written. */
const QUIET_MS = 2 * 60_000;
const PAGE_MS = 5_000;
const DONE_EVERY_MS = 60_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const sqliteOf = (ctx: RouteCtx) => ctx.sqlite ?? ctx.db.$client;
const memo = <T>(ms: number, f: () => T): (() => T) => {
  let at = 0, v: T | undefined;
  return () => { const n = Date.now(); if (at === 0 || n - at >= ms) { v = f(); at = n; } return v as T; };
};

// ---- the knowledge layer, as the Hub's own routes open it (routes/knowledge.ts) ----
let open: { index: CodeIndex; file: number } | null = null;
/** The index file as it is now: the command line removes it with the last source and makes a new one with the next. */
function layerOf(store: KnowledgeStore): Knowledge {
  if (store.sources().length === 0) return new Knowledge(store, new CodeIndex(":memory:"));
  const dir = knowledgeDir();
  const file = statSync(join(dir, INDEX_FILE), { throwIfNoEntry: false })?.ino;
  if (open && open.file === file) return new Knowledge(store, open.index);
  open?.index.close();
  const index = new CodeIndex(dir);
  open = { index, file: statSync(join(dir, INDEX_FILE)).ino };
  return new Knowledge(store, index);
}

/** The knowledge layer and the reading rights of rec.asker as they are now, or the sentence of why it may not be read. The owner of the machine reads as
 *  themselves; a signed-in person only while they are still a member and the organisation still has a sign-in, held to what they are held to now. */
export function readerFor(ctx: RouteCtx, rec: Pick<WideRecord, "org" | "asker" | "asked_by">): { k: Knowledge; who: Reader } | { refused: string } {
  const sqlite = sqliteOf(ctx);
  try {
    if (rec.asker === null) {
      const store = new KnowledgeStore(sqlite, knowledgeDir(), ownerOrg(ctx.db) ?? "", undefined, () => rec.asked_by.id);
      return { k: layerOf(store), who: { asker: LOCAL, label: rec.asked_by.id } };
    }
    if (ctx.act !== ctx.app && !ctx.tenancy) return { refused: "A Hub that other machines reach reads repositories only with organisations switched on." };
    if (!rec.org) return { refused: "This change has no organisation, so there is nobody whose reading rights could be used." };
    const member = ctx.db.select({ role: memberships.role }).from(memberships).where(and(eq(memberships.orgId, rec.org), eq(memberships.userId, rec.asker))).get();
    if (!member) return { refused: `${rec.asked_by.id} is not in this organisation any more, so what they could read cannot be read for them. Stop this change, or ask again as somebody who is.` };
    if (!getProvider(ctx.db, rec.org)) return { refused: "Repositories are read for signed-in people only once the organisation has a sign-in set up." };
    const store = new KnowledgeStore(sqlite, knowledgeDir(), rec.org, undefined, () => rec.asked_by.id);
    const stand = standingNow(ctx.db, rec.org, rec.asker);
    return { k: layerOf(store), who: { asker: signedIn(rec.asker), label: rec.asked_by.id, holds: holdsOf(ctx.db, rec.org, rec.asker), repos: stand.repos } };
  } catch (e) {
    return { refused: `The repositories could not be read: ${(e as Error).message.slice(0, 200)}` };
  }
}

const realOf = (p: string): string | null => { try { return realpathSync(p); } catch { return null; } };

/** The checkout a run of this item may start in: read again from the knowledge source at the moment of the start, never from a request. Refused when the
 *  source is gone, is only a copy Loki keeps to read, or is not the folder the scope was read from. */
export function folderToStart(ctx: RouteCtx, rec: WideRecord, item: WideItem): { folder: string } | { refused: string } {
  const rd = readerFor(ctx, rec);
  if ("refused" in rd) return rd;
  const row = rd.k.store.source(item.source_id);
  if (!row) return { refused: `${item.repo} is not connected any more, so Loki cannot tell where its checkout is.` };
  if (row.kind !== "code") return { refused: `${item.repo} is not a code repository.` };
  if (isKept(row)) return { refused: `${item.repo} is only a copy Loki keeps to read, not a checkout to change. Run loki knowledge remove ${row.name}, then loki knowledge add <folder>.` };
  if (rd.who.repos && !rd.who.repos.includes(item.repo.toLowerCase())) return { refused: `${item.repo} is not one of the repositories ${rec.asked_by.id} may read.` };
  const at = realOf(row.location);
  if (!at) return { refused: `The folder of ${item.repo} is not on this machine any more.` };
  if (item.folder === null || (at !== item.folder && at !== realOf(item.folder))) return { refused: `The folder of ${item.repo} is not the one the scope was read from. Read the scope again.` };
  return { folder: at };
}

// ---- words for the audit log ----
const sayOf = (rec: WideRecord, e: WideEvent): string => {
  const repo = typeof e.data.repo === "string" ? ` in ${e.data.repo}` : "";
  const what = e.kind.slice("wide.".length).replace(/[._]/g, " ");
  return `Change ${rec.id} (${what}${repo}).`.slice(0, 300);
};

/** One run's own words for the way: what it did, and what held it, redacted. */
const cut = (s: string): string => redactSecrets(s).replace(/\s+/g, " ").trim().slice(0, 1000);

export function hubDeps(ctx: RouteCtx): WideDeps {
  const sqlite = sqliteOf(ctx);
  const requests = ctx.requests ?? new StartRequests(null);
  const watch = { requests, spawnImpl: ctx.spawnImpl ?? spawnStart, watchMs: 0 };
  const inflight = ctx.inflight ?? new Set<string>();
  const bin = ctx.startBin ?? "loki";
  const prNow = memo(PAGE_MS, () => ctx.prs?.read().states ?? {});
  const pausedNow = memo(PAGE_MS, () => new Map(pausedRuns(ctx.db, null).map((p) => [`${p.source_id}/${p.run_id}`, p.why])));
  const heardOf = (source: string, run: string): string | null => (sqlite.query("select max(received_at) m from events where source_id = ? and run_id = ?").get(source, run) as { m: string | null } | null)?.m ?? null;

  const rowOf = (rec: WideRecord, item: WideItem, t: { started_at: string; n: number }) => {
    const cid = changeIdOf(rec.id, item.repo);
    const since = Date.parse(t.started_at) - 2000;
    const next = item.tries.find((x) => x.n > t.n);
    const until = next ? Date.parse(next.started_at) - 2000 : Infinity;
    const rows = ctx.db.select().from(runs).where(eq(runs.changeId, cid)).orderBy(asc(runs.startedAt)).all();
    return rows.find((r) => { const at = Date.parse(r.startedAt ?? ""); return Number.isFinite(at) && at >= since && at < until; }) ?? null;
  };

  /** Reads the lines of a run that it did not send to this Hub (sending is off, or the Hub was down then) from its own folder, through the same door every run's
   *  lines come in by: a line already held is left as it is. Nothing is read when the file has not changed since its last line came in. */
  const catchUp = (folder: string, run: string, heard: string | null): boolean => {
    if (!ID.test(run)) return false;
    const dir = join(folder, ".loki", "runs", run), file = join(dir, "events.jsonl");
    try {
      if (heard !== null && statSync(file).mtimeMs <= Date.parse(heard)) return false;
      const source = runSource(dir, folder), held = (sqlite.query("select max(seq) m from events where source_id = ? and run_id = ?").get(source, run) as { m: number | null } | null)?.m ?? -1;
      const todo = readEvents(file).filter((e) => e.seq > held);
      for (let i = 0; i < todo.length; i += BATCH) if (ingest(ctx.db, { source, run_id: run, events: todo.slice(i, i + BATCH) }).status !== 200) return false;
      return todo.length > 0;
    } catch { return false; } // no folder or no lines yet: look again next time
  };

  /** The run of a try as its own folder shows it, before this Hub has read its lines. */
  const onDisk = async (rec: WideRecord, item: WideItem, t: { started_at: string }): Promise<{ source_id: string; run_id: string } | null> => {
    const hit = item.folder ? await findRun(item.folder, changeIdOf(rec.id, item.repo), t.started_at) : null;
    return hit && item.folder ? { source_id: sourceId(item.folder), run_id: hit.id } : null;
  };

  const deps: WideDeps = {
    now: () => new Date().toISOString(),
    save: (rec) => save(rec),
    emit(rec, e) {
      appendEvent({ id: rec.id, org: rec.org }, e);
      audit(ctx.db, { actor: e.by.kind === "person" ? e.by.id : HUB_SERVICE, kind: e.kind, target: rec.id, result: "ok", org: rec.org,
        detail: JSON.stringify({ trace_id: rec.trace_id, source: null, run: null, goal: null, work: null, session: null, say: sayOf(rec, e) }) });
      try { emitSpan(rec, e); } catch { /* a span never breaks the change */ }
    },
    async scope(rec) {
      const rd = readerFor(ctx, rec);
      if ("refused" in rd) throw new Error(rd.refused);
      return readScope(rd.k, rd.who, rec, (role, prompt) => askModel(role, prompt));
    },
    async start(rec, item, brief, env): Promise<Started> {
      if (ctx.act !== ctx.app) return { refused: STARTS_ELSEWHERE };
      const at = folderToStart(ctx, rec, item);
      if ("refused" in at) return { refused: at.refused };
      const plan = planStart({ target: brief, repo: at.folder }, [at.folder], bin);
      if (!plan.ok) return { refused: plan.error };
      const keys = startKeys(undefined, plan.cwd), free = (): void => { for (const k of keys) inflight.delete(k); };
      if (startClash(keys, inflight)) return { refused: `Another run is starting or running in ${item.repo} from this Hub. It starts when that one ends.`, busy: true };
      const live = liveRun(join(plan.cwd, ".loki", "runs")); // a run this Hub did not start, or started before it was restarted
      if (live) return { refused: `Run ${live.id} is still working in ${item.repo}. This one starts when that one ends.`, busy: true };
      for (const k of keys) inflight.add(k);
      rememberRepo(ctx.db, plan.cwd);
      const req = requests.open({ kind: "run.start", target: brief.slice(0, 300), cwd: plan.cwd, issues: [] });
      const by = `hub:${rec.asked_by.id.replace(/[^\w@.:-]+/g, "-").slice(0, 60)}`;
      const r = await spawnWatched(watch, req, plan.argv, plan.cwd, { ...plan.env, ...env, LOKI_STARTED_BY: by }, free);
      if ("error" in r) { free(); return { refused: r.error }; }
      rememberStart(rec, req.id, r.view.pid);
      return { request_id: req.id };
    },
    async follow(rec, item, t): Promise<Followed> {
      const none: Followed = { ended: false, source_id: null, run_id: null, label: null, pr_url: null, pr_state: null, cost_usd: null, waits: null };
      let row = rowOf(rec, item, t);
      if (row && !row.endedAt && item.folder && catchUp(item.folder, row.runId, heardOf(row.sourceId, row.runId))) row = rowOf(rec, item, t);
      if (!row) {
        // Its lines are not read yet: the run's own folder says whether it began, also after a restart of this Hub.
        const disk = await onDisk(rec, item, t);
        if (disk && item.folder && catchUp(item.folder, disk.run_id, null)) row = rowOf(rec, item, t);
        if (disk && !row) return { ...none, ...disk };
      }
      if (!row) {
        if (t.request_id === null) return none;
        const rq = requests.get(t.request_id), v = rq ? requests.view(rq) : null;
        if (v ? v.state === "starting" || v.state === "running" : startOf(rec, t.request_id)?.alive !== false) return none;
        // the process ended and no run began: the reason is all there is to say
        return { ...none, ended: true, waits: v?.reason ?? "Loki ended before a run began." };
      }
      const base = { source_id: row.sourceId, run_id: row.runId };
      const word = row.verdict === null ? null : effectiveVerdict({ verdict: row.verdict, tampered: row.tampered === 1, attested: row.attested === 1, sig_checked: row.sigChecked === 1 });
      if (row.endedAt && word !== null && /^SPEC[_ ]CONFLICT\b/.test(word)) return { ...none, ...base, waits: "Loki has one question for you." };
      if (!row.endedAt) {
        const k = `${row.sourceId}/${row.runId}`, why = pausedNow().get(k);
        if (why !== undefined) return { ...none, ...base, waits: pausedSay(why) };
        const heard = heardOf(row.sourceId, row.runId);
        const quiet = heard === null ? 0 : Date.now() - Date.parse(heard);
        if (quiet > QUIET_MS) {
          const folder = runFolderOf(ctx.db, row.sourceId, row.runId);
          if (folder && !runOwnerAlive(join(folder, ".loki", "runs", row.runId))) return { ...none, ...base, ended: true, pr_url: row.prUrl, waits: GONE };
        }
        if (quiet > LOST_AFTER_MS) return { ...none, ...base, waits: LOST };
        return { ...none, ...base };
      }
      const seen = row.prUrl ? prNow()[row.prUrl] : undefined;
      return { ended: true, ...base, label: word, pr_url: row.prUrl, pr_state: seen && (seen.state === "open" || seen.state === "merged" || seen.state === "closed") ? seen.state : null, cost_usd: row.costUsd, waits: null };
    },
    async stop(rec, item, t) {
      if (!t.source_id || !t.run_id) { // it was started a moment ago: the run may have begun since the last look
        const row = rowOf(rec, item, t), now = row ? { source_id: row.sourceId, run_id: row.runId } : await onDisk(rec, item, t);
        if (now) { t.source_id = now.source_id; t.run_id = now.run_id; }
      }
      const folder = t.source_id && t.run_id && ID.test(t.run_id) ? runFolderOf(ctx.db, t.source_id, t.run_id) : null;
      if (folder && t.run_id && stopRunNow(resolve(folder, ".loki", "runs", t.run_id), t.run_id, stopOrderOf({ by: actorLabel(), from: "hub" }) ?? undefined).ok) return;
      const kept = t.request_id ? startOf(rec, t.request_id) : null; // no run yet: the one process this Hub started for this try
      if (kept?.alive) try { process.kill(kept.pid, "SIGTERM"); } catch { /* it ended on its own */ }
    },
    async story(_rec, item, t): Promise<RunStory> {
      const story: RunStory = { repo: item.repo, run_id: t.run_id ?? "", label: t.label, did: [], tripped: [] };
      if (!t.source_id || !t.run_id) return story;
      const lines = resultLines(ctx.db, t.source_id, t.run_id);
      if (lines) {
        if (lines.done.trim()) story.did.push(cut(lines.done));
        for (const i of lines.left_items) story.tripped.push(cut(i.what));
        if (lines.left_items.length === 0 && lines.left_count > 0 && lines.left.trim()) story.tripped.push(cut(lines.left));
      }
      const row = ctx.db.select({ fix: runs.fixRounds, esc: runs.escalations }).from(runs).where(and(eq(runs.sourceId, t.source_id), eq(runs.runId, t.run_id))).get();
      if (row && row.fix > 0) story.tripped.push(`It needed ${row.fix} round${row.fix === 1 ? "" : "s"} of fixes.`);
      if (row && row.esc > 0) story.tripped.push(`It was handed to a stronger model ${row.esc} time${row.esc === 1 ? "" : "s"}.`);
      return story;
    },
    async undo(_rec, item, t, apply): Promise<UndoLine> {
      const line = (what: string, can: boolean, why: string | null, run = t.run_id ?? ""): UndoLine => ({ repo: item.repo, run_id: run, what, can, why_not: why, command: run ? `LOKI_UNDO=1 loki undo ${run}` : null });
      if (!t.source_id || !t.run_id || !ID.test(t.run_id) || !ID.test(t.source_id)) return line("Nothing to undo: no run began here.", false, "No run began in this repository.");
      const folder = runFolderOf(ctx.db, t.source_id, t.run_id);
      if (!folder) return line("Nothing can be undone from this Hub.", false, "This run ran on another machine, or its folder is no longer on this one, so this Hub cannot reach it.");
      const on = process.env["LOKI_UNDO"] === "1";
      const plan = await runCollect([bin, "undo", t.run_id, "--plan", "--json"], folder);
      const sayErr = (r: { stderr: string; stdout: string }): string => (r.stderr.split("\n").map((l) => l.trim()).filter(Boolean).join(" ").replace(/^loki undo:\s*/, "") || r.stdout.trim() || "The command did not finish.").slice(0, 600);
      if (plan.exit !== 0) return line(sayErr(plan), false, sayErr(plan));
      let p: { actions?: unknown; warnings?: unknown };
      try { p = JSON.parse(plan.stdout) as typeof p; } catch { return line("The plan could not be read.", false, "The plan could not be read."); }
      const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
      const acts = list(p.actions).filter((a) => !a.endsWith("--close-pr")), what = [...acts, ...list(p.warnings)].join(" ");
      if (!takesBack(p)) return { ...line("Nothing of it is left here.", false, "There is nothing to take back."), command: null };
      const tail = ". It never pushes: the remote branch stays, and the pull request stays open.";
      if (!apply) return line(what + tail, on, on ? null : UNDO_OFF);
      if (!on) return line(what + tail, false, UNDO_OFF);
      const done = await runCollect([bin, "undo", t.run_id, "--yes"], folder);
      if (done.exit !== 0) return line(what + tail, false, sayErr(done));
      return line(`Done: ${what}${tail}`, true, null);
    },
    ask: (role, prompt) => askModel(role, prompt),
  };
  return deps;
}

// ---- the driver ----
let driving = false, again = false;
const lastDone = new Map<string, number>();
const said = new Set<string>();

/** Moves a record whose reading rights are gone to held, with the reason, so it waits for a person instead of reading as somebody else. */
function hold(rec: WideRecord, deps: WideDeps, why: string): void {
  const at = deps.now();
  rec.stage = "held";
  rec.stage_since = at;
  rec.held = { why, wave: Math.max(0, ...rec.waves.filter((w) => w.started_at !== null).map((w) => w.n)), repos: [] };
  rec.seq += 1;
  deps.emit(rec, { seq: rec.seq, at, kind: "wide.held", by: LOKI, data: { why } });
  deps.save(rec);
}

/** Nothing to do for it now, seen before its lock is taken. A Hub that other machines reach starts nothing: loki wide run on the machine with the checkouts carries
 *  the runs, and a start is never written off here. A change that is over is looked at once a minute, for its pull requests. */
const restsNow = (ctx: RouteCtx, rec: WideRecord): boolean => (rec.stage === "done" || rec.stage === "stopped"
  ? Date.now() - (lastDone.get(rec.id) ?? 0) < DONE_EVERY_MS : ctx.act !== ctx.app && (rec.stage === "pilot" || rec.stage === "rolling"));

async function driveOne(ctx: RouteCtx, deps: WideDeps, ref: WideRef): Promise<void> {
  const before = load(ref);
  if (!before || restsNow(ctx, before)) return;
  const got = await locked(ref, `hub:${process.pid}`, async () => {
    const rec = load(ref);
    if (!rec || restsNow(ctx, rec)) return;
    if (rec.stage === "done" || rec.stage === "stopped") lastDone.set(rec.id, Date.now());
    if (rec.stage === "scoping") {
      const rd = readerFor(ctx, rec);
      if ("refused" in rd) { hold(rec, deps, rd.refused); return; }
    }
    // a pass yields between moves, so a long change never keeps the Hub from answering
    try {
      while (await step(rec, deps)) await new Promise<void>((r) => setImmediate(r));
    } catch (e) {
      if (rec.stage !== "scoping") throw e;
      hold(rec, deps, `The repositories could not be read: ${redactSecrets((e as Error)?.message ?? String(e)).slice(0, 300)}`);
    }
  });
  void got; // a record another process drives is that process's to move
}

/** One pass over every open wide change on this machine, taking each record's lock; called every 5 seconds and never twice at once. */
export async function drive(ctx: RouteCtx, deps: WideDeps): Promise<void> {
  if (driving) { again = true; return; }
  driving = true;
  try {
    do {
      again = false;
      let refs: WideRef[] = [];
      try { refs = allRefs(); } catch (e) { note("list", e); }
      for (const ref of refs) {
        try { await driveOne(ctx, deps, ref); } catch (e) { note(ref.id, e); }
      }
    } while (again);
  } finally { driving = false; }
}

/** One stderr line per record and message, so a record that cannot move does not fill the log every 5 seconds. */
function note(id: string, e: unknown): void {
  const m = `${id}: ${(e as Error)?.message ?? String(e)}`.slice(0, 300);
  if (said.has(m)) return;
  said.add(m);
  try { process.stderr.write(`loki-control: wide change ${m}\n`); } catch { /* nothing more */ }
}

/** Starts the driver's timer: the first pass now, then every 5 seconds. Outside any request's actor, so a person's reading rights are never the Hub's. */
export function startDriver(ctx: RouteCtx, deps: WideDeps): { kick: () => void; stop: () => void } {
  const run = (): void => { void actorStore.exit(() => drive(ctx, deps)).catch((e) => note("driver", e)); };
  const timer = setInterval(run, PAGE_MS);
  timer.unref();
  const first = setTimeout(run, 0);
  first.unref();
  return { kick: run, stop: () => { clearInterval(timer); clearTimeout(first); } };
}
