// What a found hole becomes: a kept finding, its order, its fix, its state and every number shown about it. New file: nothing in Loki keeps a finding over
// time. Pure: no file, no network, no clock but the one passed in.
import { createHash } from "node:crypto";
import type { ExploitedEntry } from "./exploited.ts";
import { breaking, cmpVersion, isPreRelease } from "./lock_read.ts";
import type { Ecosystem, Pkg } from "./lock_read.ts";
import type { Reach } from "./reach.ts";
import { HOLE_ID, holeAt, normId, sameHole } from "./scanner.ts";
import type { Hole, PkgRef, ScanAnswer, Severity } from "./scanner.ts";

/** One hole of one package in one file. key: given once, at first sight, and kept; a later scan matches by repo, file, ecosystem, name and sameHole(ids), so
 *  an alias that arrives later makes no second row. versions: every copy in the file that has the hole, lowest first. first_severity: the danger when it was
 *  first seen. judged false: the last scan could not say whether it is still there. back: how often it was listed again after gone. */
export interface Finding { key: string; repo: string; file: string; ecosystem: Ecosystem; name: string; versions: string[]; group: string; ids: string[]; severity: Severity; first_severity: Severity; score: string | null; fixed: string[]; reach: Reach; reach_at: string[]; direct: boolean | null; dev: boolean | null; via: string[]; exploited: ExploitedEntry | null; first_seen: string; last_seen: string; judged: boolean; gone_at: string | null; gone_commit: string | null; back: number; due_at: string | null; rule_sha: string | null }

export interface Rule { fix_by_days: Partial<Record<Severity | "exploited", number>>; open_at_once: number | null; use_list_date: boolean; rescan_hours: number | null; hold_new_at: Severity | null; private_prefixes: string[]; send_unknown: boolean; /** safe fixes Loki starts by itself each day; null: none */ fix_safe_a_day: number | null; /** the rule asks for the first scan of a repository nobody scanned */ scan_new: boolean }
export const DEFAULT_RULE: Rule = { fix_by_days: {}, open_at_once: null, use_list_date: false, rescan_hours: 24, hold_new_at: null, private_prefixes: [], send_unknown: false, fix_safe_a_day: null, scan_new: false };

/** How versions are ordered. The default is lock_read.ts; a caller may hand in another (the fixture does). */
export interface Order { cmp(e: Ecosystem, a: string, b: string): number | null; breaking(e: Ecosystem, from: string, to: string): boolean | null }
const REAL: Order = { cmp: cmpVersion, breaking };

const RANK: Record<Severity, number> = { critical: 4, high: 3, moderate: 2, low: 1, unknown: 0 };
const top = (a: readonly Severity[]): Severity => a.reduce<Severity>((m, s) => (RANK[s] > RANK[m] ? s : m), "unknown");
const DAY = 86_400_000;
const ms = (s: string | null | undefined): number | null => { if (!s) return null; const t = Date.parse(s); return Number.isFinite(t) ? t : null; };
const day = (s: string): string => (ms(s) === null ? s : s.slice(0, 10));
const lt = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortUniq = (a: Iterable<string>): string[] => [...new Set(a)].sort(lt);
const byVersion = (o: Order, e: Ecosystem) => (a: string, b: string): number => o.cmp(e, a, b) ?? lt(a, b);
const hash = (x: unknown, n: number): string => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, n);
const one = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();

/** The one hash of a rule: Finding.rule_sha and the Hub's stored rule both come from here. Key order and prefix order do not change it. */
export function ruleSha(rule: Rule): string {
  const days = Object.entries(rule.fix_by_days).filter(([, v]) => typeof v === "number").sort(([a], [b]) => lt(a, b));
  return hash({ days, open_at_once: rule.open_at_once, use_list_date: rule.use_list_date, rescan_hours: rule.rescan_hours, hold_new_at: rule.hold_new_at, private_prefixes: sortUniq(rule.private_prefixes), send_unknown: rule.send_unknown, ...(rule.fix_safe_a_day == null ? {} : { fix_safe_a_day: rule.fix_safe_a_day }), ...(rule.scan_new ? { scan_new: true } : {}) }, 64);
}

