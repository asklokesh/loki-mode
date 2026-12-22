// The box driver contract: where a run's box lives is one of two drivers (container.ts, kubernetes.ts) behind these twelve calls and nine flags.
// New file: no file owned where a box runs; session.ts starts one docker run per session and nothing listed, renewed or ended boxes.
import type { BoxLabels } from "./labels.ts";

export type Isolation = "none" | "container" | "user-space-kernel" | "microvm" | "vm";
export type CpuKind = "arm64" | "x86_64";
export interface BoxFlags { isolation: Isolation; max_life_seconds: number | null; end_notice_seconds: number; cpu_kinds: CpuKind[]; docker_inside: boolean; egress_pin: boolean; can_list: "all" | "this-machine" | "no"; ambient_identity: string | null; box_can_change_its_network: boolean }
export interface BoxSpec { key: string; image: string; size: { cpu: number; memory_mb: number; disk_mb?: number }; cpu_kind: CpuKind; labels: BoxLabels; end_time: string; env?: Record<string, string>; network?: "none" | { gate: string } }
export interface Box { id: string; key: string | null; kind: "box" | "disk"; state: "starting" | "running" | "stopped" | "gone"; labels: Record<string, string>; end_time: string | null; isolation: Isolation | null }
export interface Job { id: string; box: string }
export interface JobStatus { state: "running" | "exited" | "lost"; exit_code: number | null }
export class BoxError extends Error {
  constructor(readonly code: "unsupported" | "not_found" | "refused" | "unreachable" | "invalid", message: string) {
    super(message);
    this.name = "BoxError";
  }
}
export type Exec = (argv: string[], o?: { stdin?: Uint8Array; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Promise<{ code: number | null; stdout: Uint8Array; stderr: string }>;
export interface BoxDriver {
  readonly name: "container" | "kubernetes";
  capabilities(): Promise<BoxFlags>;
  create(spec: BoxSpec): Promise<Box>;
  get(box: string): Promise<Box | null>;
  list(kind: "box" | "disk", labels: Partial<BoxLabels>): Promise<Box[]>;
  run(box: string, command: string[], detached: true): Promise<Job>;
  status(job: Job): Promise<JobStatus>;
  logs(job: Job, offset: number): Promise<{ text: string; next: number }>;
  put(box: string, tar: Uint8Array, dir: string): Promise<void>;
  fetch(box: string, path: string): Promise<Uint8Array>;
  renew(box: string, end_time: string): Promise<void>;
  stop(box: string): Promise<void>;
  delete(box: string): Promise<void>;
}
/** Today's folder on this machine, for the statement only: no wall, and nothing can be listed. */
export const HOST_FLAGS: BoxFlags = { isolation: "none", max_life_seconds: null, end_notice_seconds: 0, cpu_kinds: [], docker_inside: false, egress_pin: false, can_list: "no", ambient_identity: null, box_can_change_its_network: true };
