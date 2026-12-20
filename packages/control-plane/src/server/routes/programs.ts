// GOALS: the Hub reads a long goal (a program, `loki start --program`) and acts on it.
// New file: no route file owns a program. routes/steer.ts owns a direction to one run, routes/control.ts a run's stop and resume. routes/index.ts lists registerPrograms.
//
// No second store: the program's own record (<folder>/.loki/milestones/<id>.json) is the only truth. Reading goes through the CLI's own `loki status --json`
// in each folder; nothing is written to the Hub's database but the audit row every action leaves.
//
// GET  /v1/programs                { read_at, programs: Goal[], skipped: [{ repo, why }] }: one goal per folder this machine knows, the one `loki status` names there.
// GET  /v1/programs/:id            that Goal, and on each part `run`: the Hub's own row for the part's run, or null. ?repo=<name> when two folders hold the same goal.
// POST /v1/programs/:id/steer      { text, repo? }: one direction in the inbox `loki steer` writes; the goal's driver reads it before the next round (run_group.ts takeSteer).
// POST /v1/programs/:id/answer     { run_id, text } or { run_id, decide: true }: a part's question, answered in the goal's record as `loki answer <run>` does. The
//                                  run's own answer route cannot do it: it leaves a file only `loki answer` in a single run's folder reads, and no part is resumed by hand.
// POST /v1/programs/:id/stop       { repo? }: marks the goal stopped in its record, as `loki stop` does. No process is signalled: the driver reads it before the next part.
// Starting and continuing a goal is POST /v1/start with program: true (routes/start.ts).
//
// Guards: registered on `act` only (a non-loopback bind never has these routes), the real loopback peer, same-origin for a browser (a plain GET here starts a
// process), JSON for the actions, and the owner's scope (auth.ts ROUTE_SCOPES declares them machine).
import { spawn } from "node:child_process";
import { closeSync, constants, existsSync, openSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { inArray } from "drizzle-orm";
import type { Context } from "hono";
import { openProgramRecords, setProgramFields } from "../../../../../loki-ts/src/commands/control.ts";
import { DECIDE_ANSWER } from "../../../../../loki-ts/src/engine10/events.ts";
import { recordProgramAnswer } from "../../../../../loki-ts/src/features/blocked_answer.ts";
import { programRecordPath, programRunIds, type ProgramRecord } from "../../../../../loki-ts/src/features/speed/run_group.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { registeredCheckouts } from "../../../../../loki-ts/src/util/repo_record.ts";
import { liveRuns } from "../../../../../loki-ts/src/util/run_control.ts";
import { readIntentRevisions } from "../../../../../loki-ts/src/util/steer.ts";
import type { Db } from "../../db/migrate.ts";
import { localRepos, runs } from "../../db/schema.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { managedWorktree } from "../repos.ts";
import { displayFor, parseRun } from "../runs.ts";
import { childEnv, registryRepos } from "../spawn.ts";
import { sameOrigin } from "./session_control.ts";
import { cleanSteerText, directiveHeader, hubSource, inboxState, STEER_BODY_MAX, writeDirective, type Clean } from "./steer.ts";
import type { RouteCtx } from "./index.ts";

export const STATUS_TIMEOUT_MS = 25_000, STATUS_AT_ONCE = 4, STATUS_KEEP_MS = 5_000;
const ID = /^[0-9a-f]{16}$/, MAX_OUT = 16 * 1024 * 1024;
type Rec = Record<string, unknown>;
export interface Checkout { dir: string; name: string }
/** What one folder answered: its goal (null: it has none), or the sentence saying why it could not be read. */
export type Answer = { program: Rec | null } | { why: string };

/** Every folder on this machine that may hold a goal: the ones this Hub discovered, the registered projects, and every folder a `loki start` ran in (so a new
 *  clone is found before the Hub is restarted). Existing folders only, each once; Loki's own worktrees hold parts, never a goal. */
export function goalCheckouts(db: Db, repoDir: string): Checkout[] {
  const out = new Map<string, Checkout>();
  const add = (p: string, name?: string): void => { try { const dir = realpathSync(p); if (!out.has(dir) && statSync(dir).isDirectory()) out.set(dir, { dir, name: name ?? basename(dir) }); } catch { /* moved or deleted */ } };
  for (const r of db.select({ p: localRepos.realpath, n: localRepos.name }).from(localRepos).all()) add(r.p, r.n);
  for (const p of [repoDir, ...registryRepos(), ...registeredCheckouts()]) add(p);
  return [...out.values()].filter((c) => existsSync(join(c.dir, ".loki", "milestones")) && !managedWorktree(c.dir)).sort((a, b) => a.name.localeCompare(b.name) || a.dir.localeCompare(b.dir));
}
/** The one folder named `repo` whose record is for this goal, so a continued goal starts where it was even when two folders share a name; else null. */
export function goalFolder(db: Db, repoDir: string, repo: string, goal: string): string | null {
  const hits = goalCheckouts(db, repoDir).filter((c) => c.name === repo && existsSync(programRecordPath(c.dir, goal)));
  return hits.length === 1 ? hits[0]!.dir : null;
}

/** `loki status --json` in one folder: fixed argv, no shell, no Hub secrets. Never rejects; what went wrong is a sentence for a person. */
export function askStatus(bin: string, dir: string, timeoutMs = STATUS_TIMEOUT_MS): Promise<Answer> {
  return new Promise((resolve) => {
    let out = "", err = "", done = false, timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (a: Answer): void => { if (!done) { done = true; clearTimeout(timer); resolve(a); } };
    const env = { ...childEnv(), LOKI_CONTROL: "0" }; // the child need not look for this Hub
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
      const said = redactSecrets(err.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")).split("\n").map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 300);
      finish({ why: code ? `Loki could not read that folder${said ? `: ${said}` : "."}` : "Loki's answer there could not be read. Run loki status in that folder to see why." });
    });
  });
}

