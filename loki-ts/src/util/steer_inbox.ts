// The inbox a running run reads its directions from (.loki/HUMAN_INPUT.md), written from outside the run: by the Hub for a run on its own machine
// (packages/control-plane routes/steer.ts), and by a runner for a direction the Hub sent it with a heartbeat (#1030). New file: util/steer.ts is the engine's
// reading side; these were in the Hub's route file, which a runner cannot load without the Hub's database.
import { createHash, randomBytes } from "node:crypto";
import { linkSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyRunPid } from "./run_pid.ts";

/** The directive's source: hub:<id>@<run id>. The run id addresses it to one run: an engine that knows its run id discards a Hub directive for another
 *  run (loki-ts/src/util/steer.ts dropForeign); an older engine reads the whole value as an opaque source (REV_HDR takes source=\S*) and applies it as before. */
export const hubSource = (id: string, run: string): string => `hub:${id}@${run}`;
/** True when a directive source names this Hub direction, with or without the run address (an older server wrote hub:<id>). */
export const isHubSource = (source: unknown, id: string): boolean => typeof source === "string" && (source === `hub:${id}` || source.startsWith(`hub:${id}@`));

/** Stages whose start means a direction would be read too late: no plan or implement session that reads it is still ahead, so Seal would consume it
 *  late and refuse the run (util/steer.ts staleAtSeal). The Wall is handled apart: it is late only when it really ran (not stage.skipped). */
const AFTER_READ = new Set(["implement", "verify", "fix", "prove", "commit", "seal", "pr", "deep"]);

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

export type Ev = { type: string; stage: string | null; data: Record<string, unknown> };
/** The run's own event log (engine-written), freshest view of where the run is; lines that do not parse are skipped. */
export function runDirEvents(runDir: string): Ev[] {
  let raw = "";
  try { raw = readFileSync(join(runDir, "events.jsonl"), "utf8"); } catch { return []; }
  const out: Ev[] = [];
  for (const l of raw.split("\n")) {
    if (!l.includes("\"type\"")) continue;
    try { const e = JSON.parse(l) as { type?: unknown; stage?: unknown; data?: unknown }; if (typeof e.type === "string") out.push({ type: e.type, stage: typeof e.stage === "string" ? e.stage : null, data: (e.data && typeof e.data === "object" ? e.data : {}) as Record<string, unknown> }); } catch { /* torn line */ }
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

/** Live means: run.pid names this run, its process is alive with the recorded start time, and the run's log has no run.completed. */
export function liveCheck(runDir: string, run: string, ev: readonly Ev[], verify: typeof verifyRunPid = verifyRunPid): { ok: true } | { ok: false; error: string } {
  if (ev.some((e) => e.type === "run.completed")) return { ok: false, error: "the run has finished" };
  const v = verify(runDir, run);
  return v.ok ? { ok: true } : { ok: false, error: v.reason };
}

/** A direction a person gave in the Hub for a run a runner has. body is cleaned and quoted by the Hub (cleanSteerText). */
export interface Note { id: string; run: string; actor: string; body: string }
export const isNote = (v: unknown): v is Note => {
  const n = (v ?? {}) as Partial<Note>;
  return typeof n.id === "string" && /^[0-9a-f]{16}$/.test(n.id) && typeof n.run === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(n.run) && typeof n.actor === "string" && typeof n.body === "string" && n.body.length <= 20_000;
};
/** Puts a direction where the run reads it. "done": it is there, or the run has read it; "later": another one is still waiting to be read, or the run has not
 *  started yet; why: it can never be read. Asking again with the same direction writes nothing twice. */
export function deliverNote(lokiDir: string, n: Note): "done" | "later" | { why: string } {
  const inbox = inboxState(lokiDir);
  if (inbox.kind === "file" && inbox.sources.some((s) => isHubSource(s, n.id))) return "done";
  try {
    if (readFileSync(join(lokiDir, "intent-revisions.jsonl"), "utf8").includes(`"source":"${hubSource(n.id, n.run)}"`)) return "done";
  } catch { /* no direction was read here yet */ }
  const runDir = join(lokiDir, "runs", n.run);
  const ev = runDirEvents(runDir);
  if (ev.length === 0) return "later";
  if (ev.some((e) => e.type === "run.completed")) return { why: "the run had ended when it reached the runner" };
  const late = lateReason(ev);
  if (late) return { why: late.error };
  if (!liveCheck(runDir, n.run, ev).ok || inbox.kind === "file") return "later";
  if (inbox.kind === "other") return { why: `.loki/HUMAN_INPUT.md on the runner is ${inbox.why}` };
  const w = writeDirective(lokiDir, n.body, n.actor, hubSource(n.id, n.run));
  return w.ok ? "done" : w.code === "direction_pending" ? "later" : { why: w.error };
}
