// The contract for asking which packages have known holes, and its four scanners. New file: nothing owns a found hole; supply_guard.ts owns "does this
// new package exist". One call judges base, head and candidate versions from the same advisory data; a failure is a failure, never an empty list.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { httpFailure, secureUrl, thrownFailure, type AdapterResult } from "../integrations/adapter.ts";
import { canonicalJson } from "../util/receipt_signer.ts";
import { run } from "../util/shell.ts";
import { isDepFile, sendable, type Ecosystem, type FileRead, type LockText, type Pkg, type PrivateNames } from "./lock_read.ts";

export type Severity = "critical" | "high" | "moderate" | "low" | "unknown";
/** One hole in one copy of a package. group: one name for an alias group, its smallest CVE id, else its smallest GHSA id, else its smallest id.
 *  ids: every id and alias of the group, sorted. Two copies in one file are two holes with the same holeAt. */
export interface Hole { group: string; ids: string[]; ecosystem: Ecosystem; name: string; version: string; file: string; severity: Severity; score: string | null; /** empty: no fixed version is known */ fixed: string[]; symbols: { path: string; names: string[] }[]; link: string; modified: string }
/** "group|ecosystem|name|file": the unit of gone, stays and came. A hole stays while any copy in the file has it. */
export function holeAt(h: { group: string; ecosystem: string; name: string; file: string }): string { return `${h.group}|${h.ecosystem}|${h.name}|${h.file}`; }
/** They share at least one id. */
export function sameHole(a: readonly string[], b: readonly string[]): boolean { const s = new Set(a); return b.some((x) => s.has(x)); }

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
/** An advisory id anywhere in a text. Global, so use it with match, matchAll or replace, never test. */
export const HOLE_ID: RegExp = /\b(?:GHSA(?:-[0-9a-z]{4}){3}|CVE-\d{4}-\d{4,}|PYSEC-\d{4}-\d+|GO-\d{4}-\d{4,}|RUSTSEC-\d{4}-\d{4,})\b/gi;
/** An advisory id in the case the advisory data writes it; any other text as it is. */
export const normId = (s: string): string => { const u = s.toUpperCase(); return /^GHSA-/.test(u) ? `GHSA-${u.slice(5).toLowerCase()}` : /^(?:CVE|PYSEC|GO|RUSTSEC)-/.test(u) ? u : s; };

