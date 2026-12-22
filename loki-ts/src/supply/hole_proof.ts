// The proof half of the known-holes work: did the holes a change was asked to fix go, did anything come that nobody asked for, and was the change
// checked on the packages its lockfile names. New file: supply_guard.ts owns "does this new package exist", findings.ts owns a found hole over time, and
// nothing owns the judgement of one change against the holes of its base. It reads dependency files from git and the folder, asks one scanner once, and
// never writes. It gives no road to VERIFIED: holeCandidates hands a check to the rule in util/label_gate.ts, and `lowers` can only lower.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_RULE, parseBrief, type Rule } from "./findings.ts";
import { breaking, cmpVersion, depFilesAt, type FileRead, isDepFile, type LockText, type Pkg, privateNames, readDeps, sendable } from "./lock_read.ts";
import type { Ecosystem } from "./lock_read.ts";
import { HOLE_ID, type Hole, holeAt, holeScanner, type HoleScanner, normId, sameHole, type ScanAnswer, type Severity } from "./scanner.ts";

export type HowFixed = "lockfile only" | "range raised" | "parent raised" | "override" | "other";
export interface HoleProofBlock { scanner: string; scanner_version: string; source_at: string; answer_sha256: string; base_commit: string; reads: { base: FileRead[]; head: FileRead[] }; asked: string[]; gone: string[]; stays: string[]; came: string[]; accepted: string[]; not_listed_before: string[]; unasked: string[]; moved_breaking: string[]; version_down: string[]; hidden: string[]; how: Record<string, HowFixed>; install: { needed: boolean; fresh: boolean; ok: boolean; differs: string[] }; only_dependency_files: boolean; stands: boolean; lowers: "none" | "NOT_PROVEN" | "FAILED"; why: string }

export interface HoleProofAsk {
  repoDir: string; base: string; task: string | null; changed: readonly string[];
  install: { needed: boolean; fresh: boolean; ok: boolean };
  rule: Rule | null; env: NodeJS.ProcessEnv; scanner?: HoleScanner;
  /** Whether the repository's own checks ran and none was red. Absent: not known, so the proof does not stand. */
  checks?: { green: boolean };
  /** The dependency files of both sides when they are not at the base commit and in the folder (a pull request judged from two checkouts). */
  files?: { base: readonly LockText[]; head: readonly LockText[] };
}

const RANK: Record<Severity, number> = { critical: 4, high: 3, moderate: 2, low: 1, unknown: 0 };
const lt = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (a: Iterable<string>): string[] => [...new Set(a)].sort(lt);
const ECOS: readonly Ecosystem[] = ["npm", "PyPI", "Go", "crates.io"];
const NEEDS_INSTALL = new Set<string>(["npm", "PyPI"]); // Go and Cargo build from the lockfile

/** Files that tell a scanner to look away, and the settings of the ones in common use. A change that adds or edits one is hiding a finding. */
const IGNORE_FILE = /(^|\/)(\.?osv-scanner\.toml|\.osvignore|\.snyk|\.trivyignore(\.yaml)?|\.grype\.ya?ml|\.npmauditignore|\.nsprc|audit-ci\.jsonc?|\.pip-audit\.toml|\.safety-policy\.ya?ml|deny\.toml|\.cargo\/audit\.toml|audit\.toml|\.dependency-check-suppressions\.xml|\.yarnrc\.yml|\.npmrc)$/;

/** True when a dependency file of an ecosystem that is installed from disk is among the changed paths: the install facts a proof needs. */
export function installNeededFor(changed: readonly string[]): boolean {
  return changed.some((p) => isDepFile(p) && !/(^|\/)(go\.(mod|sum)|Cargo\.(lock|toml))$/.test(p));
}

const same = (a: { file: string; ecosystem: string; name: string; ids: readonly string[] }, b: { file: string; ecosystem: string; name: string; ids: readonly string[] }): boolean =>
  a.file === b.file && a.ecosystem === b.ecosystem && a.name === b.name && sameHole(a.ids, b.ids);

function fullRead(reads: readonly FileRead[], eco: Ecosystem): boolean {
  return reads.filter((r) => r.ecosystem === eco).every((r) => r.state === "read" && r.withheld === 0);
}
const pkgKey = (p: { ecosystem: string; name: string; file: string }): string => `${p.ecosystem}|${p.name}|${p.file}`;

