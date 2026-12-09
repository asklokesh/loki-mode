// P12-44: checks declared by a repo skill run as a quality gate. Owner of skill-manifest loading, the check env and the runner
// (no existing module reads .claude/skills frontmatter). Declared in .claude/skills/<skill>/SKILL.md frontmatter:
//   checks:
//     - bash scripts/check.sh            (shorthand: the command)
//     - name: lint                       (or name + run)
//       run: bun run lint
// Fail closed: a check that exits non-zero, times out, cannot spawn, or a checks block that cannot be parsed, fails the gate.
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { inScope, loadStandardsPacks, readPackSnapshot, safeRelative, standardsConfigured, STANDARDS_REPORTED_ONLY, stdText, STD_LIMITS, type PackLoad } from "./knowledge.ts";
import { standardsEventError } from "../engine10/events.ts";
import { safeGit } from "./safe_git.ts";
import { discoverCommands, rmNewUntracked, untracked } from "../runner/repo_profile.ts";
import { hardenCredentialEnv } from "./credential_env.ts";
import { readStreamCapped } from "./shell.ts";
import { killGroup } from "../runner/worker_proc.ts";

export interface SkillCheck { skill: string; name: string; run: string }
export interface SkillCheckLoad { checks: SkillCheck[]; errors: string[] }
export interface SkillCheckResult { passed: boolean; detail: string }

/** The ONLY parent vars a skill check sees. Everything else (tokens, API keys, cloud creds) is dropped, never filtered by name. */
export const SKILL_CHECK_ENV_ALLOW = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "TZ", "CI"] as const;
const DEFAULT_TIMEOUT_MS = 120_000;

/** Allowlist env for a skill check, then the shared credential hardening (GH sentinel, empty gh config dir, git helper reset). */
export function skillCheckEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: NodeJS.ProcessEnv = {};
  for (const k of SKILL_CHECK_ENV_ALLOW) if (typeof base[k] === "string") out[k] = base[k];
  out["FORCE_COLOR"] = "0"; out["NO_COLOR"] = "1";
  hardenCredentialEnv(out);
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(out)) if (typeof v === "string") clean[k] = v;
  return clean;
}

