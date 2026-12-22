// What a wide change needs from this Hub: starts, run rows, pull requests, undo, the reading rights of the person who asked, and the driver that goes on
// after a restart. New file: lines_keeper.ts starts recurring jobs and follows none of them.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { and, asc, desc, eq, isNotNull } from "drizzle-orm";
import { takesBack } from "../../../../loki-ts/src/commands/undo_apply.ts";
import { allowedSources, signedIn, type Who as Reader } from "../../../../loki-ts/src/knowledge/access.ts";
import { CodeIndex } from "../../../../loki-ts/src/knowledge/code_index.ts";
import { Knowledge } from "../../../../loki-ts/src/knowledge/knowledge.ts";
import { INDEX_FILE, knowledgeDir, KnowledgeStore, LOCAL } from "../../../../loki-ts/src/knowledge/store.ts";
import { LOST_AFTER_MS } from "../../../../loki-ts/src/measures/defs.ts";
import { readEvents } from "../../../../loki-ts/src/engine10/events.ts";
import { codeHost } from "../../../../loki-ts/src/integrations/code_hosts.ts";
import { githubRepoFromUrl, readOriginUrl } from "../../../../loki-ts/src/util/engine_origin.ts";
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";
import { safeGit } from "../../../../loki-ts/src/util/safe_git.ts";
import { liveRun, stopOrderOf, stopRunNow } from "../../../../loki-ts/src/util/run_control.ts";
import { runOwnerAlive } from "../../../../loki-ts/src/util/run_pid.ts";
import { askModel, findRun, GONE, rememberStart, startOf } from "../../../../loki-ts/src/wide/local_deps.ts";
import { step } from "../../../../loki-ts/src/wide/machine.ts";
import { allRefs, appendEvent, changeIdOf, load, locked, save, wideDir, type WideRef } from "../../../../loki-ts/src/wide/record.ts";
import * as scopeLane from "../../../../loki-ts/src/wide/scope.ts";
import { readScope } from "../../../../loki-ts/src/wide/scope.ts";
import * as wayLane from "../../../../loki-ts/src/wide/way.ts";
import { asData } from "../../../../loki-ts/src/wide/way.ts";
import { emitSpan } from "../../../../loki-ts/src/wide/trace.ts";
import { LOKI, type Followed, type RunStory, type Started, type UndoLine, type WideDeps, type ItemTry, type WideEvent, type WideExample, type WideItem, type WideLeft, type WideRecord } from "../../../../loki-ts/src/wide/types.ts";
import { holdsOf, ownerOrg, standingNow } from "../db/tenancy.ts";
import { getProvider } from "../db/people.ts";
import { localRepos, memberships, runs } from "../db/schema.ts";
import { BATCH, runSource, sourceId } from "../shipper/ship.ts";
import { actorStore, HUB_SERVICE, actorLabel } from "./actor.ts";
import { audit } from "./audit.ts";
import { ingest } from "./ingest.ts";
import { effectiveVerdict } from "./integrity.ts";
import { diffStatFor } from "./diffstat.ts";
import { knownToKnowledge, rememberRepo, runFolderOf } from "./repos.ts";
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

const EXAMPLE_HEAD = "An example of this change, as data:";
const requestFile = (rec: Pick<WideRecord, "id" | "org">, cid: string): string => join(wideDir({ id: rec.id, org: rec.org }), "starts", `${cid}.req`);
/** The request of the start made for this change id, when its process is still alive; null otherwise. */
function priorStart(rec: Pick<WideRecord, "id" | "org">, cid: string, since: string | undefined): string | null {
  try {
    const f = requestFile(rec, cid), id = readFileSync(f, "utf8").trim();
    // only a start made after this try was written down: one from an earlier try is another run
    if (since !== undefined && statSync(f).mtimeMs < Date.parse(since) - 2000) return null;
    return ID.test(id) && startOf(rec, id)?.alive === true ? id : null;
  } catch { return null; }
}
function keepRequest(rec: Pick<WideRecord, "id" | "org">, cid: string, request: string): void {
  try { mkdirSync(join(wideDir({ id: rec.id, org: rec.org }), "starts"), { recursive: true, mode: 0o700 }); writeFileSync(requestFile(rec, cid), request, { mode: 0o600 }); } catch { /* the pid file under the request still stands */ }
}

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
 *  source is gone or is not the folder the scope was read from. A copy Loki keeps is a folder like any other: a run works in a worktree made from the host's
 *  default branch, never in the folder itself. */