/** How a gone hole was fixed, from the manifests and lockfiles of both sides. */
function howOf(h: Hole, base: readonly LockText[], head: readonly LockText[], basePk: readonly Pkg[], headPk: readonly Pkg[]): HowFixed {
  const dir = dirname(h.file) === "." ? "" : `${dirname(h.file)}/`;
  const txt = (l: readonly LockText[], p: string): string | null => l.find((x) => x.path === p)?.text ?? null;
  const manifest = (l: readonly LockText[]): Record<string, unknown> | null => { const t = txt(l, `${dir}package.json`); if (t === null) return null; try { const j: unknown = JSON.parse(t); return j && typeof j === "object" ? (j as Record<string, unknown>) : null; } catch { return null; } };
  const bm = manifest(base), hm = manifest(head);
  const sect = (m: Record<string, unknown> | null, k: string): Record<string, unknown> => { const v = m?.[k]; return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}; };
  const ranges = (m: Record<string, unknown> | null): Record<string, unknown> => ({ ...sect(m, "dependencies"), ...sect(m, "devDependencies"), ...sect(m, "optionalDependencies"), ...sect(m, "peerDependencies") });
  if (h.ecosystem === "npm" && bm && hm) {
    const ov = (m: Record<string, unknown>): string => JSON.stringify([sect(m, "overrides"), sect(m, "resolutions"), sect(sect(m, "pnpm"), "overrides")]);
    if (ov(bm) !== ov(hm) && ov(hm).includes(JSON.stringify(h.name).slice(1, -1))) return "override";
    if (JSON.stringify(ranges(bm)[h.name]) !== JSON.stringify(ranges(hm)[h.name])) return "range raised";
    const viaOf = (pk: readonly Pkg[]): string[] => pk.filter((p) => p.ecosystem === h.ecosystem && p.name === h.name && p.file === h.file).flatMap((p) => p.via);
    const parents = sorted([...viaOf(basePk), ...viaOf(headPk)]);
    const movedParent = parents.some((n) => { const a = basePk.find((p) => p.name === n && p.file === h.file), b = headPk.find((p) => p.name === n && p.file === h.file); return !!a && !!b && a.version !== b.version; });
    if (movedParent) return "parent raised";
    return "lockfile only";
  }
  const manifestsMoved = base.some((b) => !isLock(b.path) && head.find((x) => x.path === b.path)?.text !== b.text);
  return manifestsMoved ? "other" : "lockfile only";
}
/** A package.json whose change is more than its dependency sections (scripts, main, bin, anything else) is a code change, not a dependency change. */
function manifestOnlyDeps(base: readonly LockText[], head: readonly LockText[], changed: readonly string[]): boolean {
  const strip = (t: string | null): string | null => {
    if (t === null) return null;
    try {
      const j = JSON.parse(t) as Record<string, unknown>;
      if (!j || typeof j !== "object" || Array.isArray(j)) return t;
      for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions", "version"]) delete j[k];
      const pn = j["pnpm"]; if (pn && typeof pn === "object") { delete (pn as Record<string, unknown>)["overrides"]; if (Object.keys(pn).length === 0) delete j["pnpm"]; }
      return JSON.stringify(j);
    } catch { return t; }
  };
  return changed.filter((p) => /(^|\/)package\.json$/.test(p)).every((p) => strip(base.find((x) => x.path === p)?.text ?? null) === strip(head.find((x) => x.path === p)?.text ?? null));
}
const isLock = (p: string): boolean => /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|uv\.lock|poetry\.lock|Cargo\.lock|go\.sum)$/.test(p);

