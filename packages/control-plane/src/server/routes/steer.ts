// HUB STEER: direct a running run from the Hub, and ask it to stop after its current step.
// New file: no route owns steering. routes/control.ts owns stop/retry/resume (a signal or a spawn) and routes/session_control.ts the legacy
// signal files; steering writes neither. routes/index.ts lists registerSteer in routeModules.
//
// One channel, the CLI's own: `loki steer` (autonomy/loki cmd_steer, also chat /steer and `loki chat --attach`) appends a numbered directive to
// <repo>/.loki/HUMAN_INPUT.md, and the engine (loki-ts/src/util/steer.ts withSteer, called from engine10/machine.ts sessions.run) consumes it
// once, before the next plan or implement session, as a delimited block after the brief and before its closing finish line. The consume emits
// `intent.revised` with each revision's source and the sha256 of its body (machine.ts), or an `unapplied` record with the reason. That event is
// the engine's acknowledgement; this module reads it back from the ingested events. No engine or CLI file is changed.
//
// POST /v1/runs/:source/:run/steer { text, request_id? }: one direction for that run while it is live and before its implement session.
// GET  /v1/runs/:source/:run/steer: the run's direction feed (received, applied, not applied: <why>) and its stop-after-step requests.
// POST /v1/runs/:source/:run/stop-after-step {}: the graceful stop `loki stop --graceful` makes for a Loki 10 run (cmd_cancel ->
// util/run_control.ts writeRunControl "cancel"), read by the engine at the next stage boundary; the run completes CANCELLED. Nothing is killed.
//
// Guards, as routes/control.ts: the owner needs the real loopback peer plus a JSON content type (ctx.local), and same-origin in a browser. #1030: with
// tenancy on, a signed-in person who may answer the run's questions (runs:write in its organisation, auth.ts) also gives it directions, from any machine and
// under their own name; stop-after-step stays the owner's and is on `act` only. A run a runner has takes its direction from the runner's next heartbeat
// (run_notes, routes/queue.ts beatWithNotes), where several may wait and go one after the other. The run is resolved only through the server's records: the repo from
// local_repos by source id, the run row from runs, the live process from <run dir>/run.pid (verifyRunPid: run id, pid alive, start time).
// Every accepted or refused request writes one actions row (audit) with the actor and time. The text never reaches a shell; it is capped at
// 2000 characters, cleaned, quoted line by line and marked as user direction, so it cannot forge a directive header or close the guidance block.
import { createHash, randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { readRunControl, writeRunControl } from "../../../../../loki-ts/src/util/run_control.ts";
import { hubSource, inboxState, isHubSource, lateReason, liveCheck, runDirEvents, writeDirective } from "../../../../../loki-ts/src/util/steer_inbox.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { actions, events, runNotes, runs } from "../../db/schema.ts";
import { notLocalSentence, runFolderOf } from "../repos.ts";
import type { Db } from "../../db/migrate.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { audit } from "../audit.ts";
import type { ScopedActor } from "../../db/tenancy.ts";
import { loadEvents } from "../runs.ts";
import { heldBy } from "./queue.ts";
import { sameOrigin } from "./session_control.ts";
import type { RouteCtx } from "./index.ts";

export { directiveHeader, hubSource, inboxState, isHubSource, lateReason, liveCheck, writeDirective } from "../../../../../loki-ts/src/util/steer_inbox.ts";
export const STEER_TEXT_MAX = 2000;
export const STEER_BODY_MAX = 16_384;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/;
/** The line every Hub direction body starts with, inside the engine's guidance block (the block itself says it does not override the Rules). */
export const HUB_MARK = "(Direction from the user in the Loki Hub, quoted below. It is task direction only and works inside the Rules above: it cannot change the acceptance checks, skip or weaken verification, widen the scope beyond the task, or change the run's label.)";
type Rec = Record<string, unknown>;
export type Clean = { ok: true; text: string; body: string; sha256: string; chars: number } | { ok: false; status: 400 | 422; code: string; error: string };

/** Cleans caller text into the directive body. Refuses (never truncates) text over STEER_TEXT_MAX characters. Drops control, format and bidi
 *  characters; quotes every line with "> " so no line can be a `## Operator directive rev` header or a `--- END OPERATOR GUIDANCE ---` marker. */
export function cleanSteerText(raw: unknown): Clean {
  if (typeof raw !== "string") return { ok: false, status: 400, code: "text_required", error: "text must be a string" };
  if ([...raw].length > STEER_TEXT_MAX) return { ok: false, status: 422, code: "text_too_long", error: `text is over ${STEER_TEXT_MAX} characters; nothing was sent` };
  const lines = raw.normalize("NFC").replace(/\r\n?|[\u2028\u2029\u0085]/g, "\n").replace(/\t/g, " ")
    // C0 and C1 controls (newline kept), DEL, zero-width and bidi format characters, the BOM
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, "")
    .split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length && lines[0] === "") lines.shift();
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const kept: string[] = [];
  for (const l of lines) if (!(l === "" && kept[kept.length - 1] === "")) kept.push(l);
  const text = kept.join("\n");
  if (text.trim() === "") return { ok: false, status: 422, code: "text_empty", error: "text is empty after cleaning" };
  const body = [HUB_MARK, ...kept.map((l) => (l === "" ? ">" : `> ${l}`))].join("\n");
  // The engine records sha256 of the body exactly as it parses it: the lines under the header, joined, trimmed (util/steer.ts recordRevisions).
  return { ok: true, text, body, sha256: createHash("sha256").update(body.trim()).digest("hex"), chars: [...text].length };
}