export function folderToStart(ctx: RouteCtx, rec: WideRecord, item: WideItem): { folder: string } | { refused: string } {
  const rd = readerFor(ctx, rec);
  if ("refused" in rd) return rd;
  const row = rd.k.store.source(item.source_id);
  if (!row) return { refused: `${item.repo} is not connected any more, so Loki cannot tell where its checkout is.` };
  if (row.kind !== "code") return { refused: `${item.repo} is not a code repository.` };
  if (rd.who.repos && !rd.who.repos.includes(item.repo.toLowerCase())) return { refused: `${item.repo} is not one of the repositories ${rec.asked_by.id} may read.` };
  const at = realOf(row.location);
  if (!at) return { refused: `The folder of ${item.repo} is not on this machine any more.` };
  if (item.folder === null || (at !== item.folder && at !== realOf(item.folder))) return { refused: `The folder of ${item.repo} is not the one the scope was read from. Read the scope again.` };
  return { folder: at };
}


// ---- what a Hub's own reading of the repositories needs ----
/** Every folder this Hub knows that is a checkout is connected to the knowledge layer and read, so the scope reads what the Repositories page lists. Opens its
 *  own index: with no source yet the shared one is a throwaway in memory. Null when the layer is off or cannot be opened. */
export async function connectKnown(ctx: RouteCtx, tenant: string, by: string): Promise<{ connected: number; unread: number } | null> {
  if (/^(0|off|false|no)$/i.test((process.env["LOKI_KNOWLEDGE"] ?? "").trim())) return null;
  let index: CodeIndex | null = null;
  try {
    index = new CodeIndex(knowledgeDir());
    const got = await knownToKnowledge(ctx.db, new Knowledge(new KnowledgeStore(sqliteOf(ctx), knowledgeDir(), tenant, undefined, () => by), index));
    return { connected: got.connected, unread: got.unread.length };
  } catch { return null; } finally { index?.close(); }
}
/** Whether this Hub knows any repository at all: a connected code source, or a checkout it has found on this machine. */
export function knowsAnyRepo(ctx: RouteCtx, tenant: string, by: string): boolean {
  try {
    if (new KnowledgeStore(sqliteOf(ctx), knowledgeDir(), tenant, undefined, () => by).sources().some((s) => s.kind === "code")) return true;
    return ctx.db.select({ s: localRepos.sourceId }).from(localRepos).limit(1).all().length > 0;
  } catch { return false; }
}

// ---- the example a person gave, read once, redacted, kept beside the record ----
export const EXAMPLE_MAX = 60_000;
const exampleFile = (rec: Pick<WideRecord, "id" | "org">): string => join(wideDir({ id: rec.id, org: rec.org }), "example.txt");
/** The example's text as it was kept at creation; null when none was kept or the file no longer matches its hash. */
export function exampleKept(rec: Pick<WideRecord, "id" | "org" | "example">): string | null {
  if (!rec.example) return null;
  try {
    const t = readFileSync(exampleFile(rec), "utf8");
    return createHash("sha256").update(t).digest("hex") === rec.example.text_sha256 ? t : null;
  } catch { return null; }
}
export function keepExample(rec: Pick<WideRecord, "id" | "org">, text: string): string {
  mkdirSync(wideDir({ id: rec.id, org: rec.org }), { recursive: true, mode: 0o700 });
  writeFileSync(exampleFile(rec), text, { mode: 0o600 });
  return createHash("sha256").update(text).digest("hex");
}
export type ExampleRead = { ok: true; ex: Pick<WideExample, "kind" | "ref">; text: string; cut: boolean } | { ok: false; status: 400; code: "not_yours" | "bad_example"; error: string };
const NOT_YOURS = "That is not a repository you may read.";
const SHA = /^[0-9a-f]{7,40}$/i;
const cutAt = (s: string): { text: string; cut: boolean } => (Buffer.byteLength(s, "utf8") > EXAMPLE_MAX ? { text: Buffer.from(s, "utf8").subarray(0, EXAMPLE_MAX).toString("utf8").replace(/\uFFFD$/, ""), cut: true } : { text: s, cut: false });
const safePath = (p: string): boolean => p !== "" && p.length <= 500 && !p.startsWith("/") && !/[\\\0]/.test(p) && p.split("/").every((x) => x !== ".." && x !== "" && x !== ".");

