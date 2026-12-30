import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { EventEnvelope } from "../engine10/types.ts";
import { repoId } from "./repo_record.ts";
export const AGENT_ROLES = ["builder", "checker", "reviewer", "planner", "judge"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
/** One session's seat, made by the outer process before the session starts. box: #1059 adds a kind here (a microVM), nothing else changes. */
export interface SessionSeat { runId: string; sessionId: string; stage: string; provider: string; role: AgentRole; agentId: string /* "<runId>/<sessionId>" */; forPerson: string; repoDir: string; runDir: string | null; cwd: string; box: "process" | "container" }
/** Only a DNS name or IPv4 address and a port. A proxy tunnel does not establish the URL scheme. */
export function proxyAuthority(host: unknown, port: unknown): string | null {
  if (typeof host !== "string" || !host || host.length > 253 || /[^a-zA-Z0-9.-]/.test(host) ||
      typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const name = host.toLowerCase().replace(/\.$/, "");
  if (!name.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return name + ":" + port;
}
export interface EgressLine { ts: string; host: string; port: number; method: string; allowed: boolean; bytes: number; why?: string }
/** What the outer process holds when a session is over. commands are what the session's own stream reported (not from outside the box). denied: what Loki's guards refused (config fence, guard violations, command bounds). */
export interface SessionEnd { exit: string; requests: EgressLine[]; commands: { tool: string; what: string; elapsed_s: number; timed?: false }[]; denied: { what: string; why: string }[] }
export type SeatEmit = (type: string, data: Record<string, unknown>) => void;
export interface OuterHooks {
  sessionEnv: Array<(seat: SessionSeat, env: NodeJS.ProcessEnv) => Record<string, string>>;
  outerOnlyEnv: string[]; // names no session ever receives
  sessionEnded: Array<(seat: SessionSeat, end: SessionEnd, emit: SeatEmit) => void>; // synchronous, in order; a listener that throws is skipped
  appended: Array<(e: EventEnvelope, runDir: string) => void>; // supervisor only, after each line it wrote
  runEnded: Array<(at: { runDir: string; runId: string }) => Promise<void>>; // supervisor, awaited at most 5 s in all
}
export interface WatchCounts { refused_hosts: number; refused_requests: number; denied_commands: number; credential_reads: number; far_edits: number }
export interface NetworkSummary { reached: { host: string; count: number; bytes: number }[]; refused: { host: string; count: number }[]; commands: number; denied: number }
const roots = new Map<string, string>();
/** Where records a session must not reach are kept: under ~/.loki, which no container session has mounted. #1062: a cloud driver replaces this one function.
 *  Keyed by the repository's remote, as its machine record is (repo_record.ts): a run works in a worktree of its own by default, and what it leaves here must be
 *  found from the person's checkout, from the next run's worktree and from the Hub. A repository with no network remote is keyed by its folder. Read once per
 *  process and folder, so a session that changes the remote afterwards does not move its own record. */
export function outsideRoot(repoDir: string, env: NodeJS.ProcessEnv = process.env): string {
  let p = resolve(repoDir);
  try { p = realpathSync(p); } catch { /* keep */ }
  const base = join(env["HOME"] || homedir(), ".loki", "outside"), had = roots.get(`${base}|${p}`);
  if (had) return had;
  let key = p;
  try { const id = repoId(p); if (!id.local) key = id.key; } catch { /* no readable remote: the folder */ }
  const root = join(base, createHash("sha256").update(key).digest("hex").slice(0, 16));
  roots.set(`${base}|${p}`, root);
  return root;
}
