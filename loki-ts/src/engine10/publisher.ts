// The action ledger (13.4.0 contract section 9): intent, look and result for the acts of a run that leave the machine (push, pull request, comment, status).
// Five steps per act: the intent row is on disk first, check on the line before the send, the send with its own time limit, a look at the real system,
// then the result row. Rows are appended to <runDir>/actions.jsonl, one write each, flushed before the send and after the result.
// An act whose send failed and whose look cannot tell is returned as unknown and is never sent again by this module.
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { maskOutbound } from "../util/redact.ts";
import { fullFlush } from "../util/full_flush.ts";

export type ActKind = "read" | "repeat_safe" | "takes_key" | "can_undo" | "cannot_undo";
export const ACTS = { "branch.push": "repeat_safe", "pr.open": "takes_key", "comment.post": "takes_key", "label.set": "repeat_safe", "status.set": "repeat_safe", "issue.comment": "takes_key", "comment.update": "repeat_safe", "pr.comment": "takes_key", "pr.reply": "takes_key", "chat.reply": "takes_key", "pr.merge": "takes_key", "deploy.run": "cannot_undo" } as const;
export type ActOutcome = "done" | "not_done" | "unknown";
export interface LedgerRow { v: 1; key: string; act: string; kind: ActKind; step: "intent" | "result"; run: string; target: string; at: string; revision?: string; outcome?: ActOutcome; detail?: Record<string, unknown> }
export const actionRevision = (value: unknown): string | undefined => typeof value === "string" && /^(?!0+$)[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value) ? value : undefined;

export const actKey = (run: string, step: string, intent: string): string => createHash("sha256").update(`${run}|${step}|${intent}`).digest("hex").slice(0, 32);
export const ledgerFile = (runDir: string): string => join(runDir, "actions.jsonl");

export function readLedger(runDir: string): LedgerRow[] {
  const f = ledgerFile(runDir);
  if (!existsSync(f)) return [];
  const rows: LedgerRow[] = [];
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line) as LedgerRow; if (r && r.v === 1 && typeof r.key === "string" && (r.step === "intent" || r.step === "result")) rows.push(r); } catch { /* a torn last line is skipped */ }
  }
  return rows;
}

/** An intent with no result, or whose last result is unknown: the acts a resume must not guess about. */
export function openIntents(runDir: string): LedgerRow[] {
  const last = new Map<string, { intent: LedgerRow | null; result: LedgerRow | null }>();
  for (const r of readLedger(runDir)) {
    const e = last.get(r.key) ?? { intent: null, result: null };
    if (r.step === "intent") { e.intent = r; e.result = null; } else e.result = r;
    last.set(r.key, e);
  }
  return [...last.values()].filter((e) => e.intent && (!e.result || e.result.outcome === "unknown")).map((e) => e.intent!);
}

export interface ActPlan<T> { run: string; runDir: string; act: string; step: string; intent: string; target: string; revision?: string; check: () => string | null; send: () => Promise<T> | T; look: () => Promise<ActOutcome> | ActOutcome; flush?: (fd: number) => void; /** Milliseconds the send may take; Infinity when the send has its own end (a deploy command). Default SEND_LIMIT_MS. */ limitMs?: number; emit?: (type: "act.intent" | "act.result", data: Record<string, unknown>) => void }
export type ActResult<T> = { outcome: "done"; value: T | null; repeated: boolean } | { outcome: "not_done"; why: string } | { outcome: "unknown"; why: string };

export const SEND_LIMIT_MS = 120_000;
const kindOf = (act: string): ActKind => (ACTS as Record<string, ActKind>)[act] ?? "cannot_undo";
const say = (e: unknown): string => maskOutbound(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);

function append(file: string, row: LedgerRow, flush: (fd: number) => void): void {
  const fd = openSync(file, "a+", 0o600);
  try {
    const size = fstatSync(fd).size, last = Buffer.alloc(1);
    const lead = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10 ? "\n" : ""; // a torn earlier row must not take this one with it
    writeSync(fd, `${lead}${JSON.stringify(row)}\n`); flush(fd);
  } finally { closeSync(fd); }
}

