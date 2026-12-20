// v11.7.0 GROUP: the default GroupRunner for route.ts (D61 slices 10-13 glued together). Order: freeze per-unit acceptance
// (contract.ts), write the DAG, run units through autonomy/lib/backlog.py under the provider slot cap, merge passing unit
// branches and run the suite once (engine10/integrate.ts), then write group/manifest.json and seal one signed group receipt
// (seal_group.ts composeGroupReceipt) and re-verify it. Moat: exit 0 only when the group receipt verifies VERIFIED, every unit
// receipt is VERIFIED and the suite exited 0; otherwise NOT_PROVEN (4) or 1 on a failed unit. A launcher failure, an orphan
// criterion or an unreadable result is never VERIFIED. Resume: the same spec (spec_sha256 in dag.json) reuses its group id, DAG,
// base and contract, and skips units whose harvested receipt still verifies at the unit branch tip.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { hostname } from "node:os";
import type { Dag, Milestone, Unit } from "../decompose.ts";
import { assignCriteria, freezeGroupContract, groupContractPath, parseContract } from "../contract.ts";
import { integrate } from "../../engine10/integrate.ts";
import { unitWalls } from "../../util/check_result.ts";
import { unitSpecSha256 } from "./unit_mode.ts";
import { readSliceJournal, repoCacheDir, repoKey, sliceKey, writeSliceJournal } from "../../engine10/cache.ts";
import { integrateWithFixes, type FixUnit } from "./fix_units.ts";
import type { receiptSha256 as ReceiptSha256Fn } from "../../engine10/stages/seal.ts";
import type { verifyReceipt as VerifyReceiptFn } from "../../engine10/verify_cmd.ts";
import type { sealRefusal as SealRefusalFn } from "../../util/run_outputs.ts";
import { composeGroupReceipt } from "./seal_group.ts";
import { safeGitSpawn } from "../../util/safe_git.ts";
import { atomicWriteJson } from "../../util/atomic.ts";
import { processStartTime } from "../../util/run_pid.ts";
import { consumeSteer, type IntentRevision } from "../../util/steer.ts";
import { REPO_ROOT } from "../../util/paths.ts";
import { discoverCommands } from "../../runner/repo_profile.ts";
import { checkDecomposable } from "./decompose_check.ts";
import { buildRepoMap } from "../../engine10/repomap.ts";
import { createGroupFeed, createGroupRenderer } from "./group_output.ts";
import { MILESTONE_ENV, providerSlots, type GroupCtx } from "./route.ts";

/** Seal and verify functions, injected by the caller outside features/ (D66 fence: features/ never value-imports seal or verify_cmd). */
export interface SealDeps { receiptSha256: typeof ReceiptSha256Fn; verifyReceipt: typeof VerifyReceiptFn; refuse?: typeof SealRefusalFn }

/** Group integrated but not sealed: distinct non-zero so no caller reads it as VERIFIED. */
export const NOT_PROVEN = 4;

export interface BacklogRun { code: number; stdout: string }
/** argv is the full python3 argument list after the interpreter; env is already scoped. */
export type BacklogLauncher = (argv: string[], env: NodeJS.ProcessEnv, cwd: string, onOut?: (chunk: string) => void) => Promise<BacklogRun>;

const ENV_KEEP = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_ALL|CI|SSH_AUTH_SOCK|GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|LOKI_[A-Z0-9_]+|CLAUDE_[A-Z0-9_]+)$/;
export function scopedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && ENV_KEEP.test(k)) out[k] = v;
  out["LOKI_NO_BROWSER"] = "1";
  return out;
}
/** Cost of one backlog.py launch, summed from its per-unit summary rows (`<label> $0.17 <status>`). usd is null when no unit reported a dollar figure: unknown is never $0. */
export interface GroupCost { usd: number | null; measured: number; unmeasured: number }
export function parseGroupCost(stdout: string): GroupCost {
  const at = stdout.lastIndexOf("\nSummary:");
  if (at < 0) return { usd: null, measured: 0, unmeasured: 0 }; // launcher died before its table: streamed lines are not unit rows
  const tail = stdout.slice(at + 1);
  let usd = 0, measured = 0, unmeasured = 0;
  for (const m of tail.matchAll(/^(?!ITEM\b)\S+[ \t]+(\$[0-9]+(?:\.[0-9]+)?|unmeasured)[ \t]+\S/gm)) {
    if (m[1] === "unmeasured") unmeasured++; else { usd += Number(m[1]!.slice(1)); measured++; }
  }
  return { usd: measured > 0 ? usd : null, measured, unmeasured };
}
/** One cost line for the group run, in the run-summary wording (`Cost:     $0.11` / `not measured`); partial when some units reported no figure, never $0.00 for an unknown. */
export function groupCostLine(costs: GroupCost[], provider = "claude"): string {
  const measured = costs.reduce((a, c) => a + c.measured, 0), unmeasured = costs.reduce((a, c) => a + c.unmeasured, 0);
  if (measured === 0) return "Cost:     not measured\n";
  const usd = costs.reduce((a, c) => a + (c.usd ?? 0), 0);
  return unmeasured > 0 ? `Cost:     $${usd.toFixed(2)} partial (${provider}, ${measured} of ${measured + unmeasured} unit sessions measured)\n` : `Cost:     $${usd.toFixed(2)} (${provider}, ${measured} unit session${measured === 1 ? "" : "s"})\n`;
}
/** Roll group unit cost into the parent run's efficiency records (.loki/metrics/efficiency/iteration-*.json) so collect_efficiency, the receipt and the bench read it. One record per priced launch (cost_usd = its summed unit figures) and one per unmeasured unit (no cost_usd key), because collect_efficiency derives cost_partial from records lacking cost_usd and ignores a record's own cost_partial flag. Phase is "implement": the group units do implementation work and collect_efficiency has no group phase. */
export function writeGroupCostRecord(repoDir: string, name: string, costs: GroupCost[], provider: string): void {
  const dir = join(repoDir, ".loki", "metrics", "efficiency");
  const timestamp = new Date().toISOString();
  try {
    const base = { phase: "implement", provider, status: "group", kind: "group_cost", timestamp }; // kind: the kpis reader excludes these from iteration_count
    const recs: Record<string, unknown>[] = [];
    for (const c of costs) {
      if (c.measured > 0 && c.usd !== null) recs.push({ ...base, cost_usd: Number(c.usd.toFixed(6)), units_measured: c.measured });
      for (let j = 0; j < c.unmeasured; j++) recs.push({ ...base, cost_unmeasured_reason: "unit reported no dollar figure" });
    }
    if (recs.length === 0) return;
    mkdirSync(dir, { recursive: true });
    recs.forEach((r, k) => atomicWriteJson(join(dir, `iteration-group-${name}-${String(k).padStart(3, "0")}.json`), r));
  } catch { /* cost reporting never fails the run */ }
}
const defaultLauncher: BacklogLauncher = (argv, env, cwd, onOut) => new Promise((resolve) => {
  const child = spawn("python3", argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (b: Buffer) => { out += b.toString(); onOut?.(b.toString()); process.stderr.write(b); });
  child.stderr.on("data", (b: Buffer) => { process.stderr.write(b); });
  child.on("error", (e) => resolve({ code: 127, stdout: out + String(e) }));
  child.on("close", (c) => resolve({ code: c ?? 1, stdout: out }));
});
const git = (dir: string, args: string[]): string => {
  const r = safeGitSpawn(dir, args, { encoding: "utf8" });
  return r.status === 0 ? String(r.stdout).trim() : "";
};
// Mirrors origin_slug in autonomy/lib/backlog.py: only a github.com owner/repo origin is accepted.
const SLUG_RE = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/;
/** The owner/repo slug of a github.com origin remote, or undefined. The unit launcher (backlog.py) needs it and the route calls this same test, so a group run is never started that the launcher would refuse. */
export const originSlug = (repoDir: string): string | undefined => SLUG_RE.exec(git(repoDir, ["remote", "get-url", "origin"]))?.[1];

/** Repo test command argv: LOKI_GROUP_TEST_CMD (whitespace split) wins; else the repo profile's first test command (runner/repo_profile.ts); else empty (the suite then did not run). */
export function testCommand(repoDir: string, env: NodeJS.ProcessEnv): string[] {
  const o = (env.LOKI_GROUP_TEST_CMD ?? "").trim();
  if (o) return o.split(/\s+/);
  const found = discoverCommands(repoDir).find((c) => c.kind === "test"); // the repo profile owns manifest and runner detection
  if (found) return found.cmd.split(/\s+/);
  return [];
}
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const UNIT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const GID_RE = /^g[a-z0-9]{1,30}$/;
const readJson = (p: string): Record<string, unknown> | null => { try { const v = JSON.parse(readFileSync(p, "utf8")) as unknown; return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; } };
/** A unit as stored in dag.json: the decomposer's fields plus `spec` (abs path of its frozen unit spec) and `done` (backlog.py skips it). */
type StoredUnit = Unit & { spec?: string; done?: boolean; base?: string };

/** Hash of one unit's contract slice (criterion texts only: ids shift when criteria are inserted). */
const sliceSha = (criteria: { text: string }[]): string => sha256(JSON.stringify(criteria.map((c) => c.text)));

