// The contract for asking which packages have known holes. New file: nothing owns a found hole; supply_guard.ts owns "does this new package exist".
// Declarations only so far: every function throws.
import type { AdapterResult } from "../integrations/adapter.ts";
import type { Ecosystem, FileRead, LockText, Pkg, PrivateNames } from "./lock_read.ts";

export type Severity = "critical" | "high" | "moderate" | "low" | "unknown";
/** One hole in one copy of a package. group: one name for an alias group, its smallest CVE id, else its smallest GHSA id, else its smallest id.
 *  ids: every id and alias of the group, sorted. Two copies in one file are two holes with the same holeAt. */
export interface Hole { group: string; ids: string[]; ecosystem: Ecosystem; name: string; version: string; file: string; severity: Severity; score: string | null; /** empty: no fixed version is known */ fixed: string[]; symbols: { path: string; names: string[] }[]; link: string; modified: string }
/** "group|ecosystem|name|file": the unit of gone, stays and came. A hole stays while any copy in the file has it. */
export function holeAt(h: { group: string; ecosystem: string; name: string; file: string }): string { throw new Error("not built"); }
/** They share at least one id. */
export function sameHole(a: readonly string[], b: readonly string[]): boolean { throw new Error("not built"); }

export interface PkgRef { ecosystem: Ecosystem; name: string; version: string }
export interface Side { files: readonly LockText[]; packages: readonly Pkg[]; reads: readonly FileRead[] }
/** versions: candidate versions. One is asked about only when head or base holds a package of that ecosystem and name and every such package is sendable. */
export interface ScanAsk { head: Side; base: Side | null; versions: readonly PkgRef[] }
export interface VersionHole { group: string; ids: string[]; severity: Severity; fixed: string[] }
/** One call, one answer: base, head and candidate versions are judged from the same advisory data. versions key: "ecosystem|name|version"; [] is a clean
 *  version, a missing key is one nobody answered for, never a clean one. sha256: of the answer without this field, as JSON with sorted keys. */
export interface ScanAnswer { scanner: string; scanner_version: string; source: string; source_at: string; head: { reads: FileRead[]; holes: Hole[] }; base: { reads: FileRead[]; holes: Hole[] } | null; versions: Record<string, VersionHole[]>; asked: number; withheld: number; sha256: string }

/** Lasting: sign-in, setting, quota, blocked, bad answer (empty output with a clean exit is one). Passing: network, time. off: the scanner "none". */
export type ScanFailureKind = "sign-in" | "setting" | "quota" | "blocked" | "bad answer" | "network" | "time" | "off";
/** An AdapterResult whose failure also says its kind. */
export type ScanResult = { ok: true; value: ScanAnswer } | (Extract<AdapterResult, { ok: false }> & { kind: ScanFailureKind });
export interface HoleScanner { readonly name: string; describe(): { reads: string; sends: string; needs: string }; scan(ask: ScanAsk, priv: PrivateNames, env: NodeJS.ProcessEnv): Promise<ScanResult> }
/** "osv" (default), "command", "standin", "none"; LOKI_HOLE_SCANNER chooses. An unknown name is a scanner that fails with kind "setting". */
export function holeScanner(name?: string, o?: { fetch?: typeof fetch }): HoleScanner { throw new Error("not built"); }
/** An advisory id anywhere in a text. Global, so use it with match, matchAll or replace, never test. */
export const HOLE_ID: RegExp = /\b(?:GHSA(?:-[0-9a-z]{4}){3}|CVE-\d{4}-\d{4,}|PYSEC-\d{4}-\d+|GO-\d{4}-\d{4,}|RUSTSEC-\d{4}-\d{4,})\b/gi;
