// New folder: runner/checkpoint.ts is the older state snapshot of one run; this folder keeps a run's work as bundles that can leave the machine.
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