/** The asked packages as the folder has them installed, against what the lockfile of the change says. Npm and a virtual environment only. */
function installedDiffers(repoDir: string, asked: readonly Pkg[]): string[] {
  const out: string[] = [];
  for (const p of asked) {
    const dir = dirname(p.file) === "." ? repoDir : join(repoDir, dirname(p.file));
    if (p.ecosystem === "npm") {
      let seen: string | null = null;
      for (const root of [dir, repoDir]) {
        const f = join(root, "node_modules", ...p.name.split("/"), "package.json");
        if (existsSync(f)) { try { seen = String((JSON.parse(readFileSync(f, "utf8")) as { version?: unknown }).version ?? ""); } catch { seen = null; } break; }
      }
      if (seen === null) out.push(`${p.name}: lock ${p.version}, not installed`);
      else if (seen !== p.version) out.push(`${p.name}: lock ${p.version}, installed ${seen}`);
    } else if (p.ecosystem === "PyPI") {
      const norm = p.name.toLowerCase().replace(/[-_.]+/g, "_");
      let seen: string | null | undefined;
      for (const venv of [".venv", "venv"]) {
        const lib = join(dir, venv, "lib");
        if (!existsSync(lib)) continue;
        try {
          for (const py of readdirSync(lib)) {
            const site = join(lib, py, "site-packages");
            if (!existsSync(site)) continue;
            const hit = readdirSync(site).map((n) => /^(.+)-([^-]+)\.dist-info$/.exec(n)).find((m) => m && m[1]!.toLowerCase().replace(/[-_.]+/g, "_") === norm);
            seen = hit ? hit[2]! : seen ?? null;
          }
        } catch { seen = null; }
        break;
      }
      if (seen === undefined) continue; // no virtual environment on disk: nothing to compare
      if (seen === null) out.push(`${p.name}: lock ${p.version}, not installed`);
      else if (cmpVersion("PyPI", seen, p.version) !== 0) out.push(`${p.name}: lock ${p.version}, installed ${seen}`);
    }
  }
  return sorted(out);
}

function block(a: HoleProofAsk, b: Partial<HoleProofBlock> & { why: string; lowers: HoleProofBlock["lowers"] }): HoleProofBlock {
  return {
    scanner: "", scanner_version: "", source_at: "", answer_sha256: "", base_commit: a.base, reads: { base: [], head: [] }, asked: [], gone: [], stays: [], came: [], accepted: [], not_listed_before: [], unasked: [], moved_breaking: [], version_down: [], hidden: [], how: {},
    install: { ...a.install, differs: [] }, only_dependency_files: a.changed.length > 0 && a.changed.every(isDepFile), stands: false, ...b,
  };
}

