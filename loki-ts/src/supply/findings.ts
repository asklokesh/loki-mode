// What a found hole becomes: a kept finding, its order, its fix, its state and every number shown about it. New file: nothing in Loki keeps a finding over
// time. Pure: no file, no network, no clock but the one passed in. Declarations only so far: every function throws.
import type { ExploitedEntry } from "./exploited.ts";
import type { Ecosystem, Pkg } from "./lock_read.ts";
import type { Reach } from "./reach.ts";
import type { PkgRef, ScanAnswer, Severity } from "./scanner.ts";

/** One hole of one package in one file. key: given once, at first sight, and kept; a later scan matches by repo, file, ecosystem, name and sameHole(ids), so
 *  an alias that arrives later makes no second row. versions: every copy in the file that has the hole, lowest first. first_severity: the danger when it was
 *  first seen. judged false: the last scan could not say whether it is still there. back: how often it was listed again after gone. */
export interface Finding { key: string; repo: string; file: string; ecosystem: Ecosystem; name: string; versions: string[]; group: string; ids: string[]; severity: Severity; first_severity: Severity; score: string | null; fixed: string[]; reach: Reach; reach_at: string[]; direct: boolean | null; dev: boolean | null; via: string[]; exploited: ExploitedEntry | null; first_seen: string; last_seen: string; judged: boolean; gone_at: string | null; gone_commit: string | null; back: number; due_at: string | null; rule_sha: string | null }

export interface Rule { fix_by_days: Partial<Record<Severity | "exploited", number>>; open_at_once: number | null; use_list_date: boolean; rescan_hours: number | null; hold_new_at: Severity | null; private_prefixes: string[]; send_unknown: boolean }
export const DEFAULT_RULE: Rule = { fix_by_days: {}, open_at_once: null, use_list_date: false, rescan_hours: 24, hold_new_at: null, private_prefixes: [], send_unknown: false };
/** The one hash of a rule: Finding.rule_sha and the Hub's stored rule both come from here. */
export function ruleSha(rule: Rule): string { throw new Error("not built"); }

/** One scan of a repository, as the command sends it and the Hub stores it. packages: at least every package answer.head.holes names; direct, dev and via come
 *  from there. reach: by holeAt, the furthest reach of its copies. exploited: by advisory id. */
export interface ScanRecord { repo: string; commit: string; at: string; answer: ScanAnswer; packages: readonly Pkg[]; reach: Record<string, { reach: Reach; at: string[] }>; exploited: Record<string, ExploitedEntry> }
/** found, gone, back, not_judged: keys. gone only when the finding's file was read in full in this scan, or is no longer there and every file of its
 *  ecosystem was read in full. Otherwise the finding stays as it was, judged is false and it is in not_judged. */
export function reconcile(prev: readonly Finding[], scan: ScanRecord, rule: Rule | null): { next: Finding[]; found: string[]; gone: string[]; back: string[]; not_judged: string[] } { throw new Error("not built"); }
export function order(fs: readonly Finding[], now: string): Finding[] { throw new Error("not built"); }

/** Every fixed version of every hole of a package, plus the fixed versions of the holes `known` lists for those. Called and scanned in turn until it returns nothing new. */
export function candidateVersions(fs: readonly Finding[], known: ScanAnswer["versions"]): PkgRef[] { throw new Error("not built"); }
export type StepKind = "safe" | "breaking" | "no fix";
/** One copy of one package. clears, stays, comes: groups. */
export interface FixStep { ecosystem: Ecosystem; name: string; file: string; from: string; to: string | null; kind: StepKind; direct: boolean | null; clears: string[]; stays: string[]; comes: string[] }
/** key: the same for the same work on the next call. findings: keys. */
export interface FixGroup { key: string; repo: string; kind: StepKind; steps: FixStep[]; findings: string[] }
/** to: the lowest candidate with no known hole; if none is clean, the least dangerous one, with stays and comes filled. A candidate missing from `known` is
 *  not clean. Copies of one package in one file stay in one group, the breaking one when any of them breaks: a hole is gone from a file only when every copy is. */
export function plan(fs: readonly Finding[], known: ScanAnswer["versions"]): FixGroup[] { throw new Error("not built"); }

/** One advisory a task names. at null: a person typed the id, so it means every package and file that has it. One advisory often covers several packages,
 *  some with no fix, so a fix Loki plans always says which one it means. */
export interface Asked { id: string; at: { ecosystem: Ecosystem; name: string; file: string } | null }
/** Ids, names, versions, files and the rules of the fix; never advisory text. What does not fit `max` characters waits for the next pull request; copies of
 *  one package in one file are never split. */
export function fixBrief(g: FixGroup, max: number): { brief: string; steps: FixStep[]; waiting: FixStep[] } { throw new Error("not built"); }
/** The lines fixBrief writes: "Fix:", "Known to come with it:" and, for a breaking group a person said go to, "Breaking step agreed for:". For any other task
 *  every HOLE_ID match is asked, in the case the advisory data writes it, and the rest is empty. */
export function parseBrief(task: string): { asked: Asked[]; accepted: Asked[]; breaking_ok: { ecosystem: Ecosystem; name: string }[] } { throw new Error("not built"); }

export type HoleState = "open" | "fix running" | "pull request open" | "merged" | "gone" | "live" | "came back" | "declined" | "waits on a person" | "accepted until" | "does not apply" | "no fix yet" | "not judged";
export type DecisionKind = "does_not_apply" | "accept_until" | "go_breaking" | "accept_new" | "declined_reason" | "withdraw";
export interface Decision { kind: DecisionKind; reason: string | null; until: string | null; by: string; at: string }
/** What a Hub knows about a finding besides the scan; null: this Hub does not know. decision: the newest that still holds, null after a withdraw. step: from plan(). */
export interface Joined { decision: Decision | null; step: StepKind | null; change: { id: string; verdict: string | null; pr_url: string | null; pr_state: "open" | "merged" | "closed" | null; reverted: boolean | null; deploy_status: string | null; deploy_at: string | null } | null; running: boolean }
export function stateOf(f: Finding, j: Joined, now: string): { state: HoleState; say: string } { throw new Error("not built"); }
/** The one definition of every number. */
export function holeCounts(rows: readonly { f: Finding; state: HoleState }[], now: string): { open: number; past_fix_by: number; gone: number; came_back: number; waiting: number; not_judged: number } { throw new Error("not built"); }
/** decisions: all of them, oldest first. now: for the time a hole has been open. */
export function reportRows(rows: readonly { f: Finding; j: Joined; state: HoleState; decisions: readonly Decision[] }[], now: string): Record<string, string | number | null>[] { throw new Error("not built"); }