/** One reader per Hub: at most STATUS_AT_ONCE folders are asked at a time however many pages are open, a question on its way is shared, and its answer is
 *  kept STATUS_KEEP_MS after it came (so a slow folder is never asked twice at once). forget() is called after an action, so the next page sees its effect. */
export function statusReader(ask: (dir: string) => Promise<Answer>, now: () => number = Date.now): { read: (dir: string) => Promise<Answer>; forget: (dir: string) => void } {
  const kept = new Map<string, { p: Promise<Answer>; at: number | null }>(), waiting: (() => void)[] = [];
  let active = 0;
  const turn = async (dir: string): Promise<Answer> => {
    if (active >= STATUS_AT_ONCE) await new Promise<void>((go) => waiting.push(go)); else active++; // a finished one hands its place to the next in line
    try { return await ask(dir); } finally { const next = waiting.shift(); if (next) next(); else active--; }
  };
  return {
    read: (dir) => {
      const hit = kept.get(dir);
      if (hit && (hit.at === null || now() - hit.at < STATUS_KEEP_MS)) return hit.p;
      const e: { p: Promise<Answer>; at: number | null } = { p: turn(dir), at: null };
      kept.set(dir, e); void e.p.then(() => { e.at = now(); }, () => { if (kept.get(dir) === e) kept.delete(dir); });
      return e.p;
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
    out.set(row.runId, { source_id: r.source_id, run_id: r.run_id, label: displayFor(db, r.source_id, r.run_id, r.effective_verdict).display_label, status: r.status, cost_usd: r.cost_usd, pr_url: r.pr_url, link: `#run/${encodeURIComponent(r.source_id)}/${encodeURIComponent(r.run_id)}` });
  }
  return out;
}

const NOT_HERE = "This goal is not on this machine. Its folder may have been moved or removed, or it was started on another machine.";
type Found = Checkout & { path: string; rec: Rec; complete: boolean };
type Fail = { status: 404 | 409; code: string; error: string };
/** The goal's record, found by its id in the folders this machine knows. The same goal text in two folders is two goals with one id: say which, never guess. */
function locate(db: Db, repoDir: string, id: string, repo?: string): Found | Fail {
  const hits: Found[] = [];
  if (ID.test(id)) for (const c of goalCheckouts(db, repoDir)) {
    const path = join(c.dir, ".loki", "milestones", `${id}.json`);
    try { const rec = JSON.parse(readFileSync(path, "utf8")) as Rec; if (Array.isArray(rec.waves) && Array.isArray(rec.acceptance) && typeof rec.goal === "string") hits.push({ ...c, path, rec, complete: rec.complete === true }); } catch { /* not a goal of this folder */ }
  }
  const of = repo ? hits.filter((h) => h.name === repo) : hits;
  if (of.length === 1) return of[0]!;
  if (!of.length) return { status: 404, code: "goal_not_found", error: NOT_HERE };
  return { status: 409, code: "goal_in_two_folders", error: `This goal is in ${of.length} folders on this machine (${of.map((h) => h.name).join(", ")}). Open it from the list, or use loki in the folder you mean.` };
}
/** Why a message or an answer would not reach this goal now, or null. Both are read by the goal that goes on in the folder, so it must be this one. */
function unheard(f: Found, id: string, what: "message" | "answer"): { code: string; error: string } | null {
  if (f.complete) return { code: "goal_finished", error: `This goal is finished, so nothing would read your ${what}. Start a new goal for what is left.` };
  if (f.rec.wanted === "stopped") return { code: "goal_stopped", error: `This goal is stopped, so nothing would read your ${what}. Continue the goal first, then send it.` };
  const next = openProgramRecords(f.dir).find((p) => p.rec.wanted !== "stopped");
  return next && basename(next.path) === `${id}.json` ? null : { code: "goal_not_current", error: `A newer goal is open in ${f.name}, and it would read your ${what} instead of this one. Finish or stop that one first.` };
}

/** One direction into the goal's inbox, as `loki steer` adds one: the first makes the file, a later one is added under it, and all are read together before
 *  the next round. It is addressed to the goal's driver, so a single run started in this folder later sets it aside unread instead of taking it as its own. */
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
  const goalOf = (c: Checkout, p: Rec): Rec => {
    let rec: Rec = {}; try { rec = JSON.parse(readFileSync(join(c.dir, ".loki", "milestones", `${String(p.program_id)}.json`), "utf8")) as Rec; } catch { /* only the status is known */ }
    return { wanted: rec.wanted ?? null, stop_reason: rec.stop_reason ?? null, ...p, repo: c.name, change_id: `program-${String(p.program_id)}` };
  };

  act.get("/v1/programs", async (c) => {
    const no = refuse(c); if (no) return no;
    const programs: Rec[] = [], skipped: { repo: string; why: string }[] = [], at = goalCheckouts(db, repoDir);
    (await Promise.all(at.map((x) => status.read(x.dir)))).forEach((a, i) => { if ("why" in a) skipped.push({ repo: at[i]!.name, why: a.why }); else if (a.program) programs.push(goalOf(at[i]!, a.program)); });
    return c.json({ read_at: new Date().toISOString(), programs, skipped });
  });

  act.get("/v1/programs/:id", async (c) => {
    const no = refuse(c); if (no) return no;
    const id = c.req.param("id") ?? "", f = locate(db, repoDir, id, c.req.query("repo"));
    if ("error" in f) return c.json({ error: f.error, code: f.code }, f.status);
    const a = await status.read(f.dir);
    if ("why" in a) return c.json({ error: a.why, code: "status_failed" }, 502);
    if (a.program?.program_id !== id && !f.complete && f.rec.wanted === "stopped") return c.json({ error: `This goal is stopped${typeof f.rec.stop_reason === "string" && f.rec.stop_reason ? ` (${f.rec.stop_reason})` : ""}. Start it again from New work with the same words, as a long goal, and it goes on from where it was.`, code: "goal_stopped" }, 409);
    if (a.program?.program_id !== id) return c.json({ error: `Loki shows one goal for each folder, and in ${f.name} that is not this one any more. Its record is kept there in .loki/milestones/${id}.json.`, code: "goal_not_current" }, 404);
    const g = goalOf(f, a.program), parts = Array.isArray(g.parts) ? g.parts as Rec[] : [], by = partRuns(db, parts.flatMap((p) => (typeof p.run_id === "string" ? [p.run_id] : [])), String(g.change_id));
    return c.json({ ...g, read_at: new Date().toISOString(), parts: parts.map((p) => ({ ...p, run: (typeof p.run_id === "string" ? by.get(p.run_id) : undefined) ?? null })) });
  });

  type Acting = { c: Context; id: string; f: Found; body: Rec; done: (status: number, result: string, body: Rec, detail?: string) => Response };
  const action = (kind: "steer" | "answer" | "stop", run: (a: Acting) => Promise<Response> | Response): void => {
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

  action("steer", ({ id, f, body, done }) => {
    const clean = cleanSteerText(body.text);
    if (!clean.ok) return done(clean.status, "refused", { error: clean.code === "text_too_long" ? "Your message is over 2000 characters, so nothing was sent. Shorten it and send it again." : "Write something first.", code: clean.code });
    const no = unheard(f, id, "message"); if (no) return done(409, "refused", no);
    if (liveRuns(join(f.dir, ".loki", "runs")).some((r) => r.id !== `prog-${id}`)) return done(409, "refused", { error: `Another run is working in ${f.name} right now, and it would pick up your message instead of this goal. Send it once that run has finished.`, code: "single_run_live" });
    const r = tellGoal(f.dir, id, clean, actorLabel("local"), hubSource(clean.sha256.slice(0, 16), `prog-${id}`));
    if (!r.ok) return done(r.status, r.status === 500 ? "error" : "refused", { error: r.error, code: r.code });
    status.forget(f.dir);
    const applies = driving(f, id) ? "Read before the next round of parts." : "Nothing is working on this goal now. It is read when the goal goes on, before the next round of parts.";
    return done(r.rev === null ? 200 : 202, r.rev === null ? "deduped" : "ok", { ok: true, ...(r.rev === null ? { deduped: true } : { rev: r.rev }), applies }, JSON.stringify({ sha256: clean.sha256, chars: clean.chars, rev: r.rev, preview: redactSecrets(clean.text).slice(0, 200) }));
  });

  action("answer", async ({ id, f, body, done }) => {
    const no = unheard(f, id, "answer"); if (no) return done(409, "refused", no);
    const run = typeof body.run_id === "string" ? body.run_id : "", rec = f.rec as unknown as ProgramRecord;
    const part = programRunIds(rec).has(run) ? rec.waves.flatMap((w) => Object.values(w.parts)).findLast((p) => p.run_id === run) : undefined;
    if (!part) return done(404, "refused", { error: "That question does not belong to this goal any more. Reload the page to see what is open.", code: "part_not_found" });
    const clean: Clean = body.decide === true ? { ok: true, text: DECIDE_ANSWER, body: "", sha256: "", chars: 0 } : cleanSteerText(body.text);
    if (!clean.ok) return done(clean.status, "refused", { error: clean.code === "text_too_long" ? "Your answer is over 2000 characters, so nothing was sent. Shorten it and send it again." : "Write an answer first.", code: clean.code });
    const source = `loki answer ${run} (part ${part.id})`, same = (Array.isArray(rec.answers) ? rec.answers : []).some((a) => a.source === source && a.text === clean.text);
    const r = same ? null : await recordProgramAnswer(f.dir, clean.text, source);
    if (typeof r === "string") return done(500, "error", { error: "Your answer could not be written in the goal's record, so nothing was sent. Send it again.", code: "write_failed" }, r);
    status.forget(f.dir);
    const applies = driving(f, id) ? "Read before the next round of parts. Other parts go on." : "Nothing is working on this goal now. Continue the goal, and it reads your answer before the next round of parts.";
    return done(200, same ? "deduped" : "ok", { ok: true, ...(same ? { deduped: true } : {}), part: part.id, applies }, JSON.stringify({ run, part: part.id, preview: redactSecrets(clean.text).slice(0, 200) }));
  });

  action("stop", ({ id, f, done }) => {
    if (f.complete) return done(409, "refused", { error: "This goal is finished, so there is nothing to stop.", code: "goal_finished" });
    const effect = driving(f, id) ? "No new part starts. A part that is running now finishes its own work first." : "Nothing was working on this goal. It stays stopped until you continue it.";
    if (f.rec.wanted === "stopped") return done(200, "deduped", { ok: true, deduped: true, effect });
    if (!setProgramFields(f.path, f.rec.spec_sha256, { wanted: "stopped", stop_reason: "stopped by you in the Loki Hub" })) return done(500, "error", { error: "The goal's record could not be written, so it was not stopped. Try again.", code: "write_failed" });
    status.forget(f.dir);
    return done(200, "ok", { ok: true, effect });
  });
}
