// New: keeps a checkpoint (a bundle) on this machine first, scans it, and only then lets it leave the machine.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fullFlush } from "../../util/full_flush.ts";
import { scanCommit } from "./bundle.ts";
import { checkpointDir, checkpointName, type CheckpointStore } from "./types.ts";

export interface CheckpointRow { v: 1; run: string; attempt: string; n: number; commit: string; bytes: number; at: string; local: string; store: string | null; stored_at: string | null; held: string | null }
export const checkpointsFile = (runDir: string): string => join(runDir, "checkpoints.jsonl");

export function readCheckpoints(runDir: string): CheckpointRow[] {
  let text = "";
  try { text = readFileSync(checkpointsFile(runDir), "utf8"); } catch { return []; }
  const rows: CheckpointRow[] = [];
  for (const l of text.split("\n")) { if (!l.trim()) continue; try { const r = JSON.parse(l) as CheckpointRow; if (r && typeof r.run === "string" && typeof r.n === "number") rows.push(r); } catch { /* a torn last line */ } }
  return rows;
}

export async function saveCheckpoint(o: { run: string; attempt: string; runDir: string; bareDir: string; commit: string; base: string | null; bytes: Uint8Array; store: CheckpointStore | null; now?: () => Date }): Promise<CheckpointRow> {
  const now = o.now ?? ((): Date => new Date()), n = readCheckpoints(o.runDir).filter((r) => r.attempt === o.attempt).reduce((m, r) => Math.max(m, r.n), 0) + 1;
  const dir = checkpointDir(o.runDir, o.attempt), local = join(dir, `${n}.bundle`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(local, o.bytes, { mode: 0o600 });
  { const fd = openSync(local, "r"); try { fullFlush(fd); } finally { closeSync(fd); } }
  const row: CheckpointRow = { v: 1, run: o.run, attempt: o.attempt, n, commit: o.commit, bytes: o.bytes.length, at: now().toISOString(), local, store: o.store ? o.store.where : null, stored_at: null, held: null };
  const scan = await scanCommit(o.bareDir, o.commit, o.base);
  if (!scan.clean) {
    const files = [...new Set(scan.hits.map((h) => h.file))].slice(0, 5).join(", ");
    row.held = `a secret was found in ${files}; the checkpoint stays on this machine`;
  } else if (o.store) {
    try { await o.store.put(checkpointName(o.run, o.attempt, n), o.bytes); row.stored_at = now().toISOString(); } catch { /* tried again with the next checkpoint */ }
  }
  const f = checkpointsFile(o.runDir);
  if (!existsSync(f)) writeFileSync(f, "", { mode: 0o600 });
  appendFileSync(f, `${JSON.stringify(row)}\n`);
  { const fd = openSync(f, "r"); try { fullFlush(fd); } finally { closeSync(fd); } }
  return row;
}

const ago = (ms: number): string => { const m = Math.max(0, Math.floor(ms / 60_000)); if (m < 60) return `${m} ${m === 1 ? "minute" : "minutes"}`; const h = Math.floor(m / 60); return `${h} ${h === 1 ? "hour" : "hours"}`; };
const clock = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;
export function checkpointLine(rows: readonly CheckpointRow[], now: Date, store: Pick<CheckpointStore, "where"> | null): string {
  const last = rows[rows.length - 1];
  if (!last) return "No checkpoint yet.";
  const age = ago(now.getTime() - Date.parse(last.at));
  if (last.held) return `Last checkpoint ${age} ago, kept on this machine: ${last.held}.`;
  if (last.stored_at) return `Last checkpoint ${age} ago, kept at ${store?.where ?? last.store ?? "the store"}.`;
  const earlier = [...rows].reverse().find((r) => r.stored_at);
  if (earlier) return `Last checkpoint ${age} ago; not saved off this machine since ${clock(earlier.stored_at!)}.`;
  return `Last checkpoint ${age} ago, on this machine only.`;
}

/** Not called by anything yet: resume on another machine from the store is not joined in 13.6.0. */
export async function latestCheckpoint(store: CheckpointStore, run: string): Promise<{ name: string; bytes: Uint8Array } | null> {
  const all = await store.list(`runs/${run}/`);
  if (!all.length) return null;
  const top = [...all].sort((a, b) => (a.at === b.at ? (a.name < b.name ? -1 : 1) : a.at < b.at ? -1 : 1))[all.length - 1]!;
  const bytes = await store.get(top.name);
  return bytes ? { name: top.name, bytes } : null;
}
