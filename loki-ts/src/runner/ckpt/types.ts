// New folder: runner/checkpoint.ts is the older state snapshot of one run; this folder keeps a run's work as bundles that can leave the machine.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface CheckpointStore {
  readonly kind: "folder" | "s3";
  readonly where: string; // never holds a credential
  put(name: string, bytes: Uint8Array): Promise<void>;
  get(name: string): Promise<Uint8Array | null>;
  list(prefix: string): Promise<{ name: string; bytes: number; at: string }[]>;
  delete(name: string): Promise<void>;
}
export const checkpointName = (run: string, attempt: string, n: number): string => `runs/${run}/${attempt}/${String(n).padStart(4, "0")}.bundle`;
const NAME_RE = /^[A-Za-z0-9._/-]+$/;
/** A name is [A-Za-z0-9._/-]+ with no "..", no leading slash and no empty part; null when fine, else one plain line. */
export function nameProblem(name: string): string | null {
  if (!NAME_RE.test(name) || name.includes("..") || name.startsWith("/") || name.includes("//")) return `the name ${JSON.stringify(name.slice(0, 80))} is not allowed for a checkpoint`;
  return null;
}
export const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && Buffer.compare(a, b) === 0;
export const refusedOverwrite = (name: string): Error => new Error(`checkpoint ${name} already exists with other bytes; a name belongs to one attempt`);
export const checkpointDir = (runDir: string, attempt: string): string => join(runDir, "checkpoints", attempt);

export interface CheckpointRow { v: 1; run: string; attempt: string; n: number; commit: string; bytes: number; at: string; local: string; store: string | null; stored_at: string | null; held: string | null }
export const checkpointsFile = (runDir: string): string => join(runDir, "checkpoints.jsonl");

export function readCheckpoints(runDir: string): CheckpointRow[] {
  let text = "";
  try { text = readFileSync(checkpointsFile(runDir), "utf8"); } catch { return []; }
  const rows: CheckpointRow[] = [];
  for (const l of text.split("\n")) { if (!l.trim()) continue; try { const r = JSON.parse(l) as CheckpointRow; if (r && typeof r.run === "string" && typeof r.n === "number") rows.push(r); } catch { /* a torn last line */ } }
  return rows;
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