async function timed<T>(f: () => Promise<T> | T, ms: number): Promise<T> {
  if (!Number.isFinite(ms)) return await f();
  let t: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([Promise.resolve().then(f), new Promise<never>((_, no) => { t = setTimeout(() => no(new Error(`send timed out after ${ms} ms`)), ms); })]); } finally { if (t) clearTimeout(t); }
}

async function seen(p: { look: () => Promise<ActOutcome> | ActOutcome }): Promise<ActOutcome> {
  try { return await p.look(); } catch { return "unknown"; }
}

export async function publish<T>(p: ActPlan<T>): Promise<ActResult<T>> {
  const kind = kindOf(p.act), key = actKey(p.run, p.step, `${p.act}|${p.intent}`), flush = p.flush ?? ((fd: number) => { fullFlush(fd); });
  mkdirSync(p.runDir, { recursive: true });
  const file = ledgerFile(p.runDir), now = (): string => new Date().toISOString();
  const revision = actionRevision(p.revision), pin = revision ? { revision } : {};
  const row = (step: "intent" | "result", extra: Partial<LedgerRow> = {}): LedgerRow => ({ v: 1, key, act: p.act, kind, step, run: p.run, target: p.target, at: now(), ...pin, ...extra });
  const ev = (type: "act.intent" | "act.result", outcome?: ActOutcome): void => { try { p.emit?.(type, { key, act: p.act, target: p.target, ...pin, ...(outcome ? { outcome } : {}) }); } catch { /* an event never stops an act */ } };
  const finish = (outcome: ActOutcome, detail: Record<string, unknown>): void => { append(file, row("result", { outcome, detail }), flush); ev("act.result", outcome); };

  const prior = readLedger(p.runDir).filter((r) => r.key === key);
  const hadIntent = prior.some((r) => r.step === "intent"), last = prior.at(-1);
  if (hadIntent) {
    // This key was tried before: the real system is asked first, and a done act is never sent twice.
    const s = await seen(p), wasDone = last?.step === "result" && last.outcome === "done" && kind !== "repeat_safe" && kind !== "read";
    if (s === "done" || (wasDone && (s === "unknown" || kind === "cannot_undo"))) { finish("done", { repeated: true }); return { outcome: "done", value: null, repeated: true }; }
    const crashed = last?.step !== "result" || (last.outcome !== "done" && last.outcome !== "not_done");
    // An act that takes a key (one pull request per head, one comment per run marker) may go again once the real system was read and does not hold it;
    // a look that could not tell, and any act without a key, is never sent again by itself.
    if (crashed && kind !== "repeat_safe" && kind !== "read" && !(kind === "takes_key" && s === "not_done")) {
      const why = `an earlier try of ${p.act} on ${p.target} has no result and the system does not show it; it is not sent again by itself`;
      finish("unknown", { why }); return { outcome: "unknown", why };
    }
  }

  append(file, row("intent"), flush);
  ev("act.intent");
  const hold = p.check();
  if (hold) { finish("not_done", { why: say(hold), refused_by: "check" }); return { outcome: "not_done", why: hold }; }

  let value: T | null = null, failure = "";
  try { value = await timed(p.send, p.limitMs ?? SEND_LIMIT_MS); } catch (e) { failure = say(e); }
  const s = await seen(p);
  if (!failure) { finish("done", { looked: s }); return { outcome: "done", value, repeated: false }; }
  if (s === "done") { finish("done", { send_failed: failure, looked: s }); return { outcome: "done", value: null, repeated: false }; }
  if (s === "not_done" && kind === "repeat_safe") { finish("not_done", { why: failure, looked: s }); return { outcome: "not_done", why: failure }; }
  finish("unknown", { why: failure, looked: s });
  return { outcome: "unknown", why: failure };
}