/** When a finding must be fixed under a rule: the earliest of the days for its danger (from first sight), the days for a hole in active use (from the later
 *  of first sight and its date on the list) and, if the rule says so, the list's own due date. null: no rule, or none that applies. */
export function dueAt(f: Pick<Finding, "first_seen" | "severity" | "exploited">, rule: Rule | null): string | null {
  const start = ms(f.first_seen);
  if (!rule || start === null) return null;
  const at: number[] = [];
  const s = rule.fix_by_days[f.severity];
  if (typeof s === "number" && s >= 0) at.push(start + s * DAY);
  if (f.exploited) {
    const x = rule.fix_by_days.exploited;
    if (typeof x === "number" && x >= 0) at.push(Math.max(start, ms(f.exploited.added) ?? start) + x * DAY);
    const d = rule.use_list_date ? ms(f.exploited.due) : null;
    if (d !== null) at.push(d);
  }
  return at.length ? new Date(Math.min(...at)).toISOString() : null;
}

/** One scan of a repository, as the command sends it and the Hub stores it. packages: at least every package answer.head.holes names; direct, dev and via
 *  come from there. reach: by holeAt, the furthest reach of its copies. exploited: by advisory id. */
export interface ScanRecord { repo: string; commit: string; at: string; answer: ScanAnswer; packages: readonly Pkg[]; reach: Record<string, { reach: Reach; at: string[] }>; exploited: Record<string, ExploitedEntry> }

const copy = (f: Finding): Finding => ({ ...f, versions: [...f.versions], ids: [...f.ids], fixed: [...f.fixed], reach_at: [...f.reach_at], via: [...f.via], exploited: f.exploited ? { ...f.exploited } : null });

/** found, gone, back, not_judged: keys. gone only when the finding's file was read in full in this scan, or is no longer there and every file of its
 *  ecosystem was read in full. Otherwise the finding stays as it was, judged is false and it is in not_judged. A finding already gone stays as it was.
 *  prev: the stored findings of scan.repo (those of another repository are ignored); next: all of this repository's. */
