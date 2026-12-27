// Typed hook slots filled at startup by the extension layer (registerContrib). Core never imports it; an empty slot means the feature is absent and core falls back to its pre-feature behavior.
import type { OuterHooks } from "../util/safe_types.ts";
import type { TaskReading } from "../util/intent_card.ts";
import type { CostRecords, ReceiptTime, RunContext, StageName } from "./types.ts";
type Rec = Record<string, unknown>;

export interface Hooks {
  time?: { build(ctx: RunContext, stages: Partial<Record<StageName, number>>, firstMs: number | null): ReceiptTime; firstEventMs(path: string): number | null; reconciled(t: ReceiptTime | undefined): number | null };
  costRecords?: { resumeVerdicts(r: { iter: string; rec: Rec }[]): { ambiguous: string[]; separate: string[]; delta: Record<string, Rec> }; build(r: { iter: string; rec: Rec }[], expected: number, ambiguous: string[], separate: string[], delta?: string[]): CostRecords };
  effort?: { resolve(stage: string, optsEffort: string | undefined): string | undefined; fix(info?: { model?: string; envOnly?: boolean }): string; caps?(stage: string, model: string): { turns?: number; newTokens?: number; noEditByTurn?: number } | undefined };
  wall?: { snapshotTree(repoDir: string, signal: AbortSignal): Promise<string | null>; changedSinceBase(repoDir: string, baseSha: string): string[] | null; manifests: RegExp };
  sealed?(runDir: string, receipt: { run_id: string; provider: string; model: string; receipt_sha256: string; cost?: { per_model?: Record<string, unknown> } }): void; // after the receipt files are final; failures never reach the seal
  runtimeEvidence?(task: string): Rec | null;
  taskTests?(task: string, repoDir: string): string[]; // the files that hold, byte for byte, a test the request writes; an empty slot credits them to the change
  scaffold?(repoDir: string, baseSha: string, task: string, summary: string, reading?: TaskReading): Rec | null; // zero-model release-note fragment, run once on the implemented tree right before the first verify; null when off or nothing written
  standards?(p: { repoDir: string; runDir: string; baseSha: string; budgetS: number; changed: () => string[]; emit: (type: string, data: Rec) => void }): Promise<void> | null; // D1 standards packs: after the build, right before seal; null (synchronously, nothing awaited) when no pack is configured; reported only (events), never an output, the verdict or the label
}
export const hooks: Hooks = {};
/** Outer-process listeners the extension layer fills (registerContrib): a session's seat, what it is told, and what the outside saw of it. */
export const outer: OuterHooks = { sessionEnv: [], outerOnlyEnv: [], sessionEnded: [], appended: [], runEnded: [] };
/** D1: wait for a hook's promise at most `ms`; never rejects. "error" when it rejected, "timeout" when it did not settle in time (the caller goes on;
 *  a command check still running is killed by its own timeout, which is never longer than the time it was given). */
export function settleWithin(p: Promise<unknown>, ms: number): Promise<"done" | "error" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<"timeout">((res) => { timer = setTimeout(() => res("timeout"), Math.max(0, ms)); });
  return Promise.race([p.then(() => "done" as const, () => "error" as const), t]).finally(() => { if (timer) clearTimeout(timer); });
}