const unquote = (s: string): string => { const t = s.trim(); return t.length >= 2 && /^(["']).*\1$/s.test(t) ? t.slice(1, -1) : t; };

/** Parse the `checks:` list of one SKILL.md. null = no checks key; throws on a checks block that yields nothing usable. */
export function parseSkillChecks(text: string, skill: string): SkillCheck[] | null {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const lines = m[1]!.split(/\r?\n/);
  const start = lines.findIndex((l) => /^["']?checks["']?\s*:/.test(l));
  if (start < 0) return null;
  // Only a bare `checks:` (optionally with a trailing comment) opens a block; any inline value is unsupported and must not pass silently.
  if (!/^["']?checks["']?\s*:\s*(#.*)?$/.test(lines[start]!)) throw new Error(`skill ${skill}: inline checks value is unsupported, use a block list: ${lines[start]!.trim().slice(0, 80)}`);
  const out: SkillCheck[] = [];
  let cur: { name?: string; run?: string } | null = null;
  const flush = (): void => {
    if (!cur) return;
    if (!cur.run) throw new Error(`skill ${skill}: check entry without a run command`);
    out.push({ skill, name: cur.name ?? cur.run, run: cur.run });
    cur = null;
  };
  for (const l of lines.slice(start + 1)) {
    if (l.trim() === "" || l.trim().startsWith("#")) continue;
    if (/^\S/.test(l) && !/^-\s/.test(l)) break; // next top-level key (a column-0 "- " item still belongs to the list)
    const item = l.match(/^\s*-\s+(.*)$/);
    const body = item ? item[1]! : l.trim();
    const kv = body.match(/^(name|run)\s*:\s*(.+)$/);
    if (item) { flush(); cur = {}; }
    if (kv) {
      if (!cur) throw new Error(`skill ${skill}: key outside a list item: ${l.trim()}`);
      cur[kv[1] as "name" | "run"] = unquote(kv[2]!);
    } else if (item && cur) cur.run = unquote(body);
    else throw new Error(`skill ${skill}: unparseable checks line: ${l.trim()}`);
  }
  flush();
  if (out.length === 0) throw new Error(`skill ${skill}: checks declared but none parsed (expected "- cmd" list items under the key)`);
  return out;
}

/** Load every check declared by <cwd>/.claude/skills/<skill>/SKILL.md. Parse problems land in errors (the gate fails on any). */
export function loadSkillChecks(cwd: string): SkillCheckLoad {
  const root = join(cwd, ".claude", "skills");
  const res: SkillCheckLoad = { checks: [], errors: [] };
  let names: string[];
  try { names = readdirSync(root).sort(); } catch { return res; }
  for (const n of names) {
    const file = join(root, n, "SKILL.md");
    try {
      let isLink: boolean;
      try { isLink = lstatSync(file).isSymbolicLink(); } catch { continue; }
      if (isLink) { res.errors.push(`skill ${n}: SKILL.md is a symlink (refused)`); continue; }
      const parsed = parseSkillChecks(readFileSync(file, "utf8"), n);
      if (parsed) res.checks.push(...parsed);
    } catch (e) { res.errors.push((e as Error).message); }
  }
  return res;
}

async function runOne(c: SkillCheck, cwd: string, timeoutMs: number): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // detached = own process group, so the timeout can kill backgrounded grandchildren too.
    const proc = Bun.spawn({ cmd: ["sh", "-c", c.run], cwd, env: skillCheckEnv(), stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: true });
    const pid = proc.pid;
    const expired = new Promise<"timeout">((res) => { timer = setTimeout(() => { killGroup(pid, "SIGKILL"); try { proc.kill("SIGKILL"); } catch { /* exited */ } res("timeout"); }, timeoutMs); });
    const done = Promise.all([readStreamCapped(proc.stdout as ReadableStream<Uint8Array>, 65536), readStreamCapped(proc.stderr as ReadableStream<Uint8Array>, 65536), proc.exited]);
    const r = await Promise.race([done, expired]);
    if (r === "timeout") { done.catch(() => {}); return `timed out after ${timeoutMs}ms`; }
    const [out, err, code] = r;
    killGroup(pid, "SIGKILL"); // reap any background child left after a normal exit
    if (code !== 0) return `exit ${code}: ${(err || out).trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`;
    return null;
  } catch (e) { return `spawn error: ${(e as Error).message}`; }
  finally { if (timer) clearTimeout(timer); }
}

/** Run every declared check; fails closed. No skills or no checks declared = pass. */
export async function runSkillChecks(cwd: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<SkillCheckResult> {
  const { checks, errors } = loadSkillChecks(cwd);
  const failures = [...errors];
  for (const c of checks) {
    const why = await runOne(c, cwd, timeoutMs);
    if (why) failures.push(`${c.skill}/${c.name}: ${why}`);
  }
  if (failures.length > 0) return { passed: false, detail: `skill_checks: ${failures.length} failed -- ${failures.join("; ")}` };
  return { passed: true, detail: `skill_checks: ${checks.length} check(s) passed` };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// STANDARDS PACK CHECKS (enterprise D1): the declarative checks of the packs knowledge.ts loads, evaluated on the change after the build. REPORTED
// ONLY: the result is returned and recorded as events; nothing here reads or writes a stage output, the verdict, the label or the not-proven list.
// Each check answers pass, fail or could_not_run with evidence (file:line, never the matched text). Bounds: at most STD_EVAL.files changed files,
// each a regular file inside the repository (no symlink, realpath checked) of at most STD_EVAL.fileBytes, STD_EVAL.totalBytes read in all; a
// pattern is literal text matched with indexOf; a command check runs the repository's own discovered command of the named kind (never pack text)
// with this file's allowlisted environment, in its own process group, under the time the caller grants, and any file it leaves is put back.
export type StdResult = "pass" | "fail" | "could_not_run";
export interface StdCheckOutcome { pack: string; version: string; check: string; kind: string; rule?: string; result: StdResult; evidence: string }
export const STD_EVAL = { files: 500, fileBytes: 1_048_576, totalBytes: 33_554_432, commandS: 120, commands: 3, evidenceHits: 5 } as const;
export interface StdEvalOpts { changed: string[]; budgetS: number; runCommands: boolean; whyNoCommands?: string; commandFor?: (kind: string) => string | null; runCommand?: (cmd: string, timeoutMs: number) => Promise<string | null> }

/** Inside the repository after resolving symlinks, not itself a symlink, a regular file: the absolute path, or why not. */
function repoFile(repoDir: string, rel: string): { abs: string; size: number } | { why: string } {
  if (!safeRelative(rel)) return { why: "not a relative path inside the repository" };
  try {
    const abs = join(repoDir, rel), st = lstatSync(abs);
    if (st.isSymbolicLink()) return { why: "is a symlink (not read)" };
    if (!st.isFile()) return { why: "is not a regular file" };
    const base = realpathSync(repoDir), real = realpathSync(abs);
    if (!real.startsWith(base + sep)) return { why: "resolves outside the repository (not read)" };
    return { abs, size: st.size };
  } catch { return { why: "does not exist" }; }
}
/** Present on disk without following a symlink at the last step, under a parent directory that stays inside the repository. */
function entryExists(repoDir: string, rel: string): boolean | null {
  try {
    const base = realpathSync(repoDir), parent = realpathSync(dirname(join(repoDir, rel)));
    if (parent !== base && !parent.startsWith(base + sep)) return null;
  } catch { return false; }
  try { lstatSync(join(repoDir, rel)); return true; } catch { return false; }
}
const lineOf = (text: string, at: number): number => { let n = 1; for (let i = text.indexOf("\n"); i !== -1 && i < at; i = text.indexOf("\n", i + 1)) n++; return n; };

export async function evaluateStandards(repoDir: string, load: PackLoad, o: StdEvalOpts): Promise<StdCheckOutcome[]> {
  const out: StdCheckOutcome[] = [], budget = { steps: 0 }, t0 = Date.now(), changed = [...new Set(o.changed)].filter((f) => safeRelative(f));
  const cache = new Map<string, { text: string } | { why: string }>(); let bytes = 0, commandsRun = 0;
  const read = (rel: string): { text: string } | { why: string } => {
    const hit = cache.get(rel); if (hit) return hit;
    const f = repoFile(repoDir, rel); let r: { text: string } | { why: string };
    if ("why" in f) r = f; else if (f.size > STD_EVAL.fileBytes) r = { why: `is ${f.size} bytes (over ${STD_EVAL.fileBytes}, not read)` }; else if (bytes + f.size > STD_EVAL.totalBytes) r = { why: `the ${STD_EVAL.totalBytes}-byte read budget is spent` };
    else { try { r = { text: readFileSync(f.abs, "utf8") }; bytes += f.size; } catch { r = { why: "cannot be read" }; } }
    cache.set(rel, r); return r;
  };
  const commandFor = o.commandFor ?? ((kind: string): string | null => discoverCommands(repoDir).find((c) => c.kind === kind)?.cmd ?? null);
  const runCommand = o.runCommand ?? (async (cmd: string, timeoutMs: number) => runOne({ skill: "standards", name: "command", run: cmd }, repoDir, timeoutMs));
  for (const pack of load.packs) for (const c of pack.checks) {
    const res = (result: StdResult, evidence: string): void => { out.push({ pack: pack.name, version: pack.version, check: c.id, kind: c.kind, ...(c.rule ? { rule: c.rule } : {}), result, evidence: stdText(evidence, 400) }); };
    try {
      if (c.kind === "file_exists" || c.kind === "file_absent") {
        const there = entryExists(repoDir, c.path!);
        if (there === null) res("could_not_run", `${c.path} resolves outside the repository (not checked)`);
        else if (c.kind === "file_exists") res(there ? "pass" : "fail", there ? `${c.path} exists` : `${c.path} does not exist`);
        else res(there ? "fail" : "pass", there ? `${c.path} exists` : `${c.path} is absent`);
      } else if (c.kind === "pattern_present" || c.kind === "pattern_absent") {
        const scope = changed.filter((f) => inScope(f, c, budget));
        if (budget.steps > STD_LIMITS.matchSteps) { res("could_not_run", "the path matching budget was spent before this check"); continue; }
        if (scope.length === 0) { res("pass", "no changed file is in scope; nothing to check"); continue; }
        const look = scope.slice(0, STD_EVAL.files), needle = c.ignore_case ? c.pattern!.toLowerCase() : c.pattern!, hits: string[] = [], missing: string[] = [], unread: string[] = [];
        for (const f of look) {
          const r = read(f);
          if ("why" in r) { if (r.why !== "does not exist") unread.push(`${f} ${r.why}`); continue; } // a file the change deleted is not in scope
          const hay = c.ignore_case ? r.text.toLowerCase() : r.text, at = hay.indexOf(needle);
          if (at >= 0) hits.push(`${f}:${lineOf(hay, at)}`); else missing.push(f);
        }
        const more = scope.length > look.length ? `; ${scope.length - look.length} more changed files in scope were not read (cap ${STD_EVAL.files})` : "", ur = unread.length ? `; not read: ${unread.slice(0, 3).join(", ")}` : "";
        if (c.kind === "pattern_absent") {
          if (hits.length) res("fail", `found in ${hits.length} file${hits.length === 1 ? "" : "s"}: ${hits.slice(0, STD_EVAL.evidenceHits).join(", ")}${more}`);
          else if (unread.length || more) res("could_not_run", `not found in the ${look.length - unread.length} file(s) read${more}${ur}`);
          else res("pass", `not found in ${look.length} changed file${look.length === 1 ? "" : "s"} in scope`);
        } else if (missing.length) res("fail", `missing from ${missing.length} changed file${missing.length === 1 ? "" : "s"} in scope: ${missing.slice(0, STD_EVAL.evidenceHits).join(", ")}${more}`);
        else if (unread.length || more) res("could_not_run", `present in the ${hits.length} file(s) read${more}${ur}`);
        else res("pass", `present in ${hits.length} changed file${hits.length === 1 ? "" : "s"} in scope: ${hits.slice(0, STD_EVAL.evidenceHits).join(", ")}`);
      } else {
        const cmd = commandFor(c.command!), left = o.budgetS - (Date.now() - t0) / 1000;
        if (!o.runCommands) res("could_not_run", o.whyNoCommands ?? "commands are not run here");
        else if (!cmd) res("could_not_run", `the repository has no discovered ${c.command} command`);
        else if (commandsRun >= STD_EVAL.commands) res("could_not_run", `at most ${STD_EVAL.commands} command checks run per evaluation`);
        else if (left < Math.min(10, stdCommandS())) res("could_not_run", `not enough run time left (${Math.max(0, Math.floor(left))}s)`);
        else {
          commandsRun++;
          const before = new Set(untracked(repoDir)), dirty = new Set(trackedChanges(repoDir)), limitMs = Math.floor(Math.min(stdCommandS(), left) * 1000);
          const why = await runCommand(cmd, limitMs);
          const put = restoreAfterCommand(repoDir, before, dirty);
          res(why === null ? "pass" : /^timed out/.test(why) || /^spawn error/.test(why) ? "could_not_run" : "fail", `${cmd}: ${why === null ? "exit 0" : why}${put ? `; ${put}` : ""}`);
        }
      }
    } catch (e) { res("could_not_run", `internal error: ${(e as Error).message}`); }
  }
  return out;
}
const trackedChanges = (repoDir: string): string[] => { try { return safeGit(repoDir, ["-c", "core.quotePath=false", "diff", "--name-only", "-z", "HEAD"]).split("\0").filter(Boolean); } catch { return []; } };
/** A command check must leave the tree as it found it: new untracked files are removed and tracked files it changed are checked out again. */
function restoreAfterCommand(repoDir: string, before: Set<string>, dirty: Set<string>): string {
  const notes: string[] = [];
  try { const added = untracked(repoDir).filter((f) => !before.has(f)); if (added.length) { rmNewUntracked(repoDir, before); notes.push(`removed ${added.length} new untracked file(s) it wrote`); } } catch { /* best effort */ }
  try { const touched = trackedChanges(repoDir).filter((f) => !dirty.has(f)); if (touched.length) { safeGit(repoDir, ["checkout", "--", ...touched]); notes.push(`restored ${touched.length} tracked file(s) it changed`); } } catch { /* best effort */ }
  return notes.join("; ");
}

/** The events of one evaluation: one standards.check per check, then one standards.checked summary. Each is validated with the event log's own
 *  rule first (engine10/events.ts standardsEventError) and dropped with a stderr line if it does not pass, so a bad record never stops the run. */
export function standardsEvents(load: PackLoad, results: StdCheckOutcome[]): { type: "standards.check" | "standards.checked"; data: Record<string, unknown> }[] {
  const n = (r: StdResult): number => results.filter((x) => x.result === r).length;
  return [
    ...results.map((r) => ({ type: "standards.check" as const, data: { ...r } as Record<string, unknown> })),
    { type: "standards.checked" as const, data: { packs: load.packs.map((p) => `${p.name}@${p.version}`), pass: n("pass"), fail: n("fail"), could_not_run: n("could_not_run"), rejected: load.rejected, note: STANDARDS_REPORTED_ONLY } },
  ];
}

/** The after-build observer (hooks.standards, called by engine10/machine.ts right before seal). Reads the packs as the implement stage read them
 *  (the run-directory snapshot) or, with none, as configured now; evaluates them on the change (base..working tree); emits the events. Never throws
 *  and never touches a stage output: a failure prints one stderr line and the run seals exactly as it would have. */
export function standardsHook(p: Parameters<typeof observeStandards>[0], env: NodeJS.ProcessEnv = process.env): Promise<void> | null { try { return standardsConfigured(p.repoDir, env) ? observeStandards(p, env) : null; } catch { return null; } }
/** LOKI_STANDARDS_COMMAND_S: a shorter per-command limit than the default 120 s (1 to 120); a longer value is ignored. */
export const stdCommandS = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number((env["LOKI_STANDARDS_COMMAND_S"] ?? "").trim()); return Number.isFinite(n) && n >= 1 && n < STD_EVAL.commandS ? n : STD_EVAL.commandS; };
export async function observeStandards(p: { repoDir: string; runDir: string; baseSha: string; budgetS: number; runCommands: boolean; whyNoCommands?: string; changed: () => string[]; emit: (type: string, data: Record<string, unknown>) => void }, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    if (!standardsConfigured(p.repoDir, env)) return;
    const load = readPackSnapshot(p.runDir) ?? loadStandardsPacks(p.repoDir, env);
    if (load.packs.length === 0 && load.rejected.length === 0) return;
    const results = await evaluateStandards(p.repoDir, load, { changed: p.changed(), budgetS: p.budgetS, runCommands: p.runCommands, ...(p.whyNoCommands ? { whyNoCommands: p.whyNoCommands } : {}) });
    for (const e of standardsEvents(load, results)) { const bad = standardsEventError(e.type, e.data); if (bad) process.stderr.write(`loki: standards event dropped: ${bad}\n`); else p.emit(e.type, e.data); }
  } catch (e) { process.stderr.write(`loki: standards checks skipped: ${stdText((e as Error).message, 200)}\n`); }
}