/** One example of the change: a commit (repo@sha), an issue (repo#n) or a file (repo:path), of a repository the asker may read now. Read once; its text is
 *  redacted and cut at 60 kB with the cut said. A repository the asker may not read and one that does not exist get the same words, so no name is given away. */
export async function readExample(ctx: RouteCtx, rec: Pick<WideRecord, "org" | "asker" | "asked_by">, kind: unknown, ref: unknown): Promise<ExampleRead> {
  const bad = (error: string): ExampleRead => ({ ok: false, status: 400, code: "bad_example", error });
  const no: ExampleRead = { ok: false, status: 400, code: "not_yours", error: NOT_YOURS };
  if (kind !== "commit" && kind !== "issue" && kind !== "file") return bad("An example is a commit, an issue or a file.");
  if (typeof ref !== "string" || ref.trim() === "" || ref.length > 600) return bad("Say where the example is, as repository@commit, repository#number or repository:path.");
  const rd = readerFor(ctx, rec);
  if ("refused" in rd) return no;
  let list;
  try { list = allowedSources(rd.k.store, rd.who).map((a) => a.source).filter((s) => s.kind === "code"); } catch { return no; }
  const sep = kind === "commit" ? "@" : kind === "issue" ? "#" : ":", low = ref.trim().toLowerCase();
  const src = list.filter((s) => low.startsWith(`${s.name.toLowerCase()}${sep}`)).sort((a, b) => b.name.length - a.name.length)[0];
  if (!src) return no;
  const rest = ref.trim().slice(src.name.length + 1), folder = realOf(src.location);
  if (!folder) return bad("That repository is not on this machine, so its example cannot be read.");
  let text = "";
  try {
    if (kind === "commit") {
      if (!SHA.test(rest)) return bad("A commit is written repository@sha.");
      text = safeGit(folder, ["show", "--stat", "--patch", "--no-color", "--no-ext-diff", `${rest}^{commit}`, "--"], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
    } else if (kind === "file") {
      if (!safePath(rest)) return bad("A file is written repository:path, a path inside the repository.");
      text = safeGit(folder, ["show", `HEAD:${rest}`], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
    } else {
      const n = Number(rest);
      if (!Number.isInteger(n) || n < 1) return bad("An issue is written repository#number.");
      const origin = readOriginUrl(folder);
      if (!origin) return bad("That repository has no origin to read an issue from.");
      const r = await codeHost(origin).readIssue({ repoDir: folder, pinnedOrigin: origin, number: n });
      if (!r.ok) return bad("That issue could not be read. Check the number and that the host is signed in.");
      text = `${r.value.title}\n\n${r.value.body}`;
    }
  } catch { return bad("That example could not be read. Check the name, the commit or the path."); }
  const c = cutAt(redactSecrets(text));
  if (c.text.trim() === "") return bad("That example is empty.");
  return { ok: true, ex: { kind, ref: `${src.name}${sep}${rest}` }, text: c.text, cut: c.cut };
}

// ---- the diff of one run, from the base and head its receipt sealed ----
const GIT_ENV = (): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" });
/** The whole change a run made, redacted, cut at 60 kB with the cut said; null when the run's folder or its receipt is not on this machine. */
export function runDiff(ctx: RouteCtx, source: string, run: string): { diff: string; cut: boolean } | null {
  if (!ID.test(source) || !ID.test(run)) return null;
  const stat = diffStatFor(ctx.db, source, run), folder = runFolderOf(ctx.db, source, run);
  if (!stat || !folder) return null;
  try {
    const out = safeGit(folder, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", `${stat.base}..${stat.head}`, "--"], { env: GIT_ENV(), timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    const c = cutAt(redactSecrets(out));
    return { diff: c.text, cut: c.cut };
  } catch { return null; }
}
/** The names a run's change took out of its lines: in a removed line and in no added line, most often first. */
export function removedNames(diff: string): string[] {
  const gone = new Map<string, number>(), came = new Set<string>();
  for (const l of diff.split("\n")) {
    const minus = l.startsWith("-") && !l.startsWith("---"), plus = l.startsWith("+") && !l.startsWith("+++");
    if (!minus && !plus) continue;
    for (const w of l.slice(1).match(/[A-Za-z_$][A-Za-z0-9_$]{3,}/g) ?? []) { if (plus) came.add(w); else gone.set(w, (gone.get(w) ?? 0) + 1); }
  }
  return [...gone].filter(([w]) => !came.has(w)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([w]) => w).slice(0, 200);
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
      // the Repositories page and the search are one list: what this Hub knows as a checkout is connected before anything is read (the machine's owner only)
      let first: { connected: number; unread: number } | null = null;
      if (rec.asker === null) first = await connectKnown(ctx, ownerOrg(ctx.db) ?? "", rec.asked_by.id);
      const rd = readerFor(ctx, rec);
      if ("refused" in rd) throw new Error(rd.refused);
      if (first && (first.connected > 0 || first.unread > 0)) {
        rec.seq += 1;
        deps.emit(rec, { seq: rec.seq, at: deps.now(), kind: "wide.scope.read", by: LOKI, data: { read_first: first.connected, not_read: first.unread } });
      }
      return readScope(rd.k, rd.who, rec, (role, prompt) => askModel(role, prompt));
    },
    async start(rec, item, brief, env): Promise<Started> {
      if (ctx.act !== ctx.app) return { refused: STARTS_ELSEWHERE };
      const at = folderToStart(ctx, rec, item);
      if ("refused" in at) return { refused: at.refused };
      const cid = changeIdOf(rec.id, item.repo);
      // a start made just before a kill, whose request this record never kept, is the same try: it is taken up, never started a second time
      const prior = priorStart(rec, cid, item.tries[item.tries.length - 1]?.started_at);
      if (prior) return { request_id: prior };
      const kept = exampleKept(rec);
      const full = kept !== null && !brief.includes(EXAMPLE_HEAD) ? `${brief}\n\n${EXAMPLE_HEAD}\n${asData("example", kept)}` : brief;
      const plan = planStart({ target: full, repo: at.folder }, [at.folder], bin);
      if (!plan.ok) return { refused: plan.error };
      const keys = startKeys(undefined, plan.cwd), free = (): void => { for (const k of keys) inflight.delete(k); };
      if (startClash(keys, inflight)) return { refused: `Another run is starting or running in ${item.repo} from this Hub. It starts when that one ends.`, busy: true };
      const live = liveRun(join(plan.cwd, ".loki", "runs")); // a run this Hub did not start, or started before it was restarted
      if (live) return { refused: `Run ${live.id} is still working in ${item.repo}. This one starts when that one ends.`, busy: true };
      for (const k of keys) inflight.add(k);
      rememberRepo(ctx.db, plan.cwd);
      const req = requests.open({ kind: "run.start", target: full.slice(0, 300), cwd: plan.cwd, issues: [] });
      const by = `hub:${rec.asked_by.id.replace(/[^\w@.:-]+/g, "-").slice(0, 60)}`;
      const began = Date.now() - 2000;
      const r = await spawnWatched(watch, req, plan.argv, plan.cwd, { ...plan.env, ...env, LOKI_STARTED_BY: by }, free);
      if ("error" in r) { free(); return { refused: r.error }; }
      const pid = r.view.pid;
      // Nothing is told to the machine until the child can be found again: its pid is kept at once, under the request and under the change id.
      rememberStart(rec, req.id, pid);
      rememberStart(rec, cid, pid);
      keepRequest(rec, cid, req.id);
      if (typeof pid === "number" && pid > 1 && startOf(rec, req.id) === null) {
        // the pid could not be kept: the child counts only once its own run shows itself
        let seen = false;
        for (let i = 0; i < 20 && !seen; i++) { seen = (await findRun(plan.cwd, cid, new Date(began).toISOString())) !== null; if (!seen) await new Promise((x) => setTimeout(x, 500)); }
        if (!seen) { try { process.kill(pid, "SIGTERM"); } catch { /* it ended already */ } free(); return { refused: `Loki could not keep a record of the run it started in ${item.repo}, so it stopped that run. It starts again on the next pass.`, busy: true }; }
      }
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
    /** What the runs that ended on this Hub cost and took, newest first: the forecast's own figures, never a price of Loki. */
    past(rec) {
      try {
        const rows = ctx.db.select({ c: runs.costUsd, s: runs.startedAt, e: runs.endedAt }).from(runs)
          .where(rec.org ? and(isNotNull(runs.endedAt), isNotNull(runs.costUsd), eq(runs.orgId, rec.org)) : and(isNotNull(runs.endedAt), isNotNull(runs.costUsd)))
          .orderBy(desc(runs.endedAt)).limit(20).all();
        return rows.flatMap((r) => {
          const m = (Date.parse(r.e ?? "") - Date.parse(r.s ?? "")) / 60_000;
          return r.c !== null && Number.isFinite(m) && m >= 0 ? [{ usd: r.c, minutes: m }] : [];
        });
      } catch { return []; }
    },
    /** What a pilot run's change took out of the lines, from its own diff. */
    async removed(_rec, _item, t) {
      if (!t.source_id || !t.run_id) return [];
      const d = runDiff(ctx, t.source_id, t.run_id);
      return d ? removedNames(d.diff) : [];
    },
  };
  // The parts the other lanes of this release own are used when they are there, and skipped without an error when they are not.
  const sc = scopeLane as unknown as {
    widen?: (rec: WideRecord, k: Knowledge, who: Reader, from: "found" | "pilot", extra: string[], ask: WideDeps["ask"]) => Promise<{ signs: unknown[]; moved: string[] }>;
    lookAgain?: (rec: WideRecord, k: Knowledge, who: Reader) => Promise<WideLeft>;
  };
  if (typeof sc.widen === "function") {
    const widen = sc.widen;
    deps.widen = async (rec, from, extra) => {
      const rd = readerFor(ctx, rec);
      if ("refused" in rd) return { moved: [] };
      return { moved: (await widen(rec, rd.k, rd.who, from, extra, (role, prompt) => askModel(role, prompt))).moved };
    };
  }
  if (typeof sc.lookAgain === "function") {
    const look = sc.lookAgain;
    deps.look = async (rec) => {
      const rd = readerFor(ctx, rec);
      if ("refused" in rd) throw new Error(rd.refused);
      return look(rec, rd.k, rd.who);
    };
  }
  const way = wayLane as unknown as { ownerText?: (rec: WideRecord, item: WideItem, t: ItemTry) => string };
  if (typeof way.ownerText === "function") {
    const text = way.ownerText;
    deps.tell = async (rec, item, t) => {
      // the owners hear nothing until a person has approved the way, and only once on one pull request
      if (rec.way === null || rec.way.approved_at === null) return { told: false, said: "The way is not approved yet." };
      const n = /\/pull\/(\d+)$/.exec(t.pr_url ?? "")?.[1];
      if (!n || !t.pr_url) return { told: false, said: "There is no pull request to write on." };
      if (!item.folder) return { told: false, said: `${item.repo} has no checkout on this machine to post from.` };
      const origin = readOriginUrl(item.folder);
      if (!origin) return { told: false, said: `${item.repo} has no origin, so nothing could be posted.` };
      const slug = githubRepoFromUrl(origin), prSlug = /^https:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\//.exec(t.pr_url)?.[1];
      if (slug && prSlug && slug.toLowerCase() !== prSlug.toLowerCase()) return { told: false, said: `The pull request is not in the repository ${item.repo} is connected to, so nothing was posted.` };
      const host = codeHost(origin), can = await host.can(origin);
      if (can.comment !== true) return { told: false, said: `The code host of ${item.repo} cannot take a comment, so the owners were not told. ${String(can.comment)}`.trim() };
      const r = await host.comment({ repoDir: item.folder, pinnedOrigin: origin, change: n, marker: "loki-wide", body: redactSecrets(text(rec, item, t)) });
      return r.ok ? { told: true, said: null } : { told: false, said: r.reason };
    };
  }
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