/** Newest .loki/groups/<gid>/dag.json whose spec_sha256 equals specSha (or, with unitIds, whose non-fix unit ids equal unitIds: a revised spec), or null. */
function findResumable(repoDir: string, specSha: string, unitIds?: string[]): { gid: string; stored: Record<string, unknown> } | null {
  const root = join(repoDir, ".loki", "groups");
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return null; }
  let best: { gid: string; stored: Record<string, unknown>; at: number } | null = null;
  for (const gid of names) {
    if (!GID_RE.test(gid)) continue;
    const p = join(root, gid, "dag.json"), d = readJson(p);
    if (!d || (unitIds ? JSON.stringify((Array.isArray(d["units"]) ? (d["units"] as Partial<FixUnit>[]) : []).filter((u) => !u.fixKind).map((u) => u.id)) !== JSON.stringify(unitIds) : d["spec_sha256"] !== specSha) || typeof d["base_ref"] !== "string" || !Array.isArray(d["units"])) continue;
    let at = 0; try { at = statSync(p).mtimeMs; } catch { continue; }
    if (!best || at > best.at || (at === best.at && gid > best.gid)) best = { gid, stored: d, at };
  }
  return best ? { gid: best.gid, stored: best.stored } : null;
}
/** A harvested unit counts as done only if its receipt verifies (signed), reads VERIFIED, and its head is the unit branch tip. */
async function unitDone(verifyReceipt: SealDeps["verifyReceipt"], repoDir: string, gid: string, n: number, id: string): Promise<boolean> {
  if (!UNIT_ID_RE.test(id)) return false;
  const rp = join(repoDir, ".loki", "groups", gid, "group", "units", id, "receipt.json");
  const rec = readJson(rp);
  if (!rec || rec["verdict"] !== "VERIFIED") return false;
  if ((await verifyReceipt(rp)).verdict !== "VERIFIED") return false;
  const tip = git(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/loki/unit-${gid}-${n}`]);
  return tip !== "" && rec["head_sha"] === tip;
}
/** #283: a unit of an earlier group with the same card and base sha, whose receipt still verifies at its branch tip, is adopted into this group (receipt copied, branch ref pointed at the same tip) instead of dispatched. */
async function adoptJournaled(verifyReceipt: SealDeps["verifyReceipt"], repoDir: string, dir: string, key: string, gid: string, n: number, id: string, task: string, specSha: string, say: (s: string) => void): Promise<boolean> {
  const e = readSliceJournal(dir, key);
  if (!e || e.id !== id || !GID_RE.test(e.gid) || e.gid === gid || !UNIT_ID_RE.test(id)) return false;
  if (!(await unitDone(verifyReceipt, repoDir, e.gid, e.n, id))) return false;
  const signed = readJson(join(repoDir, ".loki", "groups", e.gid, "group", "units", id, "receipt.json"));
  const signedTask = ((signed?.["task"] as { sha256?: unknown } | undefined) ?? {}).sha256;
  const signedSpec = ((signed?.["unit_spec"] as { sha256?: unknown } | undefined) ?? {}).sha256;
  if (typeof signedSpec !== "string" || signedSpec === "" || signedSpec !== specSha) return false; // #317b: task.sha256 covers items only; the signed unit spec hash also binds acceptance, writeSet and base
  if (typeof signedTask !== "string" || signedTask === "" || signedTask !== sha256(task)) return false; // the journal is unsigned: the signed receipt must name this unit's task text (intake always records it, so absent is foreign or forged)
  const tip = git(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/loki/unit-${e.gid}-${e.n}`]);
  if (tip === "" || tip !== e.head) return false;
  const dst = join(repoDir, ".loki", "groups", gid, "group", "units", id);
  rmSync(dst, { recursive: true, force: true });
  cpSync(join(repoDir, ".loki", "groups", e.gid, "group", "units", id), dst, { recursive: true });
  if (safeGitSpawn(repoDir, ["update-ref", `refs/heads/loki/unit-${gid}-${n}`, tip], { encoding: "utf8" }).status !== 0) return false;
  if (!(await unitDone(verifyReceipt, repoDir, gid, n, id))) return false;
  say(`loki: unit ${id} reused from the slice journal (group ${e.gid}, same card and base)\n`);
  return true;
}
/** The card's exit-0 rule for unit receipts: every unit VERIFIED (ALREADY_SATISFIED does not pass). Shared by the fresh path and the resume short-circuit. */
function allUnitsVerified(unitVerdicts: string[]): boolean {
  return unitVerdicts.every((x) => x === "VERIFIED");
}
function unitVerdictsOf(rec: Record<string, unknown>): string[] {
  const us = (rec["group"] as { units?: { verdict?: unknown }[] } | undefined)?.units;
  return Array.isArray(us) && us.length > 0 ? us.map((u) => String(u.verdict)) : ["MISSING"];
}
/** A group that ends FAILED (exit 1) seals a minimal receipt through the supplied refusal sealer, so the run is offline-verifiable and `loki verify <id>` names the reason. NOT_PROVEN already has a group receipt (or no seal at all) and is left alone. */
export async function runGroup(launcher: BacklogLauncher | undefined, dag: Dag, ctx: GroupCtx): Promise<number> {
  const out = ctx.say ?? ((s: string): void => { process.stderr.write(s); });
  const lines: string[] = [];
  const code = await runGroupCore(launcher, dag, { ...ctx, say: (s) => { for (const l of s.split("\n")) if (l.trim()) lines.push(l.trim()); out(s); } });
  if (code === 0 || code === NOT_PROVEN || !ctx.seal?.refuse) return code;
  const reason = lines.findLast((l) => /^loki: (FAILED|NOT PROVEN)\b/.test(l)) ?? `loki: group ended with exit ${code}`;
  const sealed = await ctx.seal.refuse({ repoDir: ctx.repoDir, task: ctx.task, reason, detail: lines.filter((l) => l !== reason).slice(-3), provider: ctx.provider });
  if (sealed) out(`loki: refusal receipt ${sealed.receiptPath}; run: loki verify ${sealed.runId}\n`);
  return code;
}
async function runGroupCore(launcher: BacklogLauncher | undefined, dag: Dag, ctx: GroupCtx): Promise<number> {
  const say = ctx.say ?? ((s: string): void => { process.stderr.write(s); });
  const { repoDir, env } = ctx;
  if (!ctx.seal) { say("loki: NOT PROVEN: no seal or verify implementation was supplied; no unit was started\n"); return NOT_PROVEN; }
  const { receiptSha256, verifyReceipt } = ctx.seal;
  const run = launcher ?? defaultLauncher;
  const specSha = sha256(ctx.spec);
  const exact = findResumable(repoDir, specSha);
  const resumable = exact ?? findResumable(repoDir, specSha, dag.units.map((u) => u.id)); // revised spec: same decomposition, different spec
  const revised = resumable !== null && exact === null;
  const changed = new Set<string>(); // revised spec: units whose contract slice hash changed (these rerun; the rest are skipped-unchanged)
  const groupId = resumable?.gid ?? `g${Date.now().toString(36)}`;
  const groupDir = join(repoDir, ".loki", "groups", groupId);
  const receiptPath = join(groupDir, "receipt.json");
  const slugOf = (): string | undefined => originSlug(repoDir);

  let baseRef: string;
  let startBranch = "";
  let units: StoredUnit[];
  let full: Dag;
  /** Leaves loki/group-<id> (when HEAD is on it) and deletes it; returns an error text, or null. */
  const dropGroupBranch = (): string | null => {
    const gb = `loki/group-${groupId}`;
    if (git(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${gb}`]) === "") return null;
    if (git(repoDir, ["symbolic-ref", "--short", "-q", "HEAD"]) === gb) {
      const co = safeGitSpawn(repoDir, startBranch ? ["checkout", "-q", startBranch] : ["checkout", "-q", "--detach", baseRef], { encoding: "utf8" });
      if (co.status !== 0) return `cannot leave ${gb}: ${String(co.stderr).trim()}`;
    }
    return safeGitSpawn(repoDir, ["branch", "-D", gb], { encoding: "utf8" }).status !== 0 ? `cannot remove stale ${gb}` : null;
  };
  if (resumable) {
    // Same spec: reuse the gid, the stored DAG, its base and the frozen contract (never refreeze, never re-decompose).
    baseRef = String(resumable.stored["base_ref"]);
    startBranch = String(resumable.stored["start_branch"] ?? "");
    full = { units: resumable.stored["units"] as Unit[], sharedFiles: (resumable.stored["sharedFiles"] as string[] | undefined) ?? [], edges: (resumable.stored["edges"] as Dag["edges"] | undefined) ?? [] };
    units = full.units as StoredUnit[];
    if (revised) {
      const next = assignCriteria(units, parseContract(ctx.spec, ctx.specPath ?? "").criteria).units;
      const oldUnits = readJson(groupContractPath(repoDir, groupId))?.["units"];
      const old = new Map<string, string>();
      for (const cu of Array.isArray(oldUnits) ? (oldUnits as { id: string; criteria: { text: string }[] }[]) : []) old.set(cu.id, sliceSha(cu.criteria));
      for (const nu of next) if (old.get(nu.id) !== sliceSha(nu.criteria)) changed.add(nu.id);
      const f = freezeGroupContract(repoDir, groupId, units, parseContract(ctx.spec, ctx.specPath ?? ""));
      if (!f.ok) { say(`loki: ${f.reason}\n`); return 1; }
      for (const u of units) if (changed.has(u.id)) { const nd = dag.units.find((x) => x.id === u.id); if (nd) { u.items = nd.items; u.writeSet = nd.writeSet; } }
    } else if (!existsSync(groupContractPath(repoDir, groupId))) {
      const f = freezeGroupContract(repoDir, groupId, units, parseContract(ctx.spec, ctx.specPath ?? ""));
      if (!f.ok) { say(`loki: ${f.reason}\n`); return 1; }
    }
    // A VERIFIED group receipt whose head is still the group branch re-verifies and finishes without launching anything.
    const rec = readJson(receiptPath);
    const tip = git(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/loki/group-${groupId}`]);
    if (changed.size === 0 && rec && rec["verdict"] === "VERIFIED" && tip !== "" && rec["head_sha"] === tip && allUnitsVerified(unitVerdictsOf(rec)) && (await verifyReceipt(receiptPath)).verdict === "VERIFIED") {
      say(`loki: resuming group ${groupId}: group receipt already VERIFIED on ${`loki/group-${groupId}`}; nothing to run\n`);
      return 0;
    }
    // integrate refuses an existing group branch; a leftover one is this group's own earlier integration, so drop it.
    const dropErr = dropGroupBranch();
    if (dropErr) { say(`loki: FAILED: ${dropErr} (resuming group ${groupId})\n`); return 1; }
  } else {
    const frozen = freezeGroupContract(repoDir, groupId, dag.units, parseContract(ctx.spec, ctx.specPath ?? ""));
    if (!frozen.ok) { say(`loki: ${frozen.reason}\n`); return 1; }
    if (!slugOf()) { say("loki: FAILED: group run needs an origin remote of the form owner/repo; no unit was started\n"); return 1; }
    baseRef = git(repoDir, ["rev-parse", "HEAD"]);
    if (!baseRef) { say("loki: FAILED: cannot resolve HEAD; no unit was started\n"); return 1; }
    startBranch = git(repoDir, ["symbolic-ref", "--short", "-q", "HEAD"]);
    full = dag;
    units = dag.units.map((u) => ({ ...u }));
  }

  // Per-unit frozen acceptance, written outside every unit worktree (unit_mode.ts contract) before backlog launches.
  const gc = readJson(groupContractPath(repoDir, groupId));
  const accOf = new Map<string, string[]>();
  for (const cu of Array.isArray(gc?.["units"]) ? (gc!["units"] as { id: string; criteria: { text: string }[] }[]) : []) accOf.set(cu.id, cu.criteria.map((c) => c.text));
  const specDir = join(groupDir, "unit_specs");
  mkdirSync(specDir, { recursive: true });
  for (const u of units) {
    const spec = join(specDir, `${u.id}.json`);
    const isFix = !!(u as Partial<FixUnit>).fixKind;
    if (!isFix) u.base = baseRef;
    atomicWriteJson(spec, { id: u.id, writeSet: u.writeSet, pack: u.writeSet, tokenBudget: 1e9, acceptance: (u as Partial<FixUnit>).acceptance ?? accOf.get(u.id) ?? [], items: u.items ?? [], base: u.base ?? "" }); // items and base are part of the signed unit_spec identity (#317b)
    u.spec = spec; // #317: the base the slice journal keys on is the base the unit starts at (backlog.py would otherwise start it at origin/HEAD)
  }
  const jdir = repoCacheDir(repoKey(git(repoDir, ["remote", "get-url", "origin"]) || null, repoDir), env.LOKI_CACHE_ROOT ? resolve(env.LOKI_CACHE_ROOT) : undefined);
  const keyOf = (u: StoredUnit): string => sliceKey(JSON.stringify({ id: u.id, items: u.items, writeSet: u.writeSet, acceptance: accOf.get(u.id) ?? [] }), baseRef);
  // Resume bookkeeping: a unit is done only on a verified, head-matching harvest; anything else drops its stale harvest and reruns.
  let doneCount = 0;
  for (const [i, u] of units.entries()) {
    u.done = resumable && !changed.has(u.id) ? await unitDone(verifyReceipt, repoDir, groupId, i + 1, u.id) : false;
    if (!u.done && !changed.has(u.id) && !(u as Partial<FixUnit>).fixKind) { try { u.done = await adoptJournaled(verifyReceipt, repoDir, jdir, keyOf(u), groupId, i + 1, u.id, (u.items ?? []).join("\n"), unitSpecSha256({ id: u.id, items: u.items, acceptance: accOf.get(u.id) ?? [], writeSet: u.writeSet, base: baseRef }), say); } catch { u.done = false; } }
    if (u.done) { doneCount++; if (revised) say(`loki: unit ${u.id} skipped-unchanged\n`); }
    else if (resumable && UNIT_ID_RE.test(u.id)) rmSync(join(groupDir, "group", "units", u.id), { recursive: true, force: true });
  }
  // An unfinished fix unit (and every later one) is dropped: its base integration no longer exists; the fix loop re-derives it.
  const cut = units.findIndex((u) => (u as Partial<FixUnit>).fixKind && !u.done);
  if (cut >= 0) for (const u of units.splice(cut)) { if (u.done) doneCount--; rmSync(join(groupDir, "group", "units", u.id), { recursive: true, force: true }); }
  if (resumable) say(`loki: resuming group ${groupId}: ${doneCount} of ${units.length} units already VERIFIED\n`);
  const dagPath = join(groupDir, "dag.json");
  atomicWriteJson(dagPath, { group: groupId, spec_sha256: specSha, base_ref: baseRef, start_branch: startBranch, ...full, units });
  // D61-09: report a heavily coupled backlog. Advisory only: it never changes the DAG, the slots or the exit code.
  try {
    const chk = await checkDecomposable(full, { map: (() => { try { return buildRepoMap(repoDir); } catch { return null; } })() });
    if (chk.mode === "sequential") say(`loki: warning: backlog is not decomposable into parallel units (${chk.reason}); units still run, but coupled work may conflict at integration\n`);
  } catch { /* advisory check failed: run unchanged */ }

  const { provider, slots } = providerSlots(env, ctx.provider);
  const pending = units.length - doneCount;
  const status = new Map<string, string>();
  const costs: GroupCost[] = [];
  let launchCode = 0;
  const costName = `${groupId}-${Date.now().toString(36)}`; // one record per invocation: a resumed group adds to earlier launches
  if (pending > 0) {
    const slug = slugOf();
    if (!slug) { say("loki: FAILED: group run needs an origin remote of the form owner/repo; no unit was started\n"); return 1; }
    const n = Math.min(slots, pending);
    say(`loki: group ${groupId}: ${units.length} units, ${n} parallel slot(s) (provider ${provider})\n`);
    const backlog = join(REPO_ROOT, "autonomy", "lib", "backlog.py");
    const feed = createGroupFeed(groupId, units, createGroupRenderer({ write: say, isTTY: false })); // plain per-unit lines; a TTY repaint needs a raw stderr writer
    const res = await run([backlog, slug, "--dag", dagPath, "--group", groupId, "--slots", String(n), "--provider", provider], scopedEnv({ ...env, LOKI_PROVIDER: provider }), repoDir, (c) => feed.feed(c));
    launchCode = res.code;
    costs.push(parseGroupCost(res.stdout));
    // backlog prints `backlog: unit-<group>-<n> <status>`; a unit passed only when its status is VERIFIED or a PR url. Anything else is a fail.
    for (const m of res.stdout.matchAll(/^backlog: (unit-\S+) (VERIFIED|PR \S+|FAILED.*|BLOCKED.*|BUDGET_STOP.*|SKIPPED.*)$/gm)) status.set(m[1]!, m[2]!);
  }
  for (const [i, u] of units.entries()) { // journal every VERIFIED, head-matching unit so a later group with the same card and base skips it
    if ((u as Partial<FixUnit>).fixKind || !(u.done || /^(VERIFIED|PR )/.test(status.get(`unit-${groupId}-${i + 1}`) ?? ""))) continue;
    try { if (await unitDone(verifyReceipt, repoDir, groupId, i + 1, u.id)) writeSliceJournal(jdir, keyOf(u), { gid: groupId, n: i + 1, id: u.id, head: git(repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/loki/unit-${groupId}-${i + 1}`]) }); } catch { /* an unwritable journal only costs a rerun */ }
  }
  const branches: Record<string, string> = {};
  const failedUnits: string[] = [];
  units.forEach((u, i) => {
    const key = `unit-${groupId}-${i + 1}`, st = status.get(key) ?? "";
    if (u.done || /^(VERIFIED|PR )/.test(st)) branches[u.id] = `loki/${key}`; else failedUnits.push(u.id);
  });
  if (launchCode !== 0) say(`loki: unit launcher exit ${launchCode}; ${failedUnits.length} unit(s) did not pass\n`);
  if (costs.length > 0) { say(groupCostLine(costs, provider)); writeGroupCostRecord(repoDir, costName, costs, provider); }
  if (Object.keys(branches).length === 0) { say("loki: FAILED: no unit passed; nothing to integrate\n"); return 1; }

  const testCmd = testCommand(repoDir, env), fixes = units.filter((u) => (u as Partial<FixUnit>).fixKind) as FixUnit[];
  const putDag = (us: StoredUnit[]): void => atomicWriteJson(dagPath, { group: groupId, spec_sha256: specSha, base_ref: baseRef, start_branch: startBranch, ...full, units: us });
  const launchFix = async (fix: FixUnit): Promise<string | null> => {
    const key = `unit-${groupId}-${units.length + 1}`, spec = join(specDir, `${fix.id}.json`), slug = slugOf();
    if (!slug) return null;
    atomicWriteJson(spec, { id: fix.id, writeSet: fix.writeSet, pack: fix.writeSet, tokenBudget: 1e9, acceptance: fix.acceptance });
    fix.spec = spec; fix.done = false; fix.base = git(repoDir, ["rev-parse", "HEAD"]); units.push(fix); // backlog.py starts the worktree at the group tip, not origin/HEAD
    putDag(units.map((u) => (u === fix ? u : { ...u, done: true })));
    const res = await run([join(REPO_ROOT, "autonomy", "lib", "backlog.py"), slug, "--dag", dagPath, "--group", groupId, "--slots", "1", "--provider", provider], scopedEnv({ ...env, LOKI_PROVIDER: provider }), repoDir);
    costs.push(parseGroupCost(res.stdout));
    if (res.code !== 0 || !new RegExp(`^backlog: ${key} (VERIFIED|PR \\S+)$`, "m").test(res.stdout)) { units.pop(); return null; }
    fix.done = true;
    return `loki/${key}`;
  };
  const r = await integrateWithFixes({ repoDir, env, dag: { ...full, units: units.filter((u) => !(u as Partial<FixUnit>).fixKind) }, fixes, branches, failed: failedUnits, testCmd,
    io: { integrate: (dag, br, failed) => integrate({ repoDir, groupId, baseRef, dag, branches: br, failedUnits: failed, testCmd, walls: unitWalls(repoDir, groupId, br) }), launch: launchFix, leave: dropGroupBranch, say } });
  if (fixes.length > 0) putDag(units);
  if (costs.length > 1) { say(groupCostLine(costs, provider)); writeGroupCostRecord(repoDir, costName, costs, provider); } // fix units ran after the first line: restate the running total
  for (const [id, o] of Object.entries(r.perUnit)) say(`loki: unit ${id} ${o}\n`);
  for (const [id, w] of Object.entries(r.wallResults ?? {})) say(`loki: unit ${id} sealed Wall on the merged tree: ${w.status}${w.reason ? ` (${w.reason})` : ""}\n`);
  if (!r.ok || launchCode !== 0) {
    say(`loki: FAILED: group not verified (${r.reason ?? "launcher reported a failed unit"})\n`);
    return 1;
  }

  // Group Seal: manifest (DAG order) -> composeGroupReceipt over the harvested unit receipts -> verifyReceipt. Exit 0 only when all three agree.
  const order = units.map((u) => ({ unit_id: u.id, goal: u.items.join("; "), files: u.writeSet }));
  atomicWriteJson(join(groupDir, "group", "manifest.json"), { group_id: groupId, units: order });
  const head = git(repoDir, ["rev-parse", "--verify", `refs/heads/${r.branch}`]);
  let verdict = "", unitVerdicts: string[] = [], why = "";
  try {
    const { receipt } = composeGroupReceipt(groupDir, receiptSha256 as never, { baseRef, head });
    verdict = String(receipt["verdict"]);
    unitVerdicts = ((receipt["group"] as { units: { verdict: string }[] }).units).map((u) => u.verdict);
    const v = await verifyReceipt(receiptPath);
    if (v.verdict !== "VERIFIED") why = `group receipt verify ${v.verdict}${v.reasons.length ? `: ${v.reasons.join("; ")}` : ""}`;
  } catch (e) { why = `group receipt not written: ${(e as Error).message}`; }
  if (!why && verdict !== "VERIFIED") why = `group verdict ${verdict}`;
  if (!why && !allUnitsVerified(unitVerdicts)) why = "a unit receipt is not VERIFIED";
  if (!why && r.suiteExit !== 0) why = `suite exit ${String(r.suiteExit)}`;
  if (why) {
    say(`loki: group ${groupId} integrated on ${r.branch}, suite exit ${String(r.suiteExit)}. NOT PROVEN: ${why}; exit ${NOT_PROVEN}\n`);
    return NOT_PROVEN;
  }
  say(`loki: group ${groupId} VERIFIED on ${r.branch}, suite exit ${r.suiteExit}; receipt ${receiptPath}\n`);
  return 0;
}

// ---- MILESTONES-LOCAL (#676, #649): a milestone PRD in a folder with no github.com origin ------------------------------------------------
// Group units need an owner/repo origin, so here each milestone is its own `loki start <milestone> --no-pr` run in this folder, in order.
// A VERIFIED milestone's run branch is fast-forwarded into the checkout, so the next milestone starts on top of it; the first milestone that
// is not VERIFIED stops the rest and nothing it made is merged (its run branch keeps it). Every milestone run seals its own receipt
// (.loki/runs/<id>/receipt.json). The record .loki/milestones/<spec sha>.json lets a rerun of the same PRD skip each milestone that is
// already VERIFIED and whose commit is still in the checkout. The run ends with one plain summary of what is done and proven.
// With ctx.program (#827) the milestones are one wave of a program record: rows are keyed by part id, a part that is not VERIFIED holds only
// the parts that depend on it and goes back to the planner, and a record write that fails throws.
export interface MilestoneRun { n: number; title: string; run_id: string | null; verdict: string | null; rc: number; head_sha: string | null; receipt: string | null }
export interface MilestoneRecord { spec_sha256: string; spec_path: string | null; milestones: MilestoneRun[] }
/** One milestone run (test seam): the default is the queue's child `loki start` launcher, streamed live and with no Loki time limit. part is the 1-based milestone the task is for. */
export type MilestoneRunner = (task: string, opts: { cwd: string; env: NodeJS.ProcessEnv; logName: string; part: number }) => Promise<{ rc: number; verdict?: string | null; runId?: string | null }>;
export interface MilestoneCtx { repoDir: string; env: NodeJS.ProcessEnv; provider: string; spec: string; specPath: string | null; say: (s: string) => void; out?: (s: string) => void; run?: MilestoneRunner; program?: { prog: Program; ids: string[] } }

const mlabel = (m: Milestone): string => m.title || `Milestone ${m.n}`;
/** The task text of milestone k (1-based): what to build now, and that the earlier milestones are already in this folder (with landed: only the ones it names). */
export function milestoneTask(all: Milestone[], k: number, specPath: string | null, landed?: ReadonlySet<number>): string {
  const m = all[k - 1]!, N = all.length, done = all.slice(0, k - 1).map((x, i) => `${i + 1}. ${mlabel(x)}`).filter((_, i) => !landed || landed.has(i + 1));
  return [
    `Milestone ${k} of ${N}${m.title ? `: ${m.title}` : ""}${specPath ? ` (from the PRD ${specPath.split("/").pop()})` : ""}.`,
    done.length ? `The earlier milestones are already built and committed in this folder; build on them and do not redo them: ${done.join("; ")}.` : "",
    `Build only this milestone:`,
    "",
    m.body,
  ].filter((l, i) => l !== "" || i === 3).join("\n");
}
export const milestoneRecordPath = (repoDir: string, spec: string): string => join(repoDir, ".loki", "milestones", `${createHash("sha256").update(spec).digest("hex").slice(0, 16)}.json`);
function readMilestoneRecord(path: string, sha: string): MilestoneRecord | null {
  try { const r = JSON.parse(readFileSync(path, "utf8")) as MilestoneRecord; return r && r.spec_sha256 === sha && Array.isArray(r.milestones) ? r : null; } catch { return null; }
}
const headSha = (repoDir: string): string | null => git(repoDir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]) || null;
const inHead = (repoDir: string, sha: string): boolean => safeGitSpawn(repoDir, ["merge-base", "--is-ancestor", sha, "HEAD"], { encoding: "utf8" }).status === 0;
/** Puts a VERIFIED milestone's work into the checkout: fast-forward to its run branch, then drop the branch (its commits are now in the checkout). */
function landMilestone(repoDir: string, runId: string | null): { ok: boolean; why?: string } {
  if (!runId || !/^e10-[A-Za-z0-9-]+$/.test(runId)) return { ok: true }; // no run branch: nothing to move
  const branch = `loki/${runId}`, tip = git(repoDir, ["rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`]);
  if (!tip) return { ok: true }; // the run changed nothing, so its branch was removed
  const cur = git(repoDir, ["symbolic-ref", "-q", "--short", "HEAD"]);
  if (cur !== branch && tip !== headSha(repoDir)) {
    const r = safeGitSpawn(repoDir, ["merge", "--ff-only", "--quiet", tip], { encoding: "utf8" });
    if (r.status !== 0) return { ok: false, why: `could not fast-forward ${cur || "the checkout"} to ${branch}: ${String(r.stderr ?? "").trim().split("\n")[0] || `git exit ${r.status}`}` };
  }
  if (cur !== branch && inHead(repoDir, tip)) git(repoDir, ["update-ref", "-d", `refs/heads/${branch}`, tip]);
  return { ok: true };
}

/** Runs the milestones one by one in ctx.repoDir. Exit 0 only when every milestone is VERIFIED; else the stopped milestone's exit code (in program mode the first held one's; NOT_PROVEN when it exited 0). */
export async function runMilestonesLocal(missions: Milestone[], ctx: MilestoneCtx): Promise<number> {
  const { repoDir, say } = ctx, out = ctx.out ?? ((s: string): void => { process.stdout.write(s); }), N = missions.length, pg = ctx.program;
  const sha = createHash("sha256").update(ctx.spec).digest("hex"), recPath = milestoneRecordPath(repoDir, ctx.spec);
  const prior = readMilestoneRecord(recPath, sha);
  const run: MilestoneRunner = ctx.run ?? (async (task, o) => (await import("../../commands/queue.ts")).makeDefaultRunner(join(o.cwd, ".loki"))(task, { pr: false, cwd: o.cwd, env: o.env, logName: o.logName, live: true }));
  const rec: MilestoneRecord = { ...(prior && isProgram(prior) ? prior : {}), spec_sha256: sha, spec_path: ctx.specPath ? relative(repoDir, ctx.specPath) : null, milestones: [] }; // a program record at the same key keeps its program fields
  const save = (): void => { try { mkdirSync(join(repoDir, ".loki", "milestones"), { recursive: true }); atomicWriteJson(recPath, rec); } catch { /* the summary still reports every milestone */ } };
  const rows: (MilestoneRun | undefined)[] = [], landed = new Set<number>(), held: string[] = [];
  let code = 0, stopNote = "";
  for (let i = 0; i < N; i++) {
    const m = missions[i]!, k = i + 1, part = pg ? findPart(pg.prog.rec, pg.ids[i] ?? "") : null, p = pg ? undefined : prior?.milestones[i];
    if (pg && !part) throw new Error(`program part ${pg.ids[i] ?? `#${k}`} is not in the program record`);
    const doneBefore = part ? part.state === "done" && part.result?.verdict === "VERIFIED" && partLanded(repoDir, part.result.head_sha, "HEAD") : !!p && p.verdict === "VERIFIED" && p.title === mlabel(m) && (p.head_sha === null || inHead(repoDir, p.head_sha));
    if (doneBefore) {
      const row: MilestoneRun = part ? { n: k, title: part.title, run_id: part.run_id, ...part.result! } : p!;
      say(`loki: milestone ${k}/${N}: ${mlabel(m)}: already done and proven${row.receipt ? ` (receipt ${row.receipt})` : ""}\n`);
      rows.push(row); landed.add(k); if (!part) rec.milestones.push(row);
      continue;
    }
    if (part && pg) {
      const waits = part.depends_on.filter((d) => findPart(pg.prog.rec, d)?.state !== "done");
      if (waits.length) {
        part.state = "held"; part.note = `waits on ${waits.join(", ")}`; writeProgram(pg.prog.path, pg.prog.rec);
        say(`loki: milestone ${k}/${N}: ${mlabel(m)}: held, it waits on ${waits.join(", ")}\n`);
        rows.push(undefined); held.push(part.id); if (code === 0) code = NOT_PROVEN;
        continue;
      }
      startPart(pg.prog, part.id, { run_id: null, worktree: null }); // a local part runs in this checkout, so findInterrupted finds its run again
    }
    say(`loki: milestone ${k}/${N}: ${mlabel(m)}\n`);
    const env: NodeJS.ProcessEnv = { ...ctx.env, [MILESTONE_ENV]: `${k}/${N}`, LOKI_PROVIDER: ctx.provider };
    const r = await run(milestoneTask(missions, k, ctx.specPath, pg ? landed : undefined), { cwd: repoDir, env, logName: `milestone-${sha.slice(0, 8)}-${k}`, part: k });
    const runId = r.runId ?? null, receipt = runId && existsSync(join(repoDir, ".loki", "runs", runId, "receipt.json")) ? `.loki/runs/${runId}/receipt.json` : null;
    const row: MilestoneRun = { n: k, title: mlabel(m), run_id: runId, verdict: r.verdict ?? null, rc: r.rc, head_sha: null, receipt };
    rows.push(row); if (!part) rec.milestones.push(row);
    let rc = 0;
    if (row.verdict === "VERIFIED") {
      const land = landMilestone(repoDir, runId);
      if (land.ok) { row.head_sha = headSha(repoDir); landed.add(k); }
      else { row.verdict = "VERIFIED (not merged)"; rc = 1; stopNote = land.why!; }
    } else rc = r.rc !== 0 ? r.rc : NOT_PROVEN;
    if (part && pg) { // program: a held part holds only its dependents and goes back to the planner; the wave goes on
      finishPart(repoDir, pg.prog, part.id, { run_id: runId, verdict: row.verdict, rc: row.rc, head_sha: row.head_sha, receipt }, "HEAD");
      if (rc !== 0) { held.push(part.id); if (code === 0) code = rc; if (stopNote) say(`loki: milestone ${k}/${N}: ${stopNote}\n`); stopNote = ""; }
      continue;
    }
    save();
    if (rc === 0) continue;
    code = rc;
    break;
  }
  const done = rows.filter((x) => x?.verdict === "VERIFIED").length;
  const lines = [done === N ? `PRD milestones: all ${N} done and proven.` : `PRD milestones: ${done} of ${N} done and proven.`];
  missions.forEach((m, i) => {
    const x = rows[i], hp = pg ? findPart(pg.prog.rec, pg.ids[i] ?? "") : null;
    if (!x) { lines.push(`  ${i + 1}. ${mlabel(m)}: ${hp?.state === "held" ? `held (${hp.note ?? "not VERIFIED"})` : "not started"}`); return; }
    const where = x.receipt ? `receipt ${x.receipt}` : x.run_id ? `run ${x.run_id}, no receipt` : "no run record";
    lines.push(`  ${i + 1}. ${x.title}: ${x.verdict ?? `no verdict (exit ${x.rc})`}, ${where}`);
  });
  if (pg) { if (held.length) lines.push(`Held parts go back to the planner for the next wave: ${held.join(", ")}. The program record is ${relative(repoDir, pg.prog.path)}.`); }
  else if (code !== 0) {
    const k = rec.milestones.length;
    lines.push(`Stopped at milestone ${k}${stopNote ? ` (${stopNote})` : ""}; nothing from it was merged into your checkout (its run branch keeps any work it made). Rerun the same loki start to resume from milestone ${k}.`);
  }
  out(`${lines.join("\n")}\n`);
  return code;
}

// ---- PROGRAM RECORD (#827): a goal worked as wave after wave of ordinary runs ----------------------------------------------------------
// The milestone record extended and keyed by sha256 of the goal text (.loki/milestones/<first 16 hex>.json). It holds everything a new process
// on this checkout needs to continue: the waves (each part's planned slice and result, keyed by part id), the append-only acceptance lines,
// the measured inventory, the oracle anchor, the operator's answers and who opened it. Every function that changes it writes it before it
// returns, and a write that fails throws (the previous file stays whole: atomicWriteJson renames). Locking is the driver's (claimFolder).
export type PartState = "planned" | "started" | "done" | "held" | "lost";
export interface PartResult { verdict: string | null; rc: number; head_sha: string | null; receipt: string | null }
export interface ProgramPart { id: string; title: string; slice: string; depends_on: string[]; state: PartState; run_id: string | null; worktree: string | null; started_at: string | null; result: PartResult | null; note: string | null;
  /** Set by the program driver (commands/issues_run.ts startProgram): the goal line ids the part was handed, the old-behaviour tests it seals, the later
   *  part that re-scoped it, its own measured cost (null when unmeasured) and whether it is the closing part. */
  lines?: string[]; seals?: string[]; superseded_by?: string | null; usd?: number | null; closing?: boolean;
  /** Fleet lane 1: the paths this part may write (from the planner's files; [] overlaps everything, so the part runs alone), its attempt count, its
   *  attempt branch and the commit it was cut from, the paths its last attempt actually touched, what the integrator did with it, and the part it fixes. */
  write_scope?: string[]; attempt?: number; branch?: string | null; base_sha?: string | null; touched?: string[];
  merge?: { state: "merged" | "conflict" | "red" | "outside_scope"; at: string; tree?: string; why?: string; files?: string[] } | null; fix_of?: string | null;
  /** Fleet lane 5: the attempt runs on a Hub worker. Written before the enqueue (key, branch, base, run id), the item id once the Hub answers; a restart
   *  looks the item up by key instead of enqueueing again. */
  remote?: { key: string; attempt: number; item: string | null; at: string } | null;
  /** Fleet lane 5: the key (kid) whose signature on the remote receipt was accepted when the part landed, and the Hub runner that reported it. */
  signed_by?: { kid: string; runner: string | null } | null;
  /** Fleet lane 10: the repository the part changes, by its name in record.repos; absent for the program's home repository (the record's checkout). */
  repo?: string }
export interface RecordWave { n: number; parts: Record<string, ProgramPart> }
export interface AcceptanceLine { /** Set on a check a part adds for itself: the part's id. A line without it is the goal's own. */ part?: string; id: string; text: string; covers: string[]; added_wave: number; state: "open" | "proven" | "dropped"; proven_by: { part: string; receipt: string } | null; reason: string | null;
  /** Fleet lane 1: the tree the line was last shown green on (a check run on the integration tree after a merge, or the closing check), and the target base commit merged into it then. */
  proven_on?: { tree: string; base: string | null } | null;
  /** Fleet lane 10: the repositories this line needs built together (names in record.repos, "." for the home repository), as the planner marked them on
   *  the part that carries it. Such a line is proven only by a check run with those repositories' final trees side by side; absent: one repository. */
  needs?: string[];
  /** Fleet lane 10: the final tree of each repository a spanning line was shown green with, side by side. */
  proven_across?: Record<string, string> | null }
/** Fleet lane 10: a repository other than the home one that a program changes: the checkout it was found at, its own program branch (made there without
 *  being checked out, moved only by compare-and-swap), its target base, its integration worktree, the (base, tree) its lines were labelled on, and its
 *  own pull request. */
export interface ProgramRepo { path: string; branch: string | null; base_branch: string | null; integration: { id: string; worktree: string } | null; label_on: { base: string | null; tree: string; at: string } | null;
  publish?: { origin: string; url?: string; draft?: boolean; head?: string; at?: string } }
export interface ProgramInventory { patterns: string[]; commit: string | null; files: string[]; excluded: Record<string, string>; measured_at: string }
/** How the oracle was shown to test something: the modernize oracle's own seal (its coverage floor), or the sealed tests run with the old units removed. */
export type OracleEvidence = { kind: "coverage"; mid: string; unit: string } | { kind: "red_without_old"; command: string; exit_code: number; removed: string[] };
export interface ProgramOracle { ref: string; commit: string; files: { path: string; sha256: string }[]; sealed_by: { part: string; receipt: string }; evidence: OracleEvidence | null }
export interface ProgramAnswer { wave: number; at: string; source: string; text: string }
export interface ProgramRecord extends MilestoneRecord {
  goal: string; waves: RecordWave[]; acceptance: AcceptanceLine[]; inventory: ProgramInventory | null; oracle: ProgramOracle | null; answers: ProgramAnswer[];
  opened_by: { host: string; pid: number; pid_start: string | null; at: string }; complete: boolean; best: { open: number; counted: number } | null;
  /** Set by the program driver: the branch the program works on, each planner session's cost (null when unmeasured) and when it was first opened. */
  branch?: string | null; plan_usd?: (number | null)[]; first_opened?: string;
  /** The sealed old-behaviour tests run on the final tree with the inventoried old files removed: the command, its exit code and the HEAD it ran on. */
  final_check?: { command: string; exit_code: number; head: string } | null;
  /** Shared with lanes F2 and the login helper (read exactly these): what the driver intends (running; stopped on completion, cancel, the no-progress
   *  stop or `loki control stop --all`; held while it waits for a person), why it stopped, the no-progress count, and how many starts in a row resumed
   *  it with no progress since. A stopped program is never continued by a bare start; `loki start --program` with its goal restarts it. */
  wanted?: "running" | "stopped" | "held"; stop_reason?: string | null; no_progress_rounds?: number; resumes_without_progress?: number;
  /** Fleet lane 1: the managed integration worktree (its scratch branch; the program branch moves only by compare-and-swap), the branch the program was
   *  made from (its target base), and the (base, tree) commits the label was computed on. */
  integration?: { id: string; worktree: string } | null; base_branch?: string | null; label_on?: { base: string | null; tree: string; at: string } | null;
  /** Fleet lane 5: parts run on Hub workers (loki start --program --remote): the Hub the driver enqueues to and the origin the workers fetch from and
   *  push to. A bare start that continues the program keeps this mode. The integrator and the label stay with this driver. */
  remote?: { hub: string; origin: string; repo: string } | null;
  /** Fleet lane 10: the one pull request of the program branch. `origin` is pinned when the program first runs with a pull request wanted (the push
   *  script refuses an origin changed since); url, draft and head are written once a pull request was opened or updated for that head. Absent: no
   *  pull request is wanted (--no-pr) or the checkout had no origin. */
  publish?: { origin: string; url?: string; draft?: boolean; head?: string; at?: string };
  /** Fleet lane 10: the other repositories this program changes, by name, and the checkout folders the person named with --repo (kept, so a bare start
   *  that continues the program finds them again). Both absent for a program of one repository. */
  repos?: Record<string, ProgramRepo>; repo_folders?: string[];
}
export interface Program { path: string; rec: ProgramRecord }
export class ProgramWriteError extends Error {}

export const programKey = (goal: string): string => sha256(goal.trim());
export const programRecordPath = (repoDir: string, goal: string): string => join(repoDir, ".loki", "milestones", `${programKey(goal).slice(0, 16)}.json`);
/** The durable root for part worktrees, next to the record (never the OS temp folder, which a reboot can clear). */
export const programWorktreeRoot = (p: Program): string => p.path.replace(/\.json$/, ".worktrees");
export const programOracleRef = (rec: ProgramRecord): string => `refs/loki/program/${rec.spec_sha256.slice(0, 16)}/oracle`;
function isProgram(r: unknown): r is ProgramRecord { const x = r as Partial<ProgramRecord> | null; return !!x && typeof x === "object" && Array.isArray(x.waves) && Array.isArray(x.acceptance) && typeof x.goal === "string"; }
const nowIso = (): string => new Date().toISOString();
const opener = (): ProgramRecord["opened_by"] => ({ host: hostname(), pid: process.pid, pid_start: processStartTime(process.pid), at: nowIso() });

/** Writes the record; throws ProgramWriteError when it cannot (full disk, unwritable folder). A caller never goes on as if it were written. */
/** The fields other writers set on disk while a driver holds the record in memory (`loki control stop --all`, the unattended helper): a value on disk
 *  that differs from what this process last read or wrote was written by someone else, and wins over the memory copy. A stop a person wrote is never
 *  overwritten by the driver's next write. */
const SHARED_FIELDS = ["wanted", "stop_reason", "resumes_without_progress"] as const;
const lastSeen = new Map<string, string>();
const sharedOf = (r: Record<string, unknown>): string => JSON.stringify(SHARED_FIELDS.map((k) => r[k] ?? null));
export function writeProgram(path: string, rec: ProgramRecord): void {
  // `loki answer` appends to the record on disk while a driver holds it in memory: keep every answer row on disk the memory copy lacks (matched on at and text)
  const disk = readJson(path);
  if (disk?.["spec_sha256"] === rec.spec_sha256 && Array.isArray(disk["answers"])) for (const a of disk["answers"] as ProgramAnswer[]) if (a && typeof a.text === "string" && !rec.answers.some((x) => x.at === a.at && x.text === a.text)) rec.answers.push(a);
  const seen = lastSeen.get(path);
  if (disk?.["spec_sha256"] === rec.spec_sha256 && seen !== undefined) { const was = JSON.parse(seen) as unknown[]; SHARED_FIELDS.forEach((k, i) => { const v = disk[k] ?? null; if (JSON.stringify(v) !== JSON.stringify(was[i])) (rec as unknown as Record<string, unknown>)[k] = v ?? undefined; }); }
  try { mkdirSync(dirname(path), { recursive: true }); atomicWriteJson(path, rec); } catch (e) { throw new ProgramWriteError(`the program record ${path} could not be written (${(e as Error).message}); the previous record is unchanged`); }
  lastSeen.set(path, sharedOf(rec as unknown as Record<string, unknown>));
}
/** The record for this goal, else (planText given) an old milestone record keyed by its plan text, adopted as wave 1 (not written). */
export function readProgram(repoDir: string, goal: string, planText?: string): Program | null {
  const path = programRecordPath(repoDir, goal), r = readJson(path);
  if (isProgram(r) && r.spec_sha256 === programKey(goal)) { lastSeen.set(path, sharedOf(r as unknown as Record<string, unknown>)); return { path, rec: r }; }
  const old = planText === undefined ? null : readMilestoneRecord(milestoneRecordPath(repoDir, planText), sha256(planText));
  if (!old) return null;
  const parts: Record<string, ProgramPart> = {};
  for (const m of old.milestones) parts[`m${m.n}`] = { id: `m${m.n}`, title: m.title, slice: m.title, depends_on: [], state: m.verdict === "VERIFIED" ? "done" : "held", run_id: m.run_id, worktree: null, started_at: null, result: { verdict: m.verdict, rc: m.rc, head_sha: m.head_sha, receipt: m.receipt }, note: null };
  return { path, rec: { ...newProgram(goal), spec_path: old.spec_path, milestones: old.milestones, waves: [{ n: 1, parts }] } };
}
function newProgram(goal: string): ProgramRecord {
  return { spec_sha256: programKey(goal), spec_path: null, milestones: [], goal: goal.trim(), waves: [], acceptance: [], inventory: null, oracle: null, answers: [], opened_by: opener(), complete: false, best: null };
}
/** Reads or creates (and writes) the record for this goal. The opener (host, pid) is stamped on every open. */
export function openProgram(repoDir: string, goal: string, planText?: string): Program & { created: boolean } {
  const found = readProgram(repoDir, goal, planText), p = found ?? { path: programRecordPath(repoDir, goal), rec: newProgram(goal) };
  p.rec.opened_by = opener();
  writeProgram(p.path, p.rec);
  return { ...p, created: found === null };
}
/** The open (not complete) program for this goal, or with no goal the most recently written open program in this checkout; null when none. Never reads LOKI_NO_RESUME. */
export function openProgramFor(repoDir: string, goal?: string): Program | null {
  if (goal !== undefined && goal.trim() !== "") { const p = readProgram(repoDir, goal); return p && !p.rec.complete && p.rec.wanted !== "stopped" ? p : null; } // a stopped program is never continued by a plain start
  const dir = join(repoDir, ".loki", "milestones");
  let names: string[] = [], best: (Program & { at: number }) | null = null;
  try { names = readdirSync(dir); } catch { return null; }
  for (const n of names) {
    if (!/^[0-9a-f]{16}\.json$/.test(n)) continue;
    const path = join(dir, n), r = readJson(path);
    if (!isProgram(r) || r.complete || r.wanted === "stopped") continue;
    let at = 0; try { at = statSync(path).mtimeMs; } catch { continue; }
    if (!best || at > best.at) best = { path, rec: r, at };
  }
  return best ? { path: best.path, rec: best.rec } : null;
}
/** One plain line for a found open program (the bare `loki start` note). */
export function programLine(repoDir: string, p: Program): string {
  const parts = p.rec.waves.flatMap((w) => Object.values(w.parts)), open = p.rec.acceptance.filter((l) => l.state === "open").length;
  return `loki: program ${p.rec.spec_sha256.slice(0, 16)} is open in this folder (goal: ${p.rec.goal.replace(/\s+/g, " ").slice(0, 80)}; wave ${p.rec.waves.length}, ${parts.filter((x) => x.state === "done").length} of ${parts.length} parts done, ${open} of ${p.rec.acceptance.length} acceptance lines open; record ${relative(repoDir, p.path)}). A bare loki start continues it.`;
}
/** The run ids of every part, so a caller does not offer a program's part as a standalone resume. */
export const programRunIds = (rec: ProgramRecord): Set<string> => new Set(rec.waves.flatMap((w) => Object.values(w.parts).map((x) => x.run_id ?? "")).filter(Boolean));
/** The newest planned entry for a part id (a lost or held part may be planned again in a later wave under the same id). */
export function findPart(rec: ProgramRecord, id: string): ProgramPart | null {
  for (let i = rec.waves.length - 1; i >= 0; i--) { const x = rec.waves[i]!.parts[id]; if (x) return x; }
  return null;
}
/** Adds wave n+1 with its parts (ids unique in the wave; a dependency names a part of this wave or an earlier one). */
export function addProgramWave(p: Program, parts: { id: string; title: string; slice: string; depends_on?: string[] }[]): RecordWave {
  const wave: RecordWave = { n: p.rec.waves.length + 1, parts: {} };
  for (const x of parts) {
    if (!UNIT_ID_RE.test(x.id) || wave.parts[x.id]) throw new Error(`program part id ${JSON.stringify(x.id)} is not a valid unique id`);
    wave.parts[x.id] = { id: x.id, title: x.title, slice: x.slice, depends_on: [...(x.depends_on ?? [])], state: "planned", run_id: null, worktree: null, started_at: null, result: null, note: null };
  }
  for (const x of Object.values(wave.parts)) for (const d of x.depends_on) if (!wave.parts[d] && !findPart(p.rec, d)) throw new Error(`program part ${x.id} depends on unknown part ${d}`);
  p.rec.waves.push(wave); writeProgram(p.path, p.rec);
  return wave;
}
/** Before a part is spawned: its run id (when preset) and worktree go on disk, so a kill -9 or a reboot finds the in-flight part again. */
export function startPart(p: Program, id: string, at: { run_id: string | null; worktree: string | null }): void {
  const x = findPart(p.rec, id); if (!x) throw new Error(`program part ${id} is not planned`);
  Object.assign(x, { state: "started", run_id: at.run_id, worktree: at.worktree, started_at: nowIso(), note: null });
  writeProgram(p.path, p.rec);
}
/** The one landed test, for a local checkout (target HEAD) and an origin (target a fetched remote ref): the recorded, non-null head commit is an ancestor of the target tip. */
export function partLanded(repoDir: string, headSha: string | null, target: string): boolean {
  if (!headSha || !/^[0-9a-f]{7,64}$/.test(headSha)) return false;
  const tip = git(repoDir, ["rev-parse", "--verify", "-q", `${target}^{commit}`]);
  return tip !== "" && safeGitSpawn(repoDir, ["merge-base", "--is-ancestor", headSha, tip], { encoding: "utf8" }).status === 0;
}
/** After a part's run: done only when exactly VERIFIED and landed in target; anything else is held and goes back to the planner. */
export function finishPart(repoDir: string, p: Program, id: string, r: PartResult & { run_id: string | null }, target: string): void {
  const x = findPart(p.rec, id); if (!x) throw new Error(`program part ${id} is not planned`);
  x.run_id = r.run_id ?? x.run_id; x.result = { verdict: r.verdict, rc: r.rc, head_sha: r.head_sha, receipt: r.receipt };
  x.state = r.verdict === "VERIFIED" && partLanded(repoDir, r.head_sha, target) ? "done" : "held";
  writeProgram(p.path, p.rec);
}
/** Resume (a new process on this checkout): a done part whose commit is no longer in target is lost (a history rewrite), never counted VERIFIED, and
 *  the lines it proved are open again; a started part is in flight (resume its run_id in its worktree); held, lost and planned parts are for the planner. */
export function recoverProgram(repoDir: string, p: Program, target: string, where?: (x: ProgramPart) => { repoDir: string; target: string }): { done: string[]; inFlight: { id: string; run_id: string | null; worktree: string | null }[]; toPlan: string[]; lost: string[] } {
  const res = { done: [] as string[], inFlight: [] as { id: string; run_id: string | null; worktree: string | null }[], toPlan: [] as string[], lost: [] as string[] };
  const latest = new Set<ProgramPart>(p.rec.waves.flatMap((w) => Object.values(w.parts)).map((x) => findPart(p.rec, x.id)!));
  for (const x of latest) {
    const at = where ? where(x) : { repoDir, target }; // fleet lane 10: a part of another repository is measured against that repository's program branch
    if (x.state === "done" && !(x.result?.verdict === "VERIFIED" && partLanded(at.repoDir, x.result.head_sha, at.target))) {
      x.state = "lost"; x.note = `its commit ${x.result?.head_sha ?? "(none recorded)"} is not in ${at.target}`; res.lost.push(x.id);
      for (const l of p.rec.acceptance) if (l.state === "proven" && l.proven_by?.part === x.id) { l.state = "open"; l.proven_by = null; }
    }
    if (x.state === "done") res.done.push(x.id);
    else if (x.state === "started") res.inFlight.push({ id: x.id, run_id: x.run_id, worktree: x.worktree });
    else res.toPlan.push(x.id);
  }
  writeProgram(p.path, p.rec);
  return res;
}
/** Appends goal lines (append-only; the same text is never added twice). Returns the ids of the given lines. */
export function addAcceptance(p: Program, wave: number, lines: { text: string; covers?: string[]; part?: string }[]): string[] {
  const ids = lines.map((l) => {
    const text = l.text.trim(); if (!text) throw new Error("an acceptance line needs text");
    const had = p.rec.acceptance.find((a) => a.text === text);
    if (had) { for (const c of l.covers ?? []) if (!had.covers.includes(c)) had.covers.push(c); return had.id; } // the same line again may name the files it covers
    const id = `L${p.rec.acceptance.length + 1}`;
    p.rec.acceptance.push({ id, text, covers: [...(l.covers ?? [])], added_wave: wave, state: "open", proven_by: null, reason: null, ...(l.part ? { part: l.part } : {}) });
    return id;
  });
  writeProgram(p.path, p.rec);
  return ids;
}
const lineOf = (p: Program, id: string): AcceptanceLine => { const l = p.rec.acceptance.find((a) => a.id === id); if (!l) throw new Error(`no acceptance line ${id}`); return l; };
/** An open line proven by a part's receipt. A dropped line is never proven later. */
export function proveLine(p: Program, id: string, by: { part: string; receipt: string }): void {
  const l = lineOf(p, id); if (l.state === "dropped") throw new Error(`acceptance line ${id} was dropped`);
  if (!by.receipt) throw new Error(`acceptance line ${id} needs a receipt to be proven`);
  Object.assign(l, { state: "proven", proven_by: { part: by.part, receipt: by.receipt } }); writeProgram(p.path, p.rec);
}
/** Drops a line; a written reason is required (a dropped line lowers the program label). */
export function dropLine(p: Program, id: string, reason: string): void {
  const l = lineOf(p, id); if (!reason.trim()) throw new Error(`dropping acceptance line ${id} needs a reason`);
  Object.assign(l, { state: "dropped", proven_by: null, reason: reason.trim() }); writeProgram(p.path, p.rec);
}
/** Measures the program's subject once (the first wave names the patterns): the tracked files `git ls-files` lists for them, at HEAD. */
export function measureInventory(repoDir: string, p: Program, patterns: string[]): ProgramInventory {
  if (p.rec.inventory) return p.rec.inventory;
  const pats = patterns.map((x) => x.trim()).filter(Boolean); if (!pats.length) throw new Error("an inventory needs at least one pattern");
  const r = safeGitSpawn(repoDir, ["ls-files", "-z", "--", ...pats], { encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${String(r.stderr ?? "").trim().split("\n")[0]}`);
  p.rec.inventory = { patterns: pats, commit: headSha(repoDir), files: String(r.stdout).split("\0").filter(Boolean).sort(), excluded: {}, measured_at: nowIso() };
  writeProgram(p.path, p.rec);
  return p.rec.inventory;
}
/** Excludes an inventoried file from the account, with a written reason. */
export function excludeFromInventory(p: Program, file: string, reason: string): void {
  const inv = p.rec.inventory; if (!inv || !inv.files.includes(file)) throw new Error(`${file} is not in the program inventory`);
  if (!reason.trim()) throw new Error(`excluding ${file} needs a reason`);
  inv.excluded[file] = reason.trim(); writeProgram(p.path, p.rec);
}
/** Every inventoried file is covered by a line that is not dropped, or excluded with a reason; otherwise the program cannot read VERIFIED (ok false).
 *  measured false: no inventory was taken (not every program has a subject). A measured inventory with no file is not ok: the patterns found nothing. */
export function inventoryAccount(rec: ProgramRecord): { measured: boolean; ok: boolean; covered: string[]; excluded: string[]; uncovered: string[] } {
  const inv = rec.inventory; if (!inv) return { measured: false, ok: true, covered: [], excluded: [], uncovered: [] };
  const by = new Set(rec.acceptance.filter((l) => l.state !== "dropped").flatMap((l) => l.covers)), covered: string[] = [], excluded: string[] = [], uncovered: string[] = [];
  for (const f of inv.files) (by.has(f) ? covered : inv.excluded[f] ? excluded : uncovered).push(f);
  return { measured: true, ok: inv.files.length > 0 && uncovered.length === 0, covered, excluded, uncovered };
}
const blobSha = (repoDir: string, commit: string, path: string): string | null => {
  const r = safeGitSpawn(repoDir, ["cat-file", "blob", `${commit}:${path}`], { maxBuffer: 1 << 30 });
  return r.status === 0 ? createHash("sha256").update(r.stdout).digest("hex") : null;
};
/** Seals the old-behaviour tests (write-once): a ref refs/loki/program/<id>/oracle holds the sealed commit so it survives a rewrite of the target and gc,
 *  and the sha256 of each file's bytes at that commit is recorded. The sealing part's receipt is the anchor: its head_sha must be the sealed commit. */
export function sealProgramOracle(repoDir: string, p: Program, o: { commit: string; files: string[]; sealed_by: { part: string; receipt: string } }): ProgramOracle {
  if (p.rec.oracle) throw new Error("the program oracle is already sealed (seal is write-once)");
  const commit = git(repoDir, ["rev-parse", "--verify", "-q", `${o.commit}^{commit}`]); if (!commit) throw new Error(`cannot resolve the oracle commit ${o.commit}`);
  if (!o.files.length) throw new Error("an oracle needs at least one sealed file");
  if (readJson(resolve(repoDir, o.sealed_by.receipt))?.["head_sha"] !== commit) throw new Error(`the sealing part's receipt ${o.sealed_by.receipt} does not name commit ${commit}`);
  const files = o.files.map((path) => { const h = blobSha(repoDir, commit, path); if (!h) throw new Error(`${path} is not in commit ${commit}`); return { path, sha256: h }; });
  const ref = programOracleRef(p.rec);
  if (safeGitSpawn(repoDir, ["update-ref", ref, commit], { encoding: "utf8" }).status !== 0) throw new Error(`could not write ${ref}`);
  p.rec.oracle = { ref, commit, files, sealed_by: { ...o.sealed_by }, evidence: null };
  writeProgram(p.path, p.rec);
  return p.rec.oracle;
}
/** Records how the oracle was shown to test something (a measured fact for oracleState, never a caller's boolean). */
export function recordOracleEvidence(p: Program, ev: OracleEvidence): void {
  if (!p.rec.oracle) throw new Error("no program oracle is sealed");
  if (ev.kind === "red_without_old" && (!ev.command.trim() || !Number.isInteger(ev.exit_code) || !ev.removed.length)) throw new Error("red_without_old evidence needs the command, its exit code and the removed files");
  p.rec.oracle.evidence = ev; writeProgram(p.path, p.rec);
}
/** available: the ref still holds the sealed commit, every sealed file hashes as recorded at that commit, and the sealing part's receipt verifies with
 *  head_sha equal to that commit. Anything missing or mismatched reads "oracle not available", never passed. ran: available, and either the modernize
 *  oracle's seal verifies with its coverage floor met (PROVEN_ORACLE), or the sealed tests went red (a test failure, not 126, 127 or a signal) with
 *  every inventoried, not excluded file removed. */
export async function oracleState(repoDir: string, rec: ProgramRecord, verifyReceipt: SealDeps["verifyReceipt"]): Promise<{ available: boolean; ran: boolean; reason: string | null }> {
  const o = rec.oracle, no = (reason: string) => ({ available: false, ran: false, reason: `oracle not available: ${reason}` });
  if (!o) return no("no oracle was sealed");
  if (git(repoDir, ["rev-parse", "--verify", "-q", `${o.ref}^{commit}`]) !== o.commit) return no(`${o.ref} is missing or no longer holds ${o.commit}`);
  for (const f of o.files) if (blobSha(repoDir, o.commit, f.path) !== f.sha256) return no(`${f.path} at ${o.commit.slice(0, 12)} does not match its sealed sha256`);
  const rp = resolve(repoDir, o.sealed_by.receipt), r = readJson(rp);
  if (!r || r["head_sha"] !== o.commit) return no(`the sealing part's receipt ${o.sealed_by.receipt} does not name commit ${o.commit.slice(0, 12)}`);
  try { if ((await verifyReceipt(rp)).verdict !== "VERIFIED") return no(`the sealing part's receipt ${o.sealed_by.receipt} does not verify`); } catch { return no(`the sealing part's receipt ${o.sealed_by.receipt} could not be verified`); }
  const ev = o.evidence, ok = { available: true, reason: null };
  if (!ev) return { ...ok, ran: false, reason: "oracle strength not measured" };
  if (ev.kind === "coverage") {
    const { verifySeal } = await import("../../engine10/modernize/oracle/seal.ts"), { oracleDir } = await import("../../engine10/modernize/types.ts");
    const v = verifySeal(repoDir, ev.mid, ev.unit), s = readJson(join(oracleDir(repoDir, ev.mid, ev.unit), "sealed.json"));
    return v.ok && s?.["verdict"] === "PROVEN_ORACLE" ? { ...ok, ran: true } : { ...ok, ran: false, reason: `modernize oracle ${ev.unit}: ${v.ok ? String(s?.["not_proven"] ?? "below its coverage floor") : v.reason}` };
  }
  const need = (rec.inventory?.files ?? []).filter((f) => !rec.inventory!.excluded[f]), missing = need.filter((f) => !ev.removed.includes(f));
  if (ev.exit_code === 0 || ev.exit_code === 126 || ev.exit_code === 127 || ev.exit_code >= 128) return { ...ok, ran: false, reason: `the sealed tests exited ${ev.exit_code} with the old units removed (${ev.command}), not a test failure` };
  return missing.length ? { ...ok, ran: false, reason: `the red run kept ${missing.length} inventoried file(s), e.g. ${missing[0]}` } : { ...ok, ran: true };
}
/** Before each wave: reads and archives .loki/HUMAN_INPUT.md (util/steer.ts consumeSteer) into record.answers, so every later wave sees it. */
export function takeSteer(repoDir: string, p: Program, wave: number, env: NodeJS.ProcessEnv = process.env): string | null {
  const sink: IntentRevision[] = [], text = consumeSteer(repoDir, env, () => new Date(), sink);
  const bad = sink.find((x) => x.unapplied);
  if (bad) throw new Error(`a steer in .loki/HUMAN_INPUT.md could not be read (${bad.reason ?? "unknown"}); it did not reach the program`);
  if (text === null) return null;
  p.rec.answers.push({ wave, at: nowIso(), source: ".loki/HUMAN_INPUT.md", text });
  try { writeProgram(p.path, p.rec); } catch (e) { throw new ProgramWriteError(`${(e as Error).message}; the steer text is kept in .loki/logs/human-input-*.md`); }
  return text;
}
/** Progress for the stop rule: the open count, among lines that existed before the wave, fell below the best so far. The best so far rises by the
 *  lines first counted at this wave's start that were open then, so lines a wave adds count from the next wave and a re-proven line is not progress. */
export function waveProgress(before: ProgramRecord, after: ProgramRecord): { progress: boolean; best: { open: number; counted: number } } {
  const S = before.acceptance.map((l) => l.id), open = (r: ProgramRecord, id: string): boolean => { const s = r.acceptance.find((l) => l.id === id)?.state; return s !== "proven" && s !== "dropped"; };
  const baseline = (before.best?.open ?? 0) + S.slice(Math.min(before.best?.counted ?? 0, S.length)).filter((id) => open(before, id)).length;
  const now = S.filter((id) => open(after, id)).length;
  return { progress: now < baseline, best: { open: Math.min(baseline, now), counted: S.length } };
}
/** Ends a wave: stores the best so far and writes the record. before is a copy taken at the wave's start (structuredClone(p.rec)). */
export function closeWave(p: Program, before: ProgramRecord): boolean {
  const r = waveProgress(before, p.rec);
  p.rec.best = r.best; writeProgram(p.path, p.rec);
  return r.progress;
}