export async function holeProof(a: HoleProofAsk): Promise<HoleProofBlock | null> {
  const depChanged = a.changed.some(isDepFile), task = a.task ?? "";
  const brief = parseBrief(task), asked = brief.asked;
  const namesAdvisory = asked.length > 0 || (task.match(HOLE_ID) ?? []).length > 0;
  if (!depChanged && !namesAdvisory) return null;
  const rule = a.rule ?? DEFAULT_RULE;
  const fixRun = asked.length > 0;
  // A run that was not asked to fix a hole keeps its label, except under the organisation's own floor (hold_new_at), which only a new hole at or above it can use.
  const floor = rule.hold_new_at;
  const lowerOf = (kind: "NOT_PROVEN" | "FAILED", forFloor = false): HoleProofBlock["lowers"] => (fixRun || (forFloor && floor !== null) ? kind : "none");

  const baseFiles = a.files ? a.files.base : depFilesAt(a.repoDir, a.base), headFiles = a.files ? a.files.head : depFilesAt(a.repoDir, null);
  if (baseFiles === null || headFiles === null) return block(a, { why: "the dependency files of the base commit or of the change could not be read, so no hole was judged", lowers: lowerOf("NOT_PROVEN") });

  const priv = await privateNames(a.repoDir, a.env, { private_prefixes: rule.private_prefixes, send_unknown: rule.send_unknown });
  const baseRead = readDeps(baseFiles, priv), headRead = readDeps(headFiles, priv);
  const scanner = a.scanner ?? holeScanner(a.env["LOKI_HOLE_SCANNER"]);
  const res = await scanner.scan({ head: { files: headFiles, packages: headRead.packages, reads: headRead.reads }, base: { files: baseFiles, packages: baseRead.packages, reads: baseRead.reads }, versions: [] }, priv, a.env);
  const reads = { base: baseRead.reads, head: headRead.reads };
  if (!res.ok) return block(a, { reads, scanner: scanner.name, why: `the scan could not run (${res.reason}), so no hole was judged`, lowers: lowerOf("NOT_PROVEN") });
  const ans: ScanAnswer = res.value;
  if (ans.base === null) return block(a, { reads, scanner: ans.scanner, scanner_version: ans.scanner_version, source_at: ans.source_at, answer_sha256: ans.sha256, why: "the scan gave no answer for the base commit, so no hole was judged", lowers: lowerOf("NOT_PROVEN") });

  const bh = ans.base.holes, hh = ans.head.holes;
  const inHead = (h: Hole): boolean => hh.some((x) => same(x, h)), inBase = (h: Hole): boolean => bh.some((x) => same(x, h));
  const stayed = bh.filter(inHead), left = bh.filter((h) => !inHead(h)), came = hh.filter((h) => !inBase(h));

  // Which base holes were asked for.
  const askedHoles = (): Hole[] => {
    const hit = new Map<string, Hole>();
    for (const q of asked) for (const h of bh) if (h.ids.some((i) => normId(i) === q.id) && (q.at === null || (q.at.ecosystem === h.ecosystem && q.at.name === h.name && q.at.file === h.file))) hit.set(holeAt(h), h);
    return [...hit.values()];
  };
  const askedBase = askedHoles();
  const notListed = sorted(asked.filter((q) => !askedBase.some((h) => h.ids.some((i) => normId(i) === q.id))).map((q) => q.id));
  const acceptedHoles = (hs: readonly Hole[]): Hole[] => hs.filter((h) => brief.accepted.some((q) => h.ids.some((i) => normId(i) === q.id) && (q.at === null || (q.at.ecosystem === h.ecosystem && q.at.name === h.name && q.at.file === h.file))));
  const accepted = acceptedHoles([...came, ...stayed]);
  const unplanned = came.filter((h) => !accepted.includes(h));
  const askedStill = askedBase.filter(inHead), askedGone = askedBase.filter((h) => !inHead(h));

  // Hidden: a scanner setting or an ignore file added or edited, or a lockfile deleted.
  const hidden: string[] = [];
  for (const p of a.changed) if (IGNORE_FILE.test(p)) hidden.push(`${p} was added or changed`);
  for (const f of baseFiles) if (isLock(f.path) && f.text !== null && !headFiles.some((x) => x.path === f.path)) hidden.push(`${f.path} was deleted`);
  const hiddenOut = sorted(hidden);

  // Moves nobody asked for, and versions that went down. Judged only for a run that was asked to fix.
  const moved: string[] = [], down: string[] = [];
  const askedPkgs = new Set(askedBase.map((h) => `${h.ecosystem}|${h.name}`));
  const okBreaking = new Set(brief.breaking_ok.map((x) => `${x.ecosystem}|${x.name}`));
  if (fixRun) {
    const headBy = new Map<string, Pkg[]>();
    for (const p of headRead.packages) { const l = headBy.get(pkgKey(p)); if (l) l.push(p); else headBy.set(pkgKey(p), [p]); }
    const seenBase = new Set<string>();
    for (const b of baseRead.packages) {
      const k = pkgKey(b); if (seenBase.has(`${k}|${b.version}`)) continue; seenBase.add(`${k}|${b.version}`);
      const hs = headBy.get(k) ?? [];
      const wanted = askedPkgs.has(`${b.ecosystem}|${b.name}`);
      if (hs.length === 0) { if (!wanted && b.direct === true) down.push(`${b.ecosystem} ${b.name} in ${b.file}: removed`); continue; }
      if (hs.some((h) => h.version === b.version)) continue;
      const to = hs.map((h) => h.version).sort(lt)[0]!;
      const order = cmpVersion(b.ecosystem, b.version, to);
      if (order !== null && order > 0 && hs.every((h) => (cmpVersion(b.ecosystem, b.version, h.version) ?? 0) > 0)) down.push(`${b.ecosystem} ${b.name} in ${b.file}: ${b.version} to ${to}`);
      if (b.direct === true && !wanted) moved.push(`${b.ecosystem} ${b.name} in ${b.file}: ${b.version} to ${to}, no step asked for it`);
      else if (b.direct === true && wanted && !okBreaking.has(`${b.ecosystem}|${b.name}`)) {
        if (hs.some((h) => breaking(b.ecosystem, b.version, h.version) === true)) moved.push(`${b.ecosystem} ${b.name} in ${b.file}: ${b.version} to ${to}, a breaking step with no go`);
      }
    }
  }

  const how: Record<string, HowFixed> = {};
  for (const h of left) how[holeAt(h)] = howOf(h, baseFiles, headFiles, baseRead.packages, headRead.packages);

  // Completeness: every dependency file of an asked hole's ecosystem was read in full on both sides.
  const ecos = sorted(askedBase.map((h) => h.ecosystem)) as Ecosystem[];
  const unread = ecos.filter((e) => ECOS.includes(e) && !(fullRead(reads.base, e) && fullRead(reads.head, e)));

  // Asked packages as the change's lockfile names them, to compare with what is installed.
  const askedPk = headRead.packages.filter((p) => askedGone.some((h) => h.ecosystem === p.ecosystem && h.name === p.name && h.file === p.file));
  const differs = a.install.needed && a.install.ok && a.install.fresh ? installedDiffers(a.repoDir, askedPk.length ? askedPk : headRead.packages.filter((p) => askedPkgs.has(`${p.ecosystem}|${p.name}`))) : [];
  const unasked = sorted(headRead.packages.filter((p) => !sendable(p, priv)).map((p) => `${p.ecosystem}|${p.name}`));

  const onlyDeps = manifestOnlyDeps(baseFiles, headFiles, a.changed), block0 = block(a, { why: "", lowers: "none" });
  const reasons: string[] = []; let lowers: HoleProofBlock["lowers"] = "none";
  const up = (kind: "NOT_PROVEN" | "FAILED", why: string): void => { reasons.push(why); if (kind === "FAILED" || lowers === "none") lowers = kind; };
  if (fixRun) {
    if (askedStill.length > 0) up("FAILED", `the fix did not work: ${sorted(askedStill.map((h) => h.group)).join(", ")} still listed`);
    if (hiddenOut.length > 0) up("FAILED", `a finding was hidden: ${hiddenOut.join("; ")}`);
    if (unplanned.length > 0) up("NOT_PROVEN", `${unplanned.length} hole(s) came that the plan did not name: ${sorted(unplanned.map((h) => `${h.group} in ${h.name}`)).slice(0, 5).join(", ")}`);
    if (notListed.length > 0) up("NOT_PROVEN", `${notListed.join(", ")} was not listed before, so its absence shows nothing`);
    if (unread.length > 0) up("NOT_PROVEN", `a dependency file of ${unread.join(", ")} was not read in full, so "gone" is not shown`);
    if (a.install.needed && (!a.install.fresh || !a.install.ok)) up("NOT_PROVEN", `the install after the edit ${!a.install.fresh ? "did not run" : "failed"}, so the checks ran on other packages`);
    else if (differs.length > 0) up("NOT_PROVEN", `the installed packages differ from the lockfile: ${differs.slice(0, 3).join("; ")}`);
    if (moved.length > 0) up("NOT_PROVEN", `a direct package moved: ${moved.slice(0, 3).join("; ")}`);
    if (down.length > 0) up("NOT_PROVEN", `a package went down or is gone: ${down.slice(0, 3).join("; ")}, this waits for a person`);
    if (a.checks?.green !== true) up("NOT_PROVEN", "the hole is gone, but nothing shows the app still works (no check of the repository ran green)");
  } else if (floor !== null) {
    const over = unplanned.filter((h) => RANK[h.severity] >= RANK[floor]);
    if (over.length > 0) up("NOT_PROVEN", `${over.length} new hole(s) at or above ${floor}: ${sorted(over.map((h) => `${h.group} in ${h.name}`)).slice(0, 5).join(", ")}`);
  }
  const stands = fixRun && reasons.length === 0;
  const why = stands ? `${askedGone.length} asked hole(s) are in the base files and in no file of the change; nothing came that the plan did not name` : reasons.join("; ") || (fixRun ? "" : "this run was not asked to fix a hole; what came is recorded");
  return block(a, {
    scanner: ans.scanner, scanner_version: ans.scanner_version, source_at: ans.source_at, answer_sha256: ans.sha256, reads,
    asked: sorted(asked.map((q) => q.id)), gone: sorted(left.map(holeAt)), stays: sorted(stayed.map(holeAt)), came: sorted(came.map(holeAt)), accepted: sorted(accepted.map(holeAt)),
    not_listed_before: notListed, unasked, moved_breaking: sorted(moved), version_down: sorted(down), hidden: hiddenOut, how,
    install: { ...a.install, differs }, stands: stands && onlyDeps, lowers: stands && !onlyDeps ? "NOT_PROVEN" : lowers, why: stands && !onlyDeps ? "a package.json changed beyond its dependency sections" : why,
    only_dependency_files: block0.only_dependency_files && onlyDeps,
  });
}

/** One check per asked hole, only when the proof stands and every changed file is a dependency file. Reading "scan", written by no session of the run. */
export function holeCandidates(b: HoleProofBlock): unknown[] {
  if (!b.stands || !b.only_dependency_files) return [];
  return b.asked.map((id) => ({
    id: `scan:${id}`, reading: "scan", author: "separate", before: "assertion", standin: "not needed", after: "pass",
    statement: { text: `${id} is listed in the dependency files of the base commit and in none of the change`, line: 0 }, rests_on: null, kept_lines_ran: null,
  }));
}