export function reconcile(prev: readonly Finding[], scan: ScanRecord, rule: Rule | null, o?: { order?: Order }): { next: Finding[]; found: string[]; gone: string[]; back: string[]; not_judged: string[] } {
  const ord = o?.order ?? REAL;
  const mine = prev.filter((f) => f.repo === scan.repo);
  const items = new Map<string, Hole[]>();
  for (const h of scan.answer.head.holes) { const k = holeAt(h); const l = items.get(k); if (l) l.push(h); else items.set(k, [h]); }

  const claimed = new Set<Finding>(), merged = new Set<Finding>(), updated = new Map<Finding, Finding>();
  const fresh: Finding[] = [], found: string[] = [], back: string[] = [];
  for (const k of [...items.keys()].sort(lt)) {
    const holes = items.get(k)!;
    const h0 = holes[0]!;
    const hits = mine.filter((f) => !claimed.has(f) && f.file === h0.file && f.ecosystem === h0.ecosystem && f.name === h0.name && sameHole(f.ids, holes.flatMap((h) => h.ids)))
      .sort((a, b) => Number(a.gone_at !== null) - Number(b.gone_at !== null) || lt(a.first_seen, b.first_seen) || lt(a.key, b.key));
    for (const x of hits) claimed.add(x);
    for (const x of hits.slice(1)) merged.add(x);
    const p = hits[0] ?? null;

    const ids = sortUniq([...holes.flatMap((h) => h.ids), ...hits.flatMap((x) => x.ids)]);
    const sev = top(holes.map((h) => h.severity));
    const vc = byVersion(ord, h0.ecosystem);
    const versions = sortUniq(holes.map((h) => h.version)).sort(vc);
    const pk = scan.packages.filter((x) => x.ecosystem === h0.ecosystem && x.name === h0.name && x.file === h0.file && versions.includes(x.version));
    const R = scan.reach[holeAt(h0)];
    const ex = ids.map((i) => scan.exploited[i]).filter((e): e is ExploitedEntry => !!e).sort((a, b) => lt(a.added, b.added))[0];
    const base = {
      key: p ? p.key : `hf_${hash([scan.repo, h0.file, h0.ecosystem, h0.name, h0.group], 16)}`,
      repo: scan.repo, file: h0.file, ecosystem: h0.ecosystem, name: h0.name, versions, group: h0.group, ids, severity: sev,
      first_severity: p ? p.first_severity : sev,
      score: holes.filter((h) => h.severity === sev).map((h) => h.score).find((s) => s !== null) ?? null,
      fixed: sortUniq(holes.flatMap((h) => h.fixed)).filter((v) => versions.some((c) => (ord.cmp(h0.ecosystem, c, v) ?? -1) < 0)).sort(vc), // a fix for an older line is no fix for these copies
      reach: R ? R.reach : ("cannot tell" as Reach), reach_at: R ? R.at.slice(0, 5) : [],
      direct: pk.some((x) => x.direct === true) ? true : pk.length > 0 && pk.every((x) => x.direct === false) ? false : null,
      dev: pk.some((x) => x.dev === false) ? false : pk.length > 0 && pk.every((x) => x.dev === true) ? true : null,
      via: sortUniq(pk.flatMap((x) => x.via)),
      exploited: ex ? { added: ex.added, due: [ex.due, ...ids.map((i) => scan.exploited[i]?.due ?? null)].filter((d): d is string => d !== null).sort(lt)[0] ?? null } : Object.keys(scan.exploited).length ? null : p?.exploited ?? null, // no list at all: it did not answer, so what was known stays
      first_seen: p ? p.first_seen : scan.at, last_seen: scan.at, judged: true, gone_at: null, gone_commit: null,
      back: Math.max(0, ...hits.map((x) => x.back)) + (p && p.gone_at !== null ? 1 : 0),
      rule_sha: p ? p.rule_sha : rule ? ruleSha(rule) : null,
    };
    const f: Finding = { ...base, due_at: dueAt(base, rule) };
    if (p) { updated.set(p, f); if (p.gone_at !== null) back.push(f.key); } else { fresh.push(f); found.push(f.key); }
  }

  const reads = scan.answer.head.reads;
  const full = (r: { state: string; withheld: number }): boolean => r.state === "read" && r.withheld === 0;
  const judgeable = (f: Finding): boolean => { const own = reads.find((r) => r.path === f.file); return own ? full(own) : reads.filter((r) => r.ecosystem === f.ecosystem).every(full); };
  const next: Finding[] = [], gone: string[] = [], not_judged: string[] = [];
  for (const p of mine) {
    if (merged.has(p)) continue;
    const u = updated.get(p);
    if (u) next.push(u);
    else if (p.gone_at !== null) next.push(copy(p));
    else if (judgeable(p)) { next.push({ ...copy(p), judged: true, gone_at: scan.at, gone_commit: scan.commit }); gone.push(p.key); }
    else { next.push({ ...copy(p), judged: false }); not_judged.push(p.key); }
  }
  return { next: [...next, ...fresh], found, gone, back, not_judged };
}

const REACH_RANK: Record<Reach, number> = { called: 0, imported: 1, "cannot tell": 1, "tests only": 2, "not imported": 3 };
/** Most urgent first: came back, then on the public list of holes in active use, past fix-by, danger, reach ("cannot tell" counts as reached), shipped
 *  (a dev flag of null counts as shipped), has a fix; then oldest. Gone rows come last. Returns a new list. */
