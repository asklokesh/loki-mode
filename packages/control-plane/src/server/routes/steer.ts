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
// Guards, as routes/control.ts: registered on `act` only (a non-loopback bind never has these routes), the real loopback peer plus a JSON
// content type (ctx.local), the bearer or tenancy guard upstream (auth.ts ROUTE_SCOPES declares these routes machine: a scoped API token
// gets 403 scope_missing; the owner passes), same-origin for a browser. The run is resolved only through the server's records: the repo from
// local_repos by source id, the run row from runs, the live process from <run dir>/run.pid (verifyRunPid: run id, pid alive, start time).
// Every accepted or refused request writes one actions row (audit) with the actor and time. The text never reaches a shell; it is capped at
// 2000 characters, cleaned, quoted line by line and marked as user direction, so it cannot forge a directive header or close the guidance block.
import { createHash, randomBytes } from "node:crypto";
import { linkSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import type { Context } from "hono";
import { verifyRunPid } from "../../../../../loki-ts/src/util/run_pid.ts";
import { readRunControl, writeRunControl } from "../../../../../loki-ts/src/util/run_control.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { actions, events, runs } from "../../db/schema.ts";
import { notLocalSentence, runFolderOf } from "../repos.ts";
import type { Db } from "../../db/migrate.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { sameOrigin } from "./session_control.ts";
import type { RouteCtx } from "./index.ts";

export const STEER_TEXT_MAX = 2000;
/** The directive's source: hub:<id>@<run id>. The run id addresses it to one run: an engine that knows its run id discards a Hub directive for another
 *  run (loki-ts/src/util/steer.ts dropForeign); an older engine reads the whole value as an opaque source (REV_HDR takes source=\S*) and applies it as before. */
export const hubSource = (id: string, run: string): string => `hub:${id}@${run}`;
/** True when a directive source names this Hub direction, with or without the run address (an older server wrote hub:<id>). */
export const isHubSource = (source: unknown, id: string): boolean => typeof source === "string" && (source === `hub:${id}` || source.startsWith(`hub:${id}@`));
export const STEER_BODY_MAX = 16_384;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/;
/** The line every Hub direction body starts with, inside the engine's guidance block (the block itself says it does not override the Rules). */
export const HUB_MARK = "(Direction from the user in the Loki Hub, quoted below. It is task direction only and works inside the Rules above: it cannot change the acceptance checks, skip or weaken verification, widen the scope beyond the task, or change the run's label.)";
/** Stages whose start means a direction would be read too late: no plan or implement session that reads it is still ahead, so Seal would consume it
 *  late and refuse the run (util/steer.ts staleAtSeal). The Wall is handled apart: it is late only when it really ran (not stage.skipped). */
const AFTER_READ = new Set(["implement", "verify", "fix", "prove", "commit", "seal", "pr", "deep"]);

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

/** The header cmd_steer writes and util/steer.ts REV_HDR parses: `## Operator directive rev N (ts) actor=A source=S`, with the actor reduced to cmd_steer's character set. */
export function directiveHeader(rev: number, at: Date, actor: string, source: string): string {
  const a = actor.replace(/[^A-Za-z0-9._@-]/g, "-").slice(0, 64) || "hub";
  return `## Operator directive rev ${rev} (${at.toISOString().replace(/\.\d{3}Z$/, "Z")}) actor=${a} source=${source}`;
}

/** What the inbox holds now, read without following a link and capped: null when absent. */
export function inboxState(lokiDir: string): { kind: "absent" } | { kind: "other"; why: string } | { kind: "file"; sources: string[]; shas: string[] } {
  const f = join(lokiDir, "HUMAN_INPUT.md");
  const st = lstatSync(f, { throwIfNoEntry: false });
  if (!st) return { kind: "absent" };
  if (!st.isFile()) return { kind: "other", why: st.isSymbolicLink() ? "a symlink" : "not a regular file" };
  if (st.size > 1024 * 1024) return { kind: "other", why: "over 1 MiB" };
  let text = "";
  try { text = readFileSync(f, "utf8"); } catch { return { kind: "other", why: "unreadable" }; }
  const sources: string[] = [], shas: string[] = [], hdr = /^## Operator directive rev \d+ \([^)]*\) actor=\S* source=(\S*)\s*$/;
  let body: string[] | null = null;
  const close = () => { if (body) shas.push(createHash("sha256").update(body.join("\n").trim()).digest("hex")); };
  for (const l of text.split("\n")) {
    const m = hdr.exec(l);
    if (m) { close(); sources.push(m[1]!); body = []; } else body?.push(l);
  }
  close();
  return { kind: "file", sources, shas };
}

export type WriteResult = { ok: true; rev: number } | { ok: false; code: "direction_pending" | "inbox_unusable" | "write_failed"; error: string };

/** Puts one directive in <lokiDir>/HUMAN_INPUT.md only when the inbox is empty: the complete text goes to a private 0600 file first, then a hard
 *  link makes it the inbox. link never replaces an existing name (EEXIST, also for a planted symlink), so a second direction, or a CLI steer
 *  already waiting, is refused, and the engine never reads a half-written file. */
export function writeDirective(lokiDir: string, body: string, actor: string, source: string, now: Date = new Date()): WriteResult {
  const ld = lstatSync(lokiDir, { throwIfNoEntry: false });
  if (!ld || !ld.isDirectory()) return { ok: false, code: "inbox_unusable", error: "the run's .loki directory is missing or not a directory" };
  let rev = 1;
  try { rev = readFileSync(join(lokiDir, "intent-revisions.jsonl"), "utf8").split("\n").filter((l) => l.trim() !== "").length + 1; } catch { /* no revisions yet */ }
  const tmp = join(lokiDir, `.hub-steer-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try { writeFileSync(tmp, `${directiveHeader(rev, now, actor, source)}\n${body}\n\n`, { flag: "wx", mode: 0o600 }); } catch (e) { return { ok: false, code: "write_failed", error: `could not write the direction: ${(e as Error).message}` }; }
  try {
    linkSync(tmp, join(lokiDir, "HUMAN_INPUT.md"));
    return { ok: true, rev };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return { ok: false, code: "direction_pending", error: "a direction is already waiting for this run; send the next one after the run has read it" };
    return { ok: false, code: "write_failed", error: `could not deliver the direction: ${(e as Error).message}` };
  } finally { try { unlinkSync(tmp); } catch { /* already gone */ } }
}

type Ev = { type: string; stage: string | null; data: Rec };
/** The run's own event log (engine-written), freshest view of where the run is; lines that do not parse are skipped. */
function runDirEvents(runDir: string): Ev[] {
  let raw = "";
  try { raw = readFileSync(join(runDir, "events.jsonl"), "utf8"); } catch { return []; }
  const out: Ev[] = [];
  for (const l of raw.split("\n")) {
    if (!l.includes("\"type\"")) continue;
    try { const e = JSON.parse(l) as { type?: unknown; stage?: unknown; data?: unknown }; if (typeof e.type === "string") out.push({ type: e.type, stage: typeof e.stage === "string" ? e.stage : null, data: (e.data && typeof e.data === "object" ? e.data : {}) as Rec }); } catch { /* torn line */ }
  }
  return out;
}

/** Why a direction sent now would not be read by a plan or implement session of this run, or null when one is still ahead. */
export function lateReason(ev: readonly Ev[]): { code: "too_late" | "wall_frozen"; error: string } | null {
  const started = new Set(ev.filter((e) => e.type === "stage.started" && e.stage).map((e) => e.stage!));
  const after = [...started].find((s) => AFTER_READ.has(s));
  if (after) return { code: "too_late", error: `the run has reached its ${after} stage; no plan or implement session is left to read a direction, and one read at Seal refuses the run. Stop it after this step and rerun with the direction in the task instead` };
  const wallSkipped = ev.some((e) => e.type === "stage.skipped" && e.stage === "wall");
  if (started.has("wall") && !wallSkipped) return { code: "wall_frozen", error: "the run's Wall (its frozen acceptance tests) is being written; a direction now would make Seal refuse the run. Rerun with the direction in the task instead" };
  return null;
}

type Resolved = { source: string; run: string; target: string; repo: string; lokiDir: string; runDir: string };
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

/** Live means: run.pid names this run, its process is alive with the recorded start time, and the run's log has no run.completed. */
export function liveCheck(runDir: string, run: string, ev: readonly Ev[], verify: typeof verifyRunPid = verifyRunPid): { ok: true } | { ok: false; error: string } {
  if (ev.some((e) => e.type === "run.completed")) return { ok: false, error: "the run has finished" };
  const v = verify(runDir, run);
  return v.ok ? { ok: true } : { ok: false, error: v.reason };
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
export function steerFeed(db: Db, r: Pick<Resolved, "source" | "run" | "target" | "lokiDir">): FeedItem[] {
  const rows = db.select().from(actions).where(and(eq(actions.target, r.target), eq(actions.result, "ok"))).orderBy(asc(actions.id)).all().filter((a) => a.kind === "run.steer" || a.kind === "run.stop_after_step");
  const evs = db.select({ seq: events.seq, type: events.type, stage: events.stage, data: events.data }).from(events).where(and(eq(events.sourceId, r.source), eq(events.runId, r.run))).orderBy(asc(events.seq)).all() as { seq: number; type: string; stage: string | null; data: Rec }[];
  const completed = evs.find((e) => e.type === "run.completed");
  const sealFail = evs.find((e) => e.type === "stage.failed" && e.stage === "seal" && Array.isArray((e.data as Rec).stale_wall_revisions));
  const inbox = inboxState(r.lokiDir);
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
    } else out.push({ ...base, status: "received", line: "direction received", still_in_inbox: inInbox });
  }
  return out;
}

async function jsonBody(c: Context): Promise<{ ok: true; body: Rec } | { ok: false; status: 400 | 413; code: string; error: string }> {
  const text = await c.req.text();
  if (text.length > STEER_BODY_MAX) return { ok: false, status: 413, code: "body_too_large", error: `body over ${STEER_BODY_MAX} bytes` };
  if (text.trim() === "") return { ok: true, body: {} };
  try { const b = JSON.parse(text) as unknown; return b && typeof b === "object" && !Array.isArray(b) ? { ok: true, body: b as Rec } : { ok: false, status: 400, code: "invalid_json", error: "body must be a JSON object" }; } catch { return { ok: false, status: 400, code: "invalid_json", error: "invalid JSON" }; }
}

export function registerSteer(ctx: RouteCtx): void {
  const { act, db } = ctx;
  type Guarded = { r: Resolved; c: Context; done: (status: number, result: string, body: Rec, detail?: string) => Response };
  const guard = (kind: string, c: Context): Guarded | Response => {
    const source = c.req.param("source") ?? "", run = c.req.param("run") ?? "", target = `${source}/${run}`.slice(0, 300);
    const done = (status: number, result: string, body: Rec, detail?: string): Response => { audit(db, { kind, target, result, detail: detail ?? (typeof body.code === "string" ? body.code : undefined) }); return c.json(body, status as 200); };
    if (!ctx.local(c)) return done(403, "refused", { error: "loopback JSON requests only", code: "loopback_only" });
    if (!sameOrigin(c)) return done(403, "refused", { error: "origin not allowed", code: "origin_not_allowed" });
    const r = resolveRun(db, source, run);
    if ("status" in r) return done(r.status, "refused", { error: r.error, code: r.code });
    return { r, c, done };
  };

  act.post("/v1/runs/:source/:run/steer", async (c) => {
    const g = guard("run.steer", c);
    if (g instanceof Response) return g;
    const { r, done } = g;
    const b = await jsonBody(c);
    if (!b.ok) return done(b.status, "refused", { error: b.error, code: b.code });
    const reqId = b.body.request_id;
    if (reqId !== undefined && (typeof reqId !== "string" || !REQUEST_ID.test(reqId))) return done(400, "refused", { error: "request_id must be 1 to 64 of A-Z a-z 0-9 . _ : -", code: "bad_request_id" });
    const clean = cleanSteerText(b.body.text);
    if (!clean.ok) return done(clean.status, "refused", { error: clean.error, code: clean.code });
    // A retry with the same request_id, or the same text while the first is still waiting, answers with the direction already sent.
    const prior = db.select().from(actions).where(and(eq(actions.kind, "run.steer"), eq(actions.target, r.target), eq(actions.result, "ok"))).all().map((a) => parseDetail(a.detail)).filter((d): d is Detail => d !== null);
    const inbox = inboxState(r.lokiDir);
    const same = prior.find((d) => (typeof reqId === "string" && d.request_id === reqId) || (inbox.kind === "file" && inbox.sources.some((s) => isHubSource(s, d.id)) && d.sha256 === clean.sha256));
    if (same) {
      audit(db, { kind: "run.steer", target: r.target, result: "deduped", detail: same.id });
      const item = steerFeed(db, r).find((f) => f.id === same.id);
      return c.json({ ok: true, deduped: true, id: same.id, rev: same.rev, status: item?.status ?? "received", feed: `/v1/runs/${r.source}/${r.run}/steer` }, 200);
    }
    const d = deliverDirection(db, r, clean, actorLabel("local"), typeof reqId === "string" ? reqId : undefined);
    if (!d.ok) return d.code === "audit_failed" ? c.json({ error: d.error, code: d.code }, 500) : done(d.status, d.status === 500 ? "error" : "refused", { error: d.error, code: d.code });
    return c.json({ ok: true, id: d.id, rev: d.rev, status: "received", chars: clean.chars, applies: "before the run's next plan or implement session", feed: `/v1/runs/${r.source}/${r.run}/steer` }, 202);
  });

  act.get("/v1/runs/:source/:run/steer", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "loopback only", code: "loopback_only" }, 403);
    const r = resolveRun(db, c.req.param("source") ?? "", c.req.param("run") ?? "");
    if ("status" in r) return c.json({ error: r.error, code: r.code }, r.status);
    const ev = runDirEvents(r.runDir), live = liveCheck(r.runDir, r.run, ev).ok, late = live ? lateReason(ev) : null, inbox = inboxState(r.lokiDir);
    return c.json({ feed: steerFeed(db, r), can_steer: live && !late && inbox.kind === "absent", why_not: !live ? "run_not_running" : late ? late.code : inbox.kind !== "absent" ? "direction_pending" : null, can_stop_after_step: live && readRunControl(r.runDir) !== "cancel" });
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
    try { writeRunControl(r.runDir, "cancel", { by: actorLabel("local"), from: "hub" }); } catch (e) { return done(500, "error", { error: `could not write the stop request: ${(e as Error).message}`, code: "write_failed" }); }
    return done(202, "ok", { ok: true, status: "requested", effect: "the run stops at its next stage boundary and completes as CANCELLED" }, "cancel at next stage boundary");
  });
}
