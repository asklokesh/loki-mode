import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { EventEnvelope } from "../engine10/types.ts";
export const AGENT_ROLES = ["builder", "checker", "reviewer", "planner", "judge"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
/** One session's seat, made by the outer process before the session starts. box: #1059 adds a kind here (a microVM), nothing else changes. */
export interface SessionSeat { runId: string; sessionId: string; stage: string; provider: string; role: AgentRole; agentId: string /* "<runId>/<sessionId>" */; forPerson: string; repoDir: string; runDir: string | null; cwd: string; box: "process" | "container" }
export interface EgressLine { ts: string; host: string; port: number; method: string; allowed: boolean; bytes: number; why?: string }
/** What the outer process holds when a session is over. commands are what the session's own stream reported (not from outside the box). denied: what Loki's guards refused (config fence, guard violations, command bounds). */
export interface SessionEnd { exit: string; requests: EgressLine[]; commands: { tool: string; what: string; elapsed_s: number }[]; denied: { what: string; why: string }[] }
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
/** Where records a session must not reach are kept: under ~/.loki, which no container session has mounted. #1062: a cloud driver replaces this one function. */
export const outsideRoot = (repoDir: string, env: NodeJS.ProcessEnv = process.env): string => { let p = resolve(repoDir); try { p = realpathSync(p); } catch { /* keep */ } return join(env["HOME"] || homedir(), ".loki", "outside", createHash("sha256").update(p).digest("hex").slice(0, 16)); };