const ECOSYSTEMS: readonly Ecosystem[] = ["npm", "PyPI", "Go", "crates.io"];
const SEVERITIES: readonly Severity[] = ["unknown", "low", "moderate", "high", "critical"];
const OSV_URL = "https://api.osv.dev", OSV_BATCH = 1000, OSV_PARALLEL = 8, OSV_PAGES = 100, WIRE_MS = 30_000, COMMAND_MS = 900_000;
const rank = (s: Severity): number => SEVERITIES.indexOf(s);
const keyOf = (p: PkgRef): string => `${p.ecosystem}|${p.name}|${p.version}`;
const natural = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });
const fail = (reason: string, kind: ScanFailureKind, retryable: boolean): ScanResult => ({ ok: false, reason, retryable, kind });
const obj = (x: unknown): Record<string, unknown> | null => (x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const str = (x: unknown, max = 300): string => (typeof x === "string" ? x.slice(0, max) : "");
const strs = (x: unknown): string[] => arr(x).filter((v): v is string => typeof v === "string" && v !== "").map((v) => v.slice(0, 300));
const sevOf = (x: unknown): Severity | null => (typeof x === "string" && (SEVERITIES as readonly string[]).includes(x) ? (x as Severity) : null);
const sha = (a: Omit<ScanAnswer, "sha256">): string => createHash("sha256").update(canonicalJson(a)).digest("hex");

// ---- one grouping for every scanner: ids that share an alias are one hole -------------------------------------------------------
interface Rec { group: string; ids: string[]; severity: Severity; fixed: string[]; score?: string | null; symbols?: { path: string; names: string[] }[]; modified?: string; link?: string }
function mergeInto(a: Rec, b: Rec): void {
  a.ids = [...new Set([...a.ids, ...b.ids])].sort();
  if (rank(b.severity) > rank(a.severity)) a.severity = b.severity;
  a.fixed = [...new Set([...a.fixed, ...b.fixed])].sort(natural);
  if (b.score != null && (a.score == null || parseFloat(b.score) > parseFloat(a.score))) a.score = b.score;
  if (b.modified && (!a.modified || b.modified > a.modified)) a.modified = b.modified;
  if (!a.link && b.link) a.link = b.link;
  if (b.symbols) {
    const by = new Map((a.symbols ?? []).map((s) => [s.path, new Set(s.names)] as const));
    for (const s of b.symbols) { const cur = by.get(s.path) ?? new Set<string>(); s.names.forEach((n) => cur.add(n)); by.set(s.path, cur); }
    a.symbols = [...by].map(([path, names]) => ({ path, names: [...names].sort() })).sort((x, y) => natural(x.path, y.path));
  }
}
const groupName = (ids: string[]): string => ids.filter((i) => /^CVE-/i.test(i)).sort()[0] ?? ids.filter((i) => /^GHSA-/i.test(i)).sort()[0] ?? [...ids].sort()[0]!;
/** Within one package (any version, any file, either side) ids that share an alias are one group, named once; within one copy they are one hole. */
function regroup(head: Hole[], base: Hole[] | null, versions: Record<string, VersionHole[]>): { head: Hole[]; base: Hole[] | null; versions: Record<string, VersionHole[]> } {
  const parent = new Map<string, string>(), at = (scope: string, id: string): string => `${scope}\0${id}`;
  const find = (x: string): string => { let r = x; while (parent.get(r) !== r) r = parent.get(r)!; for (let c = x; c !== r;) { const n = parent.get(c)!; parent.set(c, r); c = n; } return r; };
  const scopeOfHole = (h: Hole): string => `${h.ecosystem}|${h.name}`, scopeOfKey = (k: string): string => k.slice(0, k.lastIndexOf("|"));
  const link = (scope: string, ids: string[]): void => {
    for (const i of ids) if (!parent.has(at(scope, i))) parent.set(at(scope, i), at(scope, i));
    for (const i of ids) parent.set(find(at(scope, i)), find(at(scope, ids[0]!)));
  };
  for (const h of [...head, ...(base ?? [])]) link(scopeOfHole(h), h.ids);
  for (const [k, list] of Object.entries(versions)) for (const v of list) link(scopeOfKey(k), v.ids);
  const comp = new Map<string, { ids: Set<string> }>();
  for (const x of parent.keys()) { const r = find(x), c = comp.get(r) ?? { ids: new Set<string>() }; c.ids.add(x.slice(x.indexOf("\0") + 1)); comp.set(r, c); }
  const collapse = <T extends Rec>(list: T[], scope: (t: T) => string, slot: (t: T) => string): T[] => {
    const out = new Map<string, T>();
    for (const r of list) {
      const root = find(at(scope(r), r.ids[0]!)), id = `${slot(r)}\0${root}`, cur = out.get(id);
      if (cur) mergeInto(cur, r); else out.set(id, { ...r, ids: [...r.ids] });
    }
    for (const r of out.values()) { const ids = [...comp.get(find(at(scope(r), r.ids[0]!)))!.ids].sort(); r.ids = ids; r.group = groupName(ids); }
    return [...out.values()];
  };
  const holes = (l: Hole[]): Hole[] => collapse(l, scopeOfHole, (h) => `${h.version}\0${h.file}\0${h.name}`).sort((a, b) => natural(`${holeAt(a)}|${a.version}`, `${holeAt(b)}|${b.version}`));
  const out: Record<string, VersionHole[]> = {};
  for (const k of Object.keys(versions).sort()) out[k] = collapse(versions[k]!, () => scopeOfKey(k), () => k).sort((a, b) => natural(a.group, b.group));
  return { head: holes(head), base: base ? holes(base) : null, versions: out };
}

// ---- severity -------------------------------------------------------------------------------------------------------------------
const LABEL: Record<string, Severity> = { CRITICAL: "critical", HIGH: "high", MODERATE: "moderate", MEDIUM: "moderate", LOW: "low" };
const roundUp = (x: number): number => { const n = Math.round(x * 100000); return n % 10000 === 0 ? n / 100000 : (Math.floor(n / 10000) + 1) / 10; };
/** The base score of a CVSS 3.x vector; null for anything else. */
export function cvss3(vector: string): number | null {
  if (!/^CVSS:3\.[01]\//.test(vector)) return null;
  const m = Object.fromEntries(vector.split("/").slice(1).map((p) => p.split(":") as [string, string]));
  const AV: Record<string, number> = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }, AC: Record<string, number> = { L: 0.77, H: 0.44 }, UI: Record<string, number> = { N: 0.85, R: 0.62 }, CIA: Record<string, number> = { H: 0.56, L: 0.22, N: 0 };
  const changed = m["S"] === "C", PR: Record<string, number> = { N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 };
  const v = [AV[m["AV"] ?? ""], AC[m["AC"] ?? ""], PR[m["PR"] ?? ""], UI[m["UI"] ?? ""], CIA[m["C"] ?? ""], CIA[m["I"] ?? ""], CIA[m["A"] ?? ""]];
  if (v.some((x) => x === undefined) || (m["S"] !== "U" && m["S"] !== "C")) return null;
  const [av, ac, pr, ui, c, i, a] = v as number[];
  const iss = 1 - (1 - c!) * (1 - i!) * (1 - a!), impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss, expl = 8.22 * av! * ac! * pr! * ui!;
  return impact <= 0 ? 0 : roundUp(Math.min(changed ? 1.08 * (impact + expl) : impact + expl, 10));
}
const band = (n: number): Severity => (n >= 9 ? "critical" : n >= 7 ? "high" : n >= 4 ? "moderate" : n > 0 ? "low" : "unknown");

// ---- what one advisory says about one package -----------------------------------------------------------------------------------
interface Item { ids: string[]; severity: Severity; score: string | null; fixed: string[]; symbols: { path: string; names: string[] }[]; modified: string }
const nameOf = (e: Ecosystem, n: string): string => (e === "PyPI" ? n.toLowerCase().replace(/[-_.]+/g, "-") : e === "crates.io" ? n.replace(/_/g, "-") : n);
/** Only ids, severity, fixed versions and the functions it names are kept; the advisory's own words are dropped here. null: withdrawn. */
function itemOf(v: Record<string, unknown>, e: Ecosystem, name: string): Item | null {
  const id = str(v["id"]);
  if (id === "" || v["withdrawn"]) return null;
  const mine = arr(v["affected"]).map(obj).filter((a): a is Record<string, unknown> => !!a && obj(a["package"])?.["ecosystem"] === e && nameOf(e, str(obj(a["package"])?.["name"])) === nameOf(e, name));
  const fixed: string[] = [], symbols: Item["symbols"] = [];
  for (const a of mine) {
    for (const r of arr(a["ranges"]).map(obj)) if (r && (r["type"] === "SEMVER" || r["type"] === "ECOSYSTEM")) for (const ev of arr(r["events"]).map(obj)) if (ev && str(ev["fixed"])) fixed.push(e === "Go" ? `v${str(ev["fixed"]).replace(/^v/, "")}` : str(ev["fixed"])); // go.mod and the go tool write the v, the service does not
    for (const im of arr(obj(a["ecosystem_specific"])?.["imports"]).map(obj)) if (im && str(im["path"])) symbols.push({ path: str(im["path"]), names: strs(im["symbols"]) });
  }
  const label = LABEL[str(obj(v["database_specific"])?.["severity"]).toUpperCase()];
  let n: number | null = null;
  for (const s of arr(v["severity"]).map(obj)) if (s && n === null) { const t = str(s["score"]); n = cvss3(t) ?? (/^\d+(\.\d+)?$/.test(t) ? parseFloat(t) : null); }
  const ids = [...new Set([id, ...strs(v["aliases"])])].sort();
  const it: Rec = { group: "", ids, severity: label ?? (n !== null ? band(n) : "unknown"), score: n !== null ? n.toFixed(1) : null, fixed: [...new Set(fixed)].sort(natural), symbols };
  mergeInto(it, it); // sorts and de-duplicates symbols
  return { ids: it.ids, severity: it.severity, score: it.score ?? null, fixed: it.fixed, symbols: it.symbols ?? [], modified: str(v["modified"]) };
}

// ---- what is asked ---------------------------------------------------------------------------------------------------------------
interface Plan { keys: PkgRef[]; asked: Set<Pkg>; held: Pkg[]; withheld: number; versions: PkgRef[] }
/** Only a sendable package with a version is asked about. A name that is private in one copy, in any file of either side, is private in all of them, and so is
 *  every name of its npm scope: a lockfile that does not record where a package came from must not give away what another one shows. A candidate version only when every copy of that package is sendable. */
function planOf(ask: ScanAsk, priv: PrivateNames): Plan {
  const all = [...ask.head.packages, ...(ask.base?.packages ?? [])], asked: Pkg[] = [], held: Pkg[] = [], keys = new Map<string, PkgRef>(), versions: PkgRef[] = [];
  const own = (e: Ecosystem, n: string): string => `${e}|${e === "npm" && n.startsWith("@") ? n.split("/")[0]! : n}`, hidden = new Set(all.filter((p) => p.origin === "private").map((p) => own(p.ecosystem, p.name)));
  const may = (p: Pkg): boolean => p.version !== "" && !hidden.has(own(p.ecosystem, p.name)) && sendable(p, priv);
  for (const p of all) (may(p) ? asked : held).push(p);
  for (const p of asked) keys.set(keyOf(p), { ecosystem: p.ecosystem, name: p.name, version: p.version });
  for (const r of ask.versions) {
    const copies = all.filter((p) => p.ecosystem === r.ecosystem && p.name === r.name);
    if (r.version !== "" && copies.length > 0 && copies.every(may)) { keys.set(keyOf(r), { ecosystem: r.ecosystem, name: r.name, version: r.version }); versions.push(r); }
  }
  return { keys: [...keys.values()], asked: new Set(asked), held, withheld: new Set(held.map((p) => `${p.ecosystem}|${p.name}`)).size, versions };
}
const heldIn = (plan: Plan, s: Side): Pkg[] => { const mine = new Set(s.packages); return plan.held.filter((p) => mine.has(p)); };
/** A file with a package nobody was asked about is not read in full, whatever its reader said. */
function readsWith(reads: readonly FileRead[], held: readonly Pkg[]): FileRead[] {
  const n = new Map<string, number>();
  for (const p of held) n.set(p.file, (n.get(p.file) ?? 0) + 1);
  return reads.map((r) => { const k = n.get(r.path) ?? 0; return k > 0 && r.state === "read" ? { ...r, state: "partial" as const, why: `${k} package${k === 1 ? "" : "s"} not asked about`, withheld: Math.max(r.withheld, k) } : { ...r }; });
}

/** Builds the one answer from what each key's advisories say. */
function answerFrom(ask: ScanAsk, plan: Plan, hits: Map<string, Item[]>, meta: { scanner: string; scanner_version: string; source: string; source_at: string }): ScanAnswer {
  const holesOf = (s: Side): Hole[] => s.packages.filter((p) => plan.asked.has(p)).flatMap((p) => (hits.get(keyOf(p)) ?? []).map((it): Hole => ({ group: "", ids: it.ids, ecosystem: p.ecosystem, name: p.name, version: p.version, file: p.file, severity: it.severity, score: it.score, fixed: it.fixed, symbols: it.symbols, link: "", modified: it.modified })));
  const versions: Record<string, VersionHole[]> = {};
  for (const r of plan.versions) versions[keyOf(r)] = (hits.get(keyOf(r)) ?? []).map((it) => ({ group: "", ids: it.ids, severity: it.severity, fixed: it.fixed }));
  const g = regroup(holesOf(ask.head), ask.base ? holesOf(ask.base) : null, versions);
  const linked = (l: Hole[]): Hole[] => l.map((h) => ({ ...h, link: `https://osv.dev/vulnerability/${h.group}` }));
  const body = { ...meta, head: { reads: readsWith(ask.head.reads, heldIn(plan, ask.head)), holes: linked(g.head) }, base: ask.base && g.base ? { reads: readsWith(ask.base.reads, heldIn(plan, ask.base)), holes: linked(g.base) } : null, versions: g.versions, asked: plan.keys.length, withheld: plan.withheld };
  return { ...body, sha256: sha(body) };
}

// ---- osv --------------------------------------------------------------------------------------------------------------------------
class Stop extends Error { constructor(readonly result: ScanResult) { super("stopped"); } }
const thrownKind = (e: unknown): ScanFailureKind => { const n = (e as Error | undefined)?.name; return n === "TimeoutError" || n === "AbortError" ? "time" : "network"; };
const statusKind = (s: number): ScanFailureKind => (s === 401 ? "sign-in" : s === 403 || s === 407 || s === 451 ? "blocked" : s === 429 ? "quota" : s === 408 || s === 504 ? "time" : s >= 500 ? "network" : "bad answer");
/** One request; JSON back. Anything else stops the scan with its kind. Only the status or the error name is reported, never a header, a body or a URL. */
async function call(f: typeof fetch, url: string, body?: unknown): Promise<unknown> {
  let res: Response, text: string;
  try {
    res = await f(url, { method: body === undefined ? "GET" : "POST", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(WIRE_MS), redirect: "error" });
    if (!res.ok) { const h = httpFailure("the advisory service", res.status); throw new Stop(fail(h.reason, statusKind(res.status), h.retryable)); }
    text = await res.text();
  } catch (e) {
    if (e instanceof Stop) throw e;
    const t = thrownFailure("the advisory service", e);
    throw new Stop(fail(t.reason, thrownKind(e), t.retryable));
  }
  if (text.trim() === "") throw new Stop(fail("the advisory service sent an empty answer", "bad answer", false));
  try { return JSON.parse(text); } catch { throw new Stop(fail("the advisory service sent an answer that is not JSON", "bad answer", false)); }
}
const bad = (why: string): Stop => new Stop(fail(why, "bad answer", false));

function osv(o?: { fetch?: typeof fetch }): HoleScanner {
  return {
    name: "osv",
    describe: () => ({ reads: "the ecosystem, name and version of each package in your dependency files", sends: "ecosystem, package name and version of each public package, to the open advisory service; never code, a path or a repository name, and never a private name", needs: "network access to api.osv.dev; no key" }),
    async scan(ask, priv, env) {
      const url = (env["LOKI_OSV_URL"] ?? OSV_URL).replace(/\/+$/, "");
      if (!secureUrl(url)) return fail("LOKI_OSV_URL must be https, or http to this machine", "setting", false);
      const f = o?.fetch ?? fetch, plan = planOf(ask, priv), hits = new Map<string, Item[]>();
      // No outside network: the public service is not tried. A mirror named in LOKI_OSV_URL is. With nothing to ask, nothing would be tried.
      if (env["LOKI_AIRGAP"] === "true" && plan.keys.length > 0 && new URL(url).hostname.replace(/\.$/, "") === new URL(OSV_URL).hostname)
        return fail("could not run, no outside network (LOKI_AIRGAP=true); set LOKI_OSV_URL to a mirror in your network, or LOKI_HOLE_SCANNER=command", "blocked", false);
      try {
        const ids = new Map<string, Set<string>>();
        let pending = plan.keys.map((k, i) => ({ i, q: { package: { name: k.name, ecosystem: k.ecosystem }, version: k.version } as Record<string, unknown> }));
        for (let page = 0; pending.length > 0; page++) {
          if (page >= OSV_PAGES) throw bad("the advisory service kept paging");
          const next: typeof pending = [];
          for (let at = 0; at < pending.length; at += OSV_BATCH) {
            const chunk = pending.slice(at, at + OSV_BATCH), results = obj(await call(f, `${url}/v1/querybatch`, { queries: chunk.map((c) => c.q) }))?.["results"];
            if (!Array.isArray(results) || results.length !== chunk.length) throw bad("the advisory service answered for a different number of packages");
            results.forEach((r, n) => {
              const c = chunk[n]!, k = keyOf(plan.keys[c.i]!), set = ids.get(k) ?? new Set<string>(), one = obj(r), list = one?.["vulns"] ?? [], tok = one?.["next_page_token"] ?? "";
              // a clean package answers {}; anything else that is not a list of ids is a package nobody answered for
              if (!one || !Array.isArray(list) || typeof tok !== "string" || (one["vulns"] === undefined && Object.keys(one).some((x) => x !== "next_page_token"))) throw bad("the advisory service did not answer for every package");
              for (const v of list) { const id = str(obj(v)?.["id"]); if (id === "") throw bad("the advisory service named a hole with no id"); set.add(id); }
              ids.set(k, set);
              if (tok) next.push({ i: c.i, q: { ...c.q, page_token: tok } });
            });
          }
          pending = next;
        }
        const detail = new Map<string, Record<string, unknown>>(), todo = [...new Set([...ids.values()].flatMap((s) => [...s]))];
        await Promise.all(Array.from({ length: Math.min(OSV_PARALLEL, todo.length) }, async () => {
          try {
            for (let id = todo.pop(); id !== undefined; id = todo.pop()) { const d = obj(await call(f, `${url}/v1/vulns/${encodeURIComponent(id)}`)); if (!d || str(d["id"]) !== id) throw bad("the advisory service sent another record than the one asked for"); detail.set(id, d); }
          } catch (e) { todo.length = 0; throw e; }
        }));
        for (const k of plan.keys) hits.set(keyOf(k), [...(ids.get(keyOf(k)) ?? [])].map((id) => itemOf(detail.get(id)!, k.ecosystem, k.name)).filter((x): x is Item => x !== null));
      } catch (e) {
        return e instanceof Stop ? e.result : fail("the advisory service's answer could not be read", "bad answer", false);
      }
      return { ok: true, value: answerFrom(ask, plan, hits, { scanner: "osv", scanner_version: "querybatch-v1", source: url, source_at: new Date().toISOString() }) };
    },
  };
}

// ---- standin ----------------------------------------------------------------------------------------------------------------------
/** A JSON file named by LOKI_HOLE_STANDIN: { mode?, delay_ms?, fail_kind?, source_at?, advisories: [{ ids, ecosystem, name, versions, fixed?, severity?, score?, symbols?, modified? }] }.
 *  mode: ok (default), slow (waits delay_ms first), fail (fails with fail_kind), empty (lists nothing), bad (answers nothing usable). */
function standin(): HoleScanner {
  return {
    name: "standin",
    describe: () => ({ reads: "a JSON file named by LOKI_HOLE_STANDIN", sends: "nothing", needs: "that file" }),
    async scan(ask, priv, env) {
      const path = env["LOKI_HOLE_STANDIN"] ?? "";
      let file: Record<string, unknown> | null = null;
      try { file = path ? obj(JSON.parse(readFileSync(path, "utf8"))) : null; } catch { file = null; }
      if (!file) return fail("LOKI_HOLE_STANDIN does not name a readable JSON file", "setting", false);
      const mode = str(file["mode"]) || "ok", plan = planOf(ask, priv);
      if (mode === "slow") await new Promise((r) => setTimeout(r, Number(file["delay_ms"]) || 100));
      if (mode === "fail") { const kind = ((["sign-in", "setting", "quota", "blocked", "bad answer", "network", "time"] as const).find((k) => k === file["fail_kind"])) ?? "network"; return fail(`the stand-in failed (${kind})`, kind, kind === "network" || kind === "time" || kind === "quota"); }
      if (mode === "bad") return fail("the stand-in answered nothing usable", "bad answer", false);
      const hits = new Map<string, Item[]>();
      for (const k of plan.keys) hits.set(keyOf(k), []);
      if (mode !== "empty") {
        for (const a of arr(file["advisories"]).map(obj)) {
          if (!a || !ECOSYSTEMS.includes(a["ecosystem"] as Ecosystem) || !strs(a["ids"]).length) continue;
          const it: Item = { ids: strs(a["ids"]).sort(), severity: sevOf(a["severity"]) ?? "unknown", score: str(a["score"]) || null, fixed: strs(a["fixed"]), symbols: arr(a["symbols"]).map(obj).filter((s): s is Record<string, unknown> => !!s && !!str(s["path"])).map((s) => ({ path: str(s["path"]), names: strs(s["names"]) })), modified: str(a["modified"]) };
          const versions = strs(a["versions"]);
          for (const k of plan.keys) if (k.ecosystem === a["ecosystem"] && k.name === a["name"] && versions.includes(k.version)) hits.get(keyOf(k))!.push(it);
        }
      }
      return { ok: true, value: answerFrom(ask, plan, hits, { scanner: "standin", scanner_version: "standin-1", source: "standin", source_at: str(file["source_at"]) || "1970-01-01T00:00:00.000Z" }) };
    },
  };
}

// ---- none ---------------------------------------------------------------------------------------------------------------------------
const none = (): HoleScanner => ({ name: "none", describe: () => ({ reads: "nothing", sends: "nothing", needs: "nothing: the check is off" }), scan: async () => fail("the check for known holes is turned off", "off", false) });

// ---- command ------------------------------------------------------------------------------------------------------------------------
function readFileRead(x: unknown): FileRead | null {
  const o = obj(x), state = o?.["state"];
  if (!o || !str(o["path"]) || (state !== "read" && state !== "partial" && state !== "unread")) return null;
  const eco = o["ecosystem"];
  return { path: str(o["path"]), ecosystem: ECOSYSTEMS.includes(eco as Ecosystem) ? (eco as Ecosystem) : null, state, why: str(o["why"]), packages: Number(o["packages"]) || 0, withheld: Number(o["withheld"]) || 0 };
}
function readRec(x: unknown, withPackage: boolean): Rec & Partial<Hole> | null {
  const o = obj(x), ids = [...new Set(strs(o?.["ids"]).map(normId))], severity = sevOf(o?.["severity"]);
  if (!o || !ids.length || !severity || !str(o["group"])) return null;
  const base = { group: str(o["group"]), ids, severity, fixed: strs(o["fixed"]) };
  if (!withPackage) return base;
  const eco = o["ecosystem"] as Ecosystem;
  if (!ECOSYSTEMS.includes(eco) || !str(o["name"]) || !str(o["version"]) || !str(o["file"])) return null;
  const link = str(o["link"], 500);
  return { ...base, ecosystem: eco, name: str(o["name"]), version: str(o["version"]), file: str(o["file"]), score: str(o["score"]) || null, symbols: arr(o["symbols"]).map(obj).filter((s): s is Record<string, unknown> => !!s && !!str(s["path"])).map((s) => ({ path: str(s["path"]), names: strs(s["names"]) })), link: /^https:\/\//.test(link) ? link : "", modified: str(o["modified"]) };
}
/** The program's answer, rebuilt from the fields Loki knows: anything else it said, advisory text included, is dropped. A string back is the problem. */
function readAnswer(text: string, ask: ScanAsk, plan: Plan): ScanAnswer | string {
  let j: Record<string, unknown> | null = null;
  try { j = obj(JSON.parse(text)); } catch { return "the scanner program's answer is not JSON"; }
  const side = (x: unknown, asked: Side): { reads: FileRead[]; holes: Hole[] } | null => {
    const given = asked.reads;
    const o = obj(x);
    if (!o || !Array.isArray(o["holes"])) return null;
    const holes = o["holes"].map((h) => readRec(h, true));
    if (holes.some((h) => h === null)) return null;
    const known = new Map(given.map((g) => [g.path, g.ecosystem])), reads = arr(o["reads"]).map(readFileRead).filter((r): r is FileRead => r !== null).map((r) => ({ ...r, ecosystem: known.get(r.path) ?? r.ecosystem }));
    for (const g of given) if (!reads.some((r) => r.path === g.path)) reads.push({ ...g, state: "unread", why: "the scanner did not say it read this file" });
    return { reads: readsWith(reads, heldIn(plan, asked)), holes: holes as Hole[] };
  };
  const head = side(j?.["head"], ask.head), base = ask.base ? side(j?.["base"], ask.base) : null;
  if (!j || !head || (ask.base && !base)) return "the scanner program's answer has no usable head and base";
  const versions: Record<string, VersionHole[]> = {}, vs = obj(j["versions"]) ?? {};
  for (const [k, list] of Object.entries(vs)) {
    const recs = arr(list).map((v) => readRec(v, false));
    if (!Array.isArray(list) || !/^[^|]+\|.+\|[^|]*$/.test(k) || !ECOSYSTEMS.includes(k.slice(0, k.indexOf("|")) as Ecosystem) || recs.some((r) => r === null)) return "the scanner program's answer has a version it cannot read";
    versions[k] = recs as VersionHole[];
  }
  const g = regroup(head.holes, base?.holes ?? null, versions);
  const body = { scanner: str(j["scanner"], 100) || "command", scanner_version: str(j["scanner_version"], 100) || "unknown", source: str(j["source"], 200) || "command", source_at: str(j["source_at"], 40) || new Date().toISOString(), head: { reads: head.reads, holes: g.head }, base: base && g.base ? { reads: base.reads, holes: g.base } : null, versions: g.versions, asked: Number.isFinite(Number(j["asked"])) ? Number(j["asked"]) : plan.keys.length, withheld: Number.isFinite(Number(j["withheld"])) ? Number(j["withheld"]) : plan.withheld };
  return { ...body, sha256: sha(body) };
}
/** Dependency files only, under head/ or base/. An ignore file or a scanner setting never reaches the folder; a path that leaves it is skipped. */
function put(dir: string, side: string, f: LockText): void {
  const rel = normalize(f.path);
  if (f.text === null || !isDepFile(f.path) || isAbsolute(rel) || rel.split(/[\\/]/).includes("..") || rel.includes("\0")) return;
  const to = join(dir, side, rel);
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, f.text);
}
/** LOKI_HOLE_COMMAND is run with `sh -c` in a folder holding the dependency files of each side; the package list is JSON on its input, its answer is JSON on
 *  its output. Exit 75 says try again later. */
function command(): HoleScanner {
  return {
    name: "command",
    describe: () => ({ reads: "the dependency files of both sides, copied into a folder of their own, and the list of packages that may be named", sends: "whatever the program does; Loki neither sees nor limits it", needs: "LOKI_HOLE_COMMAND: a program that reads the package list as JSON on its input and writes the answer as JSON on its output" }),
    async scan(ask, priv, env) {
      const cmd = (env["LOKI_HOLE_COMMAND"] ?? "").trim();
      if (!cmd) return fail("LOKI_HOLE_COMMAND is not set", "setting", false);
      const plan = planOf(ask, priv), dir = mkdtempSync(join(tmpdir(), "loki-holes-"));
      try {
        for (const [side, s] of [["head", ask.head], ["base", ask.base]] as const) if (s) for (const f of s.files) put(dir, side, f);
        const list = (s: Side): Pkg[] => s.packages.filter((p) => plan.asked.has(p));
        const input = JSON.stringify({ format: 1, dir, head: { packages: list(ask.head), reads: ask.head.reads }, base: ask.base ? { packages: list(ask.base), reads: ask.base.reads } : null, versions: plan.versions, withheld: plan.withheld });
        const e: Record<string, string> = {};
        for (const [k, v] of Object.entries(env)) if (v !== undefined) e[k] = v;
        let r: Awaited<ReturnType<typeof run>>;
        try { r = await run(["sh", "-c", cmd], { cwd: dir, env: e, input, timeoutMs: COMMAND_MS, group: true }); } catch { return fail("the scanner program could not be started", "setting", false); }
        if (r.timedOut) return fail("the scanner program did not finish in time", "time", true);
        if (r.exitCode === 75) return fail("the scanner program asked to be tried again later", "network", true);
        if (r.exitCode === 126 || r.exitCode === 127) return fail("the scanner program was not found or could not run", "setting", false);
        if (r.exitCode !== 0) return fail(`the scanner program ended with code ${r.exitCode}`, "bad answer", false);
        if (r.stdout.trim() === "") return fail("the scanner program ended well and said nothing", "bad answer", false);
        const a = readAnswer(r.stdout, ask, plan);
        return typeof a === "string" ? fail(a, "bad answer", false) : { ok: true, value: a };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

/** "osv" (default), "command", "standin", "none"; LOKI_HOLE_SCANNER chooses. An unknown name is a scanner that fails with kind "setting". */
export function holeScanner(name?: string, o?: { fetch?: typeof fetch }): HoleScanner {
  const n = (name ?? process.env["LOKI_HOLE_SCANNER"] ?? "osv").trim().toLowerCase();
  if (n === "osv") return osv(o);
  if (n === "command") return command();
  if (n === "standin") return standin();
  if (n === "none") return none();
  return { name: n, describe: () => ({ reads: "nothing", sends: "nothing", needs: "a scanner name Loki knows: osv, command, standin or none" }), scan: async () => fail("LOKI_HOLE_SCANNER names a scanner Loki does not know", "setting", false) };
}