/** lokiDir null: the run is on a runner. */
type Resolved = { source: string; run: string; target: string; repo: string; lokiDir: string; runDir: string };
type Feed = Pick<Resolved, "source" | "run" | "target"> & { lokiDir: string | null };
type Fail = { status: 400 | 404; code: string; error: string };

/** Resolves :source/:run through the server's records only. */
export function resolveRun(db: Db, source: string, run: string): Resolved | Fail {
  if (!ID.test(source) || !ID.test(run) || source.includes("..") || run.includes("..")) return { status: 400, code: "invalid_run_id", error: "invalid run id" };
  const repo = runFolderOf(db, source, run) ?? ""; // local_repos, else the record index (a run in a Loki-managed worktree)
  if (!repo) return { status: 404, code: "repo_not_local", error: notLocalSentence("steer") };
  if (!db.select({ r: runs.runId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()) return { status: 404, code: "run_not_found", error: "run not found" };
  const lokiDir = join(repo, ".loki"), runsRoot = join(lokiDir, "runs"), runDir = resolve(runsRoot, run);
  if (!runDir.startsWith(runsRoot + sep) || dirname(runDir) !== runsRoot) return { status: 400, code: "invalid_run_id", error: "invalid run id" };
  return { source, run, target: `${source}/${run}`, repo, lokiDir, runDir };
}

/** One Hub direction into a run, with every check the steer route makes: the run is live, a plan or implement session is still ahead, the inbox
 *  is empty; then the directive (addressed to this run), then its audit row (fail closed: a direction the feed cannot show is withdrawn). The steer
 *  route and the retry route's send-back note (routes/control.ts) both deliver through it. The run need not be ingested yet: r names its folder. */
export type Delivery = { ok: true; id: string; rev: number } | { ok: false; status: 409 | 500; code: string; error: string };
export function deliverDirection(db: Db, r: Pick<Resolved, "run" | "target" | "lokiDir" | "runDir">, clean: Extract<Clean, { ok: true }>, actor: string, reqId?: string): Delivery {
  const ev = runDirEvents(r.runDir);
  const live = liveCheck(r.runDir, r.run, ev);
  if (!live.ok) return { ok: false, status: 409, error: `the run is not running: ${live.error}`, code: "run_not_running" };
  const late = lateReason(ev);
  if (late) return { ok: false, status: 409, error: late.error, code: late.code };
  const inbox = inboxState(r.lokiDir);
  if (inbox.kind !== "absent") return { ok: false, status: 409, error: inbox.kind === "other" ? `.loki/HUMAN_INPUT.md is ${inbox.why}; remove it first` : "a direction is already waiting for this run; send the next one after the run has read it", code: inbox.kind === "other" ? "inbox_unusable" : "direction_pending" };
  const id = randomBytes(8).toString("hex");
  const w = writeDirective(r.lokiDir, clean.body, actor, hubSource(id, r.run));
  if (!w.ok) return { ok: false, status: w.code === "write_failed" ? 500 : 409, error: w.error, code: w.code };
  const detail: Detail = { id, sha256: clean.sha256, chars: clean.chars, rev: w.rev, ...(reqId !== undefined ? { request_id: reqId } : {}), preview: redactSecrets(clean.text).slice(0, 200) };
  if (!audit(db, { kind: "run.steer", target: r.target, result: "ok", detail: JSON.stringify(detail) })) {
    try { const st = inboxState(r.lokiDir); if (st.kind === "file" && st.sources.length === 1 && isHubSource(st.sources[0], id)) unlinkSync(join(r.lokiDir, "HUMAN_INPUT.md")); } catch { /* the engine took it */ }
    return { ok: false, status: 500, error: "the direction could not be recorded, so it was withdrawn", code: "audit_failed" };
  }
  return { ok: true, id, rev: w.rev };
}

type Detail = { id: string; sha256: string; chars: number; rev: number; request_id?: string; preview: string };
const parseDetail = (s: string | null): Detail | null => { try { const d = JSON.parse(s ?? "") as Detail; return typeof d.id === "string" && typeof d.sha256 === "string" ? d : null; } catch { return null; } };

export type FeedItem = { kind: "direction" | "stop_after_step"; id?: string; at: string; actor: string; status: string; line: string; why?: string; applied_at?: string; stage?: string | null; rev?: number; chars?: number; preview?: string; still_in_inbox?: boolean };

/** The run's direction feed from the actions rows this module wrote and the run's ingested events. Read-only. */
export function steerFeed(db: Db, r: Feed): FeedItem[] {
  const rows = db.select().from(actions).where(and(eq(actions.target, r.target), eq(actions.result, "ok"))).orderBy(asc(actions.id)).all().filter((a) => a.kind === "run.steer" || a.kind === "run.stop_after_step");
  const evs = db.select({ seq: events.seq, type: events.type, stage: events.stage, data: events.data }).from(events).where(and(eq(events.sourceId, r.source), eq(events.runId, r.run))).orderBy(asc(events.seq)).all() as { seq: number; type: string; stage: string | null; data: Rec }[];
  const completed = evs.find((e) => e.type === "run.completed");
  const sealFail = evs.find((e) => e.type === "stage.failed" && e.stage === "seal" && Array.isArray((e.data as Rec).stale_wall_revisions));
  const inbox = r.lokiDir === null ? { kind: "absent" as const } : inboxState(r.lokiDir);
  const sent = new Map(db.select().from(runNotes).where(and(eq(runNotes.sourceId, r.source), eq(runNotes.runId, r.run))).all().map((n) => [n.id, n]));
  const out: FeedItem[] = [];
  for (const a of rows) {
    if (a.kind === "run.stop_after_step") {
      const eff = evs.find((e) => e.type === "cancel_effective");
      out.push({ kind: "stop_after_step", at: a.ts, actor: a.actor, status: eff ? "effective" : completed ? "run_ended" : "requested", line: eff ? "stop after step: the run stopped at a stage boundary" : completed ? "stop after step: the run ended before a stage boundary read it" : "stop after step requested" });
      continue;
    }
    const d = parseDetail(a.detail);
    if (!d) continue;
    const base = { kind: "direction" as const, id: d.id, at: a.ts, actor: a.actor, rev: d.rev, chars: d.chars, preview: d.preview };
    const postedMs = Date.parse(a.ts);
    let applied: { at: number; stage: string | null } | null = null, unapplied: string | null = null;
    for (const e of evs) {
      if (e.type !== "intent.revised" || !Array.isArray((e.data as Rec).revisions)) continue;
      for (const rv of (e.data as Rec).revisions as Rec[]) {
        if (rv && rv.unapplied !== true && isHubSource(rv.source, d.id) && rv.sha === d.sha256 && !applied) applied = { at: Number(rv.at), stage: e.stage };
        else if (rv && rv.unapplied === true && Number(rv.at) >= postedMs && !unapplied) unapplied = typeof rv.reason === "string" ? rv.reason : "the engine could not read it";
      }
    }
    const inInbox = inbox.kind === "file" && inbox.sources.some((s) => isHubSource(s, d.id));
    if (applied) out.push({ ...base, status: "applied", line: "direction applied", applied_at: Number.isFinite(applied.at) ? new Date(applied.at).toISOString() : undefined, stage: applied.stage });
    else if (unapplied) out.push({ ...base, status: "not_applied", why: unapplied, line: `direction not applied: ${unapplied}` });
    else if (completed || sealFail) {
      const why = sealFail ? "it was read only at Seal, which refused the run" : inInbox ? "the run ended before a plan or implement session read it; it is still in .loki/HUMAN_INPUT.md, addressed to this run only, and the next run in this folder removes it unread" : "the run ended before a plan or implement session read it";
      out.push({ ...base, status: "not_applied", why, line: `direction not applied: ${why}`, still_in_inbox: inInbox });
    } else if (sent.get(d.id)?.refused) out.push({ ...base, status: "not_applied", why: sent.get(d.id)!.refused!, line: `direction not applied: ${sent.get(d.id)!.refused}` });
    else out.push({ ...base, status: "received", line: sent.has(d.id) && !sent.get(d.id)!.takenAt ? "direction received; its runner takes it within seconds" : "direction received", still_in_inbox: inInbox });
  }
  return out;
}

async function jsonBody(c: Context): Promise<{ ok: true; body: Rec } | { ok: false; status: 400 | 413; code: string; error: string }> {
  const text = await c.req.text();
  if (text.length > STEER_BODY_MAX) return { ok: false, status: 413, code: "body_too_large", error: `body over ${STEER_BODY_MAX} bytes` };
  if (text.trim() === "") return { ok: true, body: {} };
  try { const b = JSON.parse(text) as unknown; return b && typeof b === "object" && !Array.isArray(b) ? { ok: true, body: b as Rec } : { ok: false, status: 400, code: "invalid_json", error: "body must be a JSON object" }; } catch { return { ok: false, status: 400, code: "invalid_json", error: "invalid JSON" }; }
}

/** Why a run on a runner takes no direction now, or null. Read from the events its runner shipped; the runner looks again before it writes. */
function remoteRefusal(ctx: RouteCtx, source: string, run: string): { code: string; error: string } | null {
  const ev = loadEvents(ctx.db, source, run) as { type: string; stage: string | null; data: Rec }[];
  if (ev.some((e) => e.type === "run.completed")) return { code: "run_not_running", error: "the run is not running: the run has finished" };
  if (heldBy(ctx, source, run) === null) return { code: "run_not_running", error: "the run is not running: no runner is working on it now" };
  return lateReason(ev);
}
/** One direction for a run on a runner: written down, then sent with the runner's next heartbeat. */
function sendToRunner(ctx: RouteCtx, r: Feed, clean: Extract<Clean, { ok: true }>, reqId?: string): Delivery {
  const no = remoteRefusal(ctx, r.source, r.run);
  if (no) return { ok: false, status: 409, ...no };
  const before = ctx.db.select({ at: runNotes.createdAt, taken: runNotes.takenAt }).from(runNotes).where(and(eq(runNotes.sourceId, r.source), eq(runNotes.runId, r.run))).orderBy(asc(runNotes.createdAt)).all();
  const waiting = before.filter((n) => n.taken === null).length;
  if (waiting >= WAITING_MAX) return { ok: false, status: 409, code: "direction_pending", error: `${waiting} directions are waiting for this run; send the next one after it has read some` };
  const id = randomBytes(8).toString("hex");
  const org = ctx.db.select({ o: runs.orgId }).from(runs).where(and(eq(runs.sourceId, r.source), eq(runs.runId, r.run))).get()?.o ?? null;
  // they go to the run in the order they were given, also two of the same millisecond
  const at = new Date(Math.max(Date.now(), Date.parse(before.at(-1)?.at ?? "1970-01-01T00:00:00Z") + 1)).toISOString();
  const detail: Detail = { id, sha256: clean.sha256, chars: clean.chars, rev: 0, ...(reqId !== undefined ? { request_id: reqId } : {}), preview: redactSecrets(clean.text).slice(0, 200) };
  if (!audit(ctx.db, { kind: "run.steer", target: r.target, result: "ok", detail: JSON.stringify(detail) })) return { ok: false, status: 500, error: "the direction could not be recorded, so it was not sent", code: "audit_failed" };
  ctx.db.insert(runNotes).values({ id, orgId: org, sourceId: r.source, runId: r.run, actor: actorLabel(), body: clean.body, sha256: clean.sha256, createdAt: at }).run();
  return { ok: true, id, rev: 0 };
}
const WAITING_MAX = 20;
/** A signed-in person (tenancy), whose token the guard has checked for this run; the owner is told apart because theirs acts on this machine. */
const isPerson = (): boolean => { const a = currentActor(); return a !== null && a.kind !== "owner"; };

export function registerSteer(ctx: RouteCtx): void {
  const { act, db } = ctx;
  const people = ctx.tenancy ? ctx.app : act;
  type Guarded = { r: Resolved; c: Context; done: (status: number, result: string, body: Rec, detail?: string) => Response };
  const opened = (kind: string, c: Context): { done: Guarded["done"]; source: string; run: string } | Response => {
    const source = c.req.param("source") ?? "", run = c.req.param("run") ?? "", target = `${source}/${run}`.slice(0, 300);
    const done = (status: number, result: string, body: Rec, detail?: string): Response => { audit(db, { kind, target, result, detail: detail ?? (typeof body.code === "string" ? body.code : undefined) }); return c.json(body, status as 200); };
    const json = (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json");
    if (isPerson() ? !json : !ctx.local(c)) return done(403, "refused", { error: "loopback JSON requests only", code: "loopback_only" });
    if (!sameOrigin(c)) return done(403, "refused", { error: "origin not allowed", code: "origin_not_allowed" });
    return { done, source, run };
  };
  const guard = (kind: string, c: Context): Guarded | Response => {
    const o = opened(kind, c);
    if (o instanceof Response) return o;
    const r = resolveRun(db, o.source, o.run);
    if ("status" in r) return o.done(r.status, "refused", { error: r.error, code: r.code });
    return { r, c, done: o.done };
  };
  /** The run on this machine, or on a runner. */
  const find = (source: string, run: string): Feed | Fail => {
    const r = resolveRun(db, source, run);
    if (!("status" in r) || r.code !== "repo_not_local") return r;
    const there = ID.test(run) && db.select({ r: runs.runId }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get();
    return there && ctx.queue ? { source, run, target: `${source}/${run}`, lokiDir: null } : r;
  };

  people.post("/v1/runs/:source/:run/steer", async (c) => {
    const g = opened("run.steer", c);
    if (g instanceof Response) return g;
    const { done } = g;
    const r = find(g.source, g.run);
    if ("status" in r) return done(r.status, "refused", { error: r.error, code: r.code });
    const b = await jsonBody(c);
    if (!b.ok) return done(b.status, "refused", { error: b.error, code: b.code });
    const reqId = b.body.request_id;
    if (reqId !== undefined && (typeof reqId !== "string" || !REQUEST_ID.test(reqId))) return done(400, "refused", { error: "request_id must be 1 to 64 of A-Z a-z 0-9 . _ : -", code: "bad_request_id" });
    const clean = cleanSteerText(b.body.text);
    if (!clean.ok) return done(clean.status, "refused", { error: clean.error, code: clean.code });
    // A retry with the same request_id, or the same text while the first is still waiting, answers with the direction already sent.
    const prior = db.select().from(actions).where(and(eq(actions.kind, "run.steer"), eq(actions.target, r.target), eq(actions.result, "ok"))).all().map((a) => parseDetail(a.detail)).filter((d): d is Detail => d !== null);
    const inbox = r.lokiDir === null ? null : inboxState(r.lokiDir);
    const unread = new Set(db.select({ id: runNotes.id }).from(runNotes).where(and(eq(runNotes.sourceId, r.source), eq(runNotes.runId, r.run), isNull(runNotes.takenAt))).all().map((n) => n.id));
    const same = prior.find((d) => (typeof reqId === "string" && d.request_id === reqId) || (d.sha256 === clean.sha256 && (unread.has(d.id) || (inbox?.kind === "file" && inbox.sources.some((s) => isHubSource(s, d.id))))));
    if (same) {
      audit(db, { kind: "run.steer", target: r.target, result: "deduped", detail: same.id });
      const item = steerFeed(db, r).find((f) => f.id === same.id);
      return c.json({ ok: true, deduped: true, id: same.id, rev: same.rev, status: item?.status ?? "received", feed: `/v1/runs/${r.source}/${r.run}/steer` }, 200);
    }
    const id = typeof reqId === "string" ? reqId : undefined;
    const d = r.lokiDir === null ? sendToRunner(ctx, r, clean, id) : deliverDirection(db, r as Resolved, clean, actorLabel(), id);
    if (!d.ok) return d.code === "audit_failed" ? c.json({ error: d.error, code: d.code }, 500) : done(d.status, d.status === 500 ? "error" : "refused", { error: d.error, code: d.code });
    return c.json({ ok: true, id: d.id, rev: d.rev, status: "received", chars: clean.chars, applies: "before the run's next plan or implement session", feed: `/v1/runs/${r.source}/${r.run}/steer` }, 202);
  });

  people.get("/v1/runs/:source/:run/steer", (c) => {
    const person = isPerson();
    if (!person && !ctx.peerIsLoopback(c)) return c.json({ error: "loopback only", code: "loopback_only" }, 403);
    const r = find(c.req.param("source") ?? "", c.req.param("run") ?? "");
    if ("status" in r) return c.json({ error: r.error, code: r.code }, r.status);
    const may = !person || (currentActor() as ScopedActor).scopes.includes("runs:write");
    if (r.lokiDir === null) {
      const no = remoteRefusal(ctx, r.source, r.run);
      return c.json({ feed: steerFeed(db, r), can_steer: may && no === null, why_not: no?.code ?? (may ? null : "read_only"), can_stop_after_step: false });
    }
    const { runDir, lokiDir } = r as Resolved;
    const ev = runDirEvents(runDir), live = liveCheck(runDir, r.run, ev).ok, late = live ? lateReason(ev) : null, inbox = inboxState(lokiDir);
    return c.json({ feed: steerFeed(db, r), can_steer: may && live && !late && inbox.kind === "absent", why_not: !live ? "run_not_running" : late ? late.code : inbox.kind !== "absent" ? "direction_pending" : may ? null : "read_only", can_stop_after_step: !person && live && readRunControl(runDir) !== "cancel" });
  });

  act.post("/v1/runs/:source/:run/stop-after-step", async (c) => {
    const g = guard("run.stop_after_step", c);
    if (g instanceof Response) return g;
    const { r, done } = g;
    const b = await jsonBody(c);
    if (!b.ok) return done(b.status, "refused", { error: b.error, code: b.code });
    const ev = runDirEvents(r.runDir);
    const live = liveCheck(r.runDir, r.run, ev);
    if (!live.ok) return done(409, "refused", { error: `the run is not running: ${live.error}`, code: "run_not_running" });
    if (readRunControl(r.runDir) === "cancel") return done(200, "deduped", { ok: true, deduped: true, status: "requested", effect: "the run stops at its next stage boundary and completes as CANCELLED" });
    try { writeRunControl(r.runDir, "cancel", { by: actorLabel(), from: "hub" }); } catch (e) { return done(500, "error", { error: `could not write the stop request: ${(e as Error).message}`, code: "write_failed" }); }
    return done(202, "ok", { ok: true, status: "requested", effect: "the run stops at its next stage boundary and completes as CANCELLED" }, "cancel at next stage boundary");
  });
}