export function order(fs: readonly Finding[], now: string): Finding[] {
  const t = ms(now);
  const rank = (f: Finding): number[] => [
    f.gone_at !== null ? 1 : 0,
    f.back > 0 ? 0 : 1,
    f.exploited ? 0 : 1,
    t !== null && ms(f.due_at) !== null && ms(f.due_at)! < t ? 0 : 1,
    -RANK[f.severity],
    REACH_RANK[f.reach],
    f.dev === true ? 1 : 0,
    f.fixed.length ? 0 : 1,
  ];
  return [...fs].sort((a, b) => {
    const x = rank(a), y = rank(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
    return lt(a.first_seen, b.first_seen) || lt(a.key, b.key);
  });
}

/** Every fixed version of every hole of a package, plus the fixed versions of the holes `known` lists for those. Called and scanned in turn until it returns
 *  nothing new: a version `known` has no key for is returned again, so the caller stops when an ask adds none. Findings already gone are not asked about. */
export function candidateVersions(fs: readonly Finding[], known: ScanAnswer["versions"]): PkgRef[] {
  const start = new Map<string, { e: Ecosystem; name: string; v: string[] }>();
  for (const f of fs) {
    if (f.gone_at !== null) continue;
    const k = `${f.ecosystem}|${f.name}`;
    const s = start.get(k) ?? { e: f.ecosystem, name: f.name, v: [] };
    s.v.push(...f.fixed);
    start.set(k, s);
  }
  const out: PkgRef[] = [];
  for (const s of start.values()) for (const v of poolOf(s.e, s.name, s.v, known)) if (!Object.hasOwn(known, `${s.e}|${s.name}|${v}`)) out.push({ ecosystem: s.e, name: s.name, version: v });
  return out.sort((a, b) => lt(`${a.ecosystem}|${a.name}|${a.version}`, `${b.ecosystem}|${b.name}|${b.version}`));
}
/** The versions to consider: the starting ones and, for each that `known` answers, the fixed versions of the holes it lists. */
function poolOf(e: Ecosystem, name: string, start: readonly string[], known: ScanAnswer["versions"]): string[] {
  const seen = new Set<string>(), q = [...start];
  while (q.length) {
    const v = q.pop()!;
    if (seen.has(v)) continue;
    seen.add(v);
    const k = `${e}|${name}|${v}`;
    if (Object.hasOwn(known, k)) for (const h of known[k]!) q.push(...h.fixed);
  }
  return [...seen];
}

export type StepKind = "safe" | "breaking" | "no fix";
/** One copy of one package. clears, stays, comes: groups. */
export interface FixStep { ecosystem: Ecosystem; name: string; file: string; from: string; to: string | null; kind: StepKind; direct: boolean | null; clears: string[]; stays: string[]; comes: string[] }
/** key: the same for the same work on the next call. findings: keys. */
export interface FixGroup { key: string; repo: string; kind: StepKind; steps: FixStep[]; findings: string[] }

/** to: the lowest candidate above the copy with no known hole, a pre-release only when nothing else is clean; if none is clean, the least dangerous one that
 *  clears something and brings nothing worse than what it clears, with stays and comes filled; else null. A candidate missing from `known`, or one that cannot be ordered against the copy, is never chosen. Copies of one package in one file stay in
 *  one group, the breaking one when any of them breaks: a hole is gone from a file only when every copy is. All safe steps of a repository are one group,
 *  each breaking package is its own, and the steps with no fix are one. Findings not judged or already gone are left out. `known` must hold the answers for
 *  the candidates (run candidateVersions and scan until it returns nothing new); a version nobody answered for reads as "no fix". */
export function plan(fs: readonly Finding[], known: ScanAnswer["versions"], o?: { order?: Order }): FixGroup[] {
  const ord = o?.order ?? REAL;
  const live = fs.filter((f) => f.gone_at === null && f.judged);
  const bundles = new Map<string, Finding[]>();
  for (const f of live) { const k = JSON.stringify([f.repo, f.file, f.ecosystem, f.name]); const l = bundles.get(k); if (l) l.push(f); else bundles.set(k, [f]); }

  const made: { repo: string; kind: StepKind; name: string; steps: FixStep[]; findings: string[] }[] = [];
  for (const k of [...bundles.keys()].sort(lt)) {
    const F = bundles.get(k)!;
    const f0 = F[0]!;
    const e = f0.ecosystem;
    const vc = byVersion(ord, e);
    const pool = poolOf(e, f0.name, F.flatMap((f) => f.fixed), known);
    const steps: FixStep[] = [];
    for (const c of sortUniq(F.flatMap((f) => f.versions)).sort(vc)) {
      const fc = F.filter((f) => f.versions.includes(c));
      const dir = fc.map((f) => f.direct);
      const direct = dir.some((d) => d === true) ? true : dir.every((d) => d === false) ? false : null;
      const above = pool.filter((v) => { const x = ord.cmp(e, c, v); return x !== null && x < 0 && Object.hasOwn(known, `${e}|${f0.name}|${v}`); }).sort(vc);
      const at = (v: string) => known[`${e}|${f0.name}|${v}`]!;
      const kindOf = (to: string): StepKind => (ord.breaking(e, c, to) === false ? "safe" : "breaking");
      const step = (to: string | null, kind: StepKind, clears: string[], stays: string[], comes: string[]): FixStep => ({ ecosystem: e, name: f0.name, file: f0.file, from: c, to, kind, direct, clears: sortUniq(clears), stays: sortUniq(stays), comes: sortUniq(comes) });
      const none = above.filter((v) => at(v).length === 0), final = isPreRelease(e, c) ? none : none.filter((v) => !isPreRelease(e, v));
      const clean = final[0] ?? none[0]; // a pre-release only when nothing else is clean
      if (clean !== undefined) { steps.push(step(clean, kindOf(clean), fc.map((f) => f.group), [], [])); continue; }
      const scored = above.map((v) => {
        const hs = at(v);
        const stays = F.filter((f) => hs.some((h) => sameHole(f.ids, h.ids)));
        const comes = hs.filter((h) => !F.some((f) => sameHole(f.ids, h.ids)));
        const clears = fc.filter((f) => !hs.some((h) => sameHole(f.ids, h.ids)));
        return { v, stays, comes, clears, worst: Math.max(0, ...hs.map((h) => RANK[h.severity])) };
      }).filter((s) => s.clears.length > 0 && Math.max(0, ...s.comes.map((h) => RANK[h.severity])) <= Math.max(...s.clears.map((f) => RANK[f.severity]))).sort((a, b) => a.worst - b.worst || a.stays.length + a.comes.length - (b.stays.length + b.comes.length) || vc(a.v, b.v));
      const best = scored[0];
      if (best) steps.push(step(best.v, kindOf(best.v), best.clears.map((f) => f.group), best.stays.map((f) => f.group), best.comes.map((h) => h.group)));
      else steps.push(step(null, "no fix", [], fc.map((f) => f.group), []));
    }
    const kind: StepKind = steps.some((s) => s.kind === "breaking") ? "breaking" : steps.some((s) => s.kind === "safe") ? "safe" : "no fix";
    made.push({ repo: f0.repo, kind, name: f0.name, steps, findings: F.map((f) => f.key).sort(lt) });
  }

  const out: FixGroup[] = [];
  const mk = (repo: string, kind: StepKind, steps: FixStep[], findings: string[]): void => {
    const s = [...steps].sort((a, b) => lt(a.file, b.file) || lt(a.ecosystem, b.ecosystem) || lt(a.name, b.name) || byVersion(ord, a.ecosystem)(a.from, b.from));
    out.push({ key: `hg_${hash([repo, kind, s.map((x) => [x.file, x.ecosystem, x.name, x.from, x.to])], 16)}`, repo, kind, steps: s, findings: sortUniq(findings) });
  };
  for (const repo of sortUniq(made.map((m) => m.repo))) {
    const here = made.filter((m) => m.repo === repo);
    for (const kind of ["safe", "breaking", "no fix"] as const) {
      const ofKind = here.filter((m) => m.kind === kind);
      if (!ofKind.length) continue;
      if (kind === "breaking") for (const m of ofKind) mk(repo, kind, m.steps, m.findings);
      else mk(repo, kind, ofKind.flatMap((m) => m.steps), ofKind.flatMap((m) => m.findings));
    }
  }
  return out;
}

/** One advisory a task names. at null: a person typed the id, so it means every package and file that has it. One advisory often covers several packages,
 *  some with no fix, so a fix Loki plans always says which one it means. */
export interface Asked { id: string; at: { ecosystem: Ecosystem; name: string; file: string } | null }

const RULES = [
  "Use the package manager's own commands, in this order.",
  "First update inside the version ranges the project already allows.",
  "If that is not enough for a direct package, raise its range, but only to a version that is not a breaking step.",
  "For an indirect package use the package manager's own override setting.",
  "Never make a breaking step of a direct package unless the line \"Breaking step agreed for\" below names it.",
  "Never add or change an ignore file or a scanner setting, never delete a lockfile, and never copy a package's code into the project.",
  "Install again afterwards so the lockfile and the installed packages agree.",
  "If none of this works, say why and stop; the hole then needs a breaking step of its parent package.",
];
const FIX = "Fix: ", COME = "Known to come with it: ", OKAY = "Breaking step agreed for: ";
const ECOS: readonly string[] = ["npm", "PyPI", "Go", "crates.io"];

/** Ids, names, versions, files and the rules of the fix; never advisory text. What does not fit `max` characters waits for the next pull request; copies of
 *  one package in one file are never split. A group with no step that moves anything gives an empty brief. */
export function fixBrief(g: FixGroup, max: number): { brief: string; steps: FixStep[]; waiting: FixStep[] } {
  const keyOf = (s: FixStep): string => JSON.stringify([s.file, s.ecosystem, s.name]);
  const bundles = new Map<string, FixStep[]>();
  for (const s of g.steps) { const l = bundles.get(keyOf(s)); if (l) l.push(s); else bundles.set(keyOf(s), [s]); }
  const entry = (id: string, s: FixStep): string[] => [id, s.ecosystem, one(s.name), one(s.file)];
  const uniq = (l: string[][]): string[][] => [...new Map(l.map((x) => [JSON.stringify(x), x])).values()].sort((a, b) => lt(JSON.stringify(a), JSON.stringify(b)));
  const render = (bs: FixStep[][]): string => {
    const steps = bs.flat();
    const asked: string[][] = [], accepted: string[][] = [];
    for (const b of bs) {
      const stays = new Set(b.flatMap((s) => s.stays));
      for (const s of b) {
        for (const id of s.clears) if (!stays.has(id)) asked.push(entry(id, s));
        for (const id of [...s.stays, ...s.comes]) accepted.push(entry(id, s));
      }
    }
    const L = [`Fix known holes in the dependencies of ${one(g.repo)}. Change dependency files only.`, "Move these packages, one line for each copy:"];
    for (const s of steps) L.push(`- ${s.ecosystem} ${one(s.name)} in ${one(s.file)}: ${s.to === null ? `${s.from} stays, no fixed version is known` : `${s.from} to ${s.to}`}, ${s.direct === true ? "direct" : s.direct === false ? "indirect" : "direct or indirect"}`);
    L.push(...RULES, `${FIX}${JSON.stringify(uniq(asked))}`, `${COME}${JSON.stringify(uniq(accepted))}`);
    if (g.kind === "breaking") L.push(`${OKAY}${JSON.stringify(uniq(steps.map((s) => [s.ecosystem, one(s.name)])))}`);
    return L.join("\n");
  };
  const taken: FixStep[][] = [], waiting: FixStep[] = [];
  for (const b of bundles.values()) {
    if (!b.some((s) => s.to !== null)) continue;
    if (render([...taken, b]).length <= max) taken.push(b); else waiting.push(...b);
  }
  return taken.length ? { brief: render(taken), steps: taken.flat(), waiting } : { brief: "", steps: [], waiting };
}

const lineOf = (task: string, head: string): unknown[] | null => {
  const l = task.split(/\r?\n/).find((x) => x.startsWith(head));
  if (l === undefined) return null;
  try { const j: unknown = JSON.parse(l.slice(head.length)); return Array.isArray(j) ? j : null; } catch { return null; }
};
const asAsked = (l: unknown[]): Asked[] => l.flatMap((x) => (Array.isArray(x) && x.length === 4 && x.every((y) => typeof y === "string") && ECOS.includes(String(x[1])) ? [{ id: x[0] as string, at: { ecosystem: x[1] as Ecosystem, name: x[2] as string, file: x[3] as string } }] : []));

/** The lines fixBrief writes: "Fix:", "Known to come with it:" and, for a breaking group a person said go to, "Breaking step agreed for:". For any other task
 *  (or a "Fix:" line that does not parse) every HOLE_ID match is asked, in the case the advisory data writes it, and the rest is empty. */
export function parseBrief(task: string): { asked: Asked[]; accepted: Asked[]; breaking_ok: { ecosystem: Ecosystem; name: string }[] } {
  const fix = lineOf(task, FIX);
  if (!fix) return { asked: sortUniq((task.match(HOLE_ID) ?? []).map(normId)).map((id) => ({ id, at: null })), accepted: [], breaking_ok: [] };
  const okay = lineOf(task, OKAY) ?? [];
  return {
    asked: asAsked(fix),
    accepted: asAsked(lineOf(task, COME) ?? []),
    breaking_ok: okay.flatMap((x) => (Array.isArray(x) && x.length === 2 && typeof x[1] === "string" && ECOS.includes(String(x[0])) ? [{ ecosystem: x[0] as Ecosystem, name: x[1] }] : [])),
  };
}

export type HoleState = "open" | "fix running" | "pull request open" | "merged" | "gone" | "live" | "came back" | "declined" | "waits on a person" | "accepted until" | "does not apply" | "no fix yet" | "not judged";
export type DecisionKind = "does_not_apply" | "accept_until" | "go_breaking" | "accept_new" | "declined_reason" | "withdraw";
export interface Decision { kind: DecisionKind; reason: string | null; until: string | null; by: string; at: string }
/** What a Hub knows about a finding besides the scan; null: this Hub does not know. decision: the newest that still holds, null after a withdraw. step: from plan(). */
export interface Joined { decision: Decision | null; step: StepKind | null; change: { id: string; verdict: string | null; pr_url: string | null; pr_state: "open" | "merged" | "closed" | null; reverted: boolean | null; deploy_status: string | null; deploy_at: string | null } | null; running: boolean }

/** The state of one row and one plain sentence for it. Order: gone or live; a person's decision that holds (does not apply, accepted until); a fix running;
 *  a pull request open, merged or closed without merging; not judged; came back; no fix yet; waits on a person (a breaking step with no go); open. */
export function stateOf(f: Finding, j: Joined, now: string): { state: HoleState; say: string } {
  const t = ms(now);
  const d = j.decision && j.decision.kind !== "withdraw" ? j.decision : null;
  const ends = d ? ms(d.until) : null;
  const ended = d !== null && ends !== null && t !== null && ends <= t;
  const holds = d !== null && !ended && (d.until !== null || d.kind === "does_not_apply" || d.kind === "declined_reason" || d.kind === "go_breaking");
  const ch = j.change;
  const what = `${f.name} ${f.versions.join(", ")}`;
  const sev = f.severity === "unknown" ? "known" : `known ${f.severity}`;
  const late = f.due_at !== null && t !== null && ms(f.due_at) !== null && ms(f.due_at)! < t;
  const tail = `${f.exploited ? " It is on the public list of holes in active use." : ""}${f.due_at ? (late ? ` It is past its fix-by date of ${day(f.due_at)}.` : ` Fix by ${day(f.due_at)}.`) : ""}`;
  const lapsed = d !== null && ended ? `The earlier decision by ${d.by} ended on ${day(d.until!)}. ` : "";
  const R = (state: HoleState, say: string): { state: HoleState; say: string } => ({ state, say: `${lapsed}${say}` });

  if (f.gone_at !== null) {
    const when = `Gone since ${day(f.gone_at)}${f.gone_commit ? ` (commit ${f.gone_commit.slice(0, 7)})` : ""}`;
    if (ch && ch.deploy_status === "succeeded" && ch.deploy_at !== null) return R("live", `${when}, and the fix is live.`);
    return R("gone", ch && ch.deploy_status === "rolled_back" ? `${when}, but its deploy was rolled back.` : `${when}.`);
  }
  if (d && holds && d.kind === "does_not_apply") return R("does not apply", `${d.by} decided on ${day(d.at)} that this does not apply here${d.until ? `, until ${day(d.until)}` : ""}.`);
  if (d && holds && (d.kind === "accept_until" || d.kind === "accept_new")) return R("accepted until", `${d.by} accepted this until ${day(d.until!)}.`);
  if (j.running) return R("fix running", `A fix for ${what} is running.`);
  if (ch && ch.pr_state === "open") return R("pull request open", `A pull request with the fix is open${ch.verdict ? `, labelled ${ch.verdict}` : ""}.`);
  if (ch && ch.pr_state === "merged" && ch.reverted !== true && f.back === 0) return R("merged", "The fix is merged and waits for the next scan to show it gone.");
  if ((ch && ch.pr_state === "closed" && ch.reverted !== true) || (d && holds && d.kind === "declined_reason")) return R("declined", `The pull request was closed without merging${d && d.kind === "declined_reason" ? `, and ${d.by} gave a reason` : ""}.`);
  if (!f.judged) return R("not judged", `The last scan could not read ${f.file} in full, so it cannot say whether ${what} still has this hole.`);
  if (f.back > 0) return R("came back", `This hole was fixed and is listed again in ${what}.${tail}`);
  if (j.step === "no fix") return R("no fix yet", f.fixed.length ? `The advisory names ${f.fixed.join(" or ")} as fixed, but no version is known that is better than ${what}.${tail}` : `No fixed version of ${f.name} is known yet.${tail}`);
  if (j.step === "breaking" && !(d && holds && d.kind === "go_breaking")) return R("waits on a person", `The fix for ${what} is a breaking step and waits for a person to say go.${tail}`);
  return R("open", `${what} has a ${sev} hole${f.fixed.length ? `, fixed in ${f.fixed.join(" or ")}` : ""}.${tail}`);
}

/** The one definition of every number. open: every row still listed, so not gone, live or not judged (set-aside rows included, shown by their state).
 *  past_fix_by: open rows with a fix-by date before now that nobody set aside. gone: gone and live. came_back: state "came back". waiting: rows that cannot move
 *  without a person: "waits on a person", "no fix yet" and "declined". not_judged: state "not judged". */
export function holeCounts(rows: readonly { f: Finding; state: HoleState }[], now: string): { open: number; past_fix_by: number; gone: number; came_back: number; waiting: number; not_judged: number } {
  const t = ms(now);
  const c = { open: 0, past_fix_by: 0, gone: 0, came_back: 0, waiting: 0, not_judged: 0 };
  for (const { f, state } of rows) {
    if (state === "gone" || state === "live") { c.gone++; continue; }
    if (state === "not judged") { c.not_judged++; continue; }
    c.open++;
    if (state === "came back") c.came_back++;
    if (state === "waits on a person" || state === "no fix yet" || state === "declined") c.waiting++;
    if (state !== "does not apply" && state !== "accepted until" && t !== null && ms(f.due_at) !== null && ms(f.due_at)! < t) c.past_fix_by++;
  }
  return c;
}

const yn = (b: boolean | null): string | null => (b === null ? null : b ? "yes" : "no");
/** decisions: all of them, oldest first. now: for the time a hole has been open. One flat row per finding; every value is text, a number or null. */
export function reportRows(rows: readonly { f: Finding; j: Joined; state: HoleState; decisions: readonly Decision[] }[], now: string): Record<string, string | number | null>[] {
  const t = ms(now);
  return rows.map(({ f, j, state, decisions }) => {
    const start = ms(f.first_seen), end = ms(f.gone_at) ?? t, due = ms(f.due_at);
    const ch = j.change;
    const fixBy = due === null ? null : f.gone_at !== null ? (ms(f.gone_at)! <= due ? "met" : "missed") : t !== null && due < t ? "missed" : "not yet due";
    return {
      key: f.key, repo: f.repo, file: f.file, ecosystem: f.ecosystem, package: f.name, versions: f.versions.join("; "), group: f.group, ids: f.ids.join("; "),
      severity: f.severity, severity_first: f.first_severity, score: f.score, reach: f.reach, reach_at: f.reach_at.join("; "), direct: yn(f.direct), dev: yn(f.dev), via: f.via.join("; "),
      fixed_in: f.fixed.join("; "), exploited_added: f.exploited ? f.exploited.added : null, exploited_due: f.exploited ? f.exploited.due : null,
      state, first_seen: f.first_seen, last_seen: f.last_seen, judged: f.judged ? "yes" : "no", gone_at: f.gone_at, gone_commit: f.gone_commit, came_back: f.back,
      days_open: start !== null && end !== null ? Math.max(0, Math.floor((end - start) / DAY)) : null,
      fix_by: f.due_at, fix_by_result: fixBy, rule_sha: f.rule_sha,
      decisions: decisions.map((d) => one(`${day(d.at)} ${d.by} ${d.kind}${d.until ? ` until ${day(d.until)}` : ""}${d.reason ? `: ${d.reason}` : ""}`)).join(" | "),
      change: ch ? ch.id : null, pull_request: ch ? ch.pr_url : null, pull_request_state: ch ? ch.pr_state : null, receipt_verdict: ch ? ch.verdict : null, reverted: ch ? yn(ch.reverted) : null,
      deploy_status: ch ? ch.deploy_status : null, deploy_at: ch ? ch.deploy_at : null,
      live: state === "live" ? "yes" : ch && ch.deploy_status !== null ? "no" : "not known",
    };
  });
}
