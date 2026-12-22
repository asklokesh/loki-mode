// transform/cutover.ts: turns one proven slice over to its new code on one deploy target, and turns it back.
// The code of both sides is in the deployed commit; what changes is the setting that picks the side. So a cut-over and a rollback are the same
// step: `loki deploy --execute` with the settings of every slice, behind the same receipt, policy and health checks. A cut-over deploys the
// newest proven commit, a rollback the commit the target runs already. So both work while another slice is built, and a rollback brings nothing new.
// Where .loki/policies.json lists deploy targets, the deploy names one of them, so its order of environments, yes and holds stand in front here too.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { productionPolicy } from "../ship/targets.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { sealedTests } from "./capture.ts";
import { notRunAsProgram, sideDifferences } from "./prove.ts";
import { deployedCommit, headCommit, type Plan, provenCommit, type Side, type TransformLog, type TransformStatus, treeDir } from "./record.ts";
import { switchVariable } from "./slices.ts";
import { commitOf, git, gitOk, withCheckout } from "./tree.ts";

/** "live" is the one place a project without separate environments deploys to. */
export const TARGETS = ["preview", "staging", "production", "live"] as const;
export type Target = (typeof TARGETS)[number];

export type Deployer = (args: string[], cwd: string, records: string) => number;
/** The deploy command of this Loki, run in the folder it deploys. `records` is the .loki folder it finds receipts in and writes its records to. */
const lokiDeploy: Deployer = (args, cwd, records) => {
  const env = { ...process.env, LOKI_DIR: records };
  return spawnSync(join(REPO_ROOT, "bin", "loki"), ["deploy", ...args], { cwd, stdio: "inherit", env }).status ?? 1;
};

export interface CutoverInput {
  repoDir: string;
  id: string;
  status: TransformStatus;
  plan: Plan;
  slice: string;
  target: Target;
  side: Side;
  log: TransformLog;
  /** Asks for the yes for this one target. False: nothing is deployed. */
  confirm: (question: string) => boolean;
  healthUrl?: string | null;
  healthMatch?: string | null;
  envFile?: string | null;
  /** The deploy target of .loki/policies.json; needed only when it lists more than one that a cut-over can use. */
  deployTarget?: string | null;
  deploy?: Deployer;
}
export type CutoverResult = { ok: true; deployRecord: string | null } | { ok: false; reasons: string[] };

/** Where a deploy program keeps which project a folder belongs to. Git ignores them, so a throwaway checkout needs a copy. */
const PROJECT_LINKS = [".vercel", ".netlify"];

/** Exits of the deploy step that mean the target was deployed and is not right: unhealthy, unhealthy after its own rollback, no domain or TLS. */
const DEPLOYED_NOT_RIGHT = new Set([4, 5, 6]);

/** Why this slice cannot be switched there, or null. */
function refusal(o: CutoverInput, now: Side): string | null {
  const s = o.status.slices.find((x) => x.slice === o.slice);
  const slice = o.plan.slices.find((x) => x.id === o.slice);
  if (!s || !slice) return `there is no slice ${o.slice}: ${o.plan.slices.map((x) => x.id).join(", ")}`;
  if (now === o.side) return `${o.target} already runs the ${o.side} code of ${o.slice}`;
  if (o.side === "old") return null;
  if (s.step !== "proven" || !s.proven) return `${o.slice} is not proven equal, so it is not switched${s.held ? `: ${s.held.reasons[0]}` : ""}`;
  if (slice.kind === "call" && s.captured?.python2) return `${o.slice} runs on Python 2 before and Python 3 after: one process cannot hold both, so there is no switch to turn. Move it at the program that calls it`;
  return null;
}

/** The name `loki deploy --target` needs: null when the policy lists no targets. A cut-over sets the switches in the deploy itself, so only a target whose
 *  tool Loki runs (provider cli) can take one; a pipeline of the company's own is told nothing about them. */
function policyTarget(repoDir: string, asked: string | null): { name: string | null } | { why: string } {
  const targets = productionPolicy(repoDir).targets;
  if (targets.length === 0) return asked ? { why: `.loki/policies.json lists no deploy target ${asked}` } : { name: null };
  const usable = targets.filter((t) => t.provider === "cli").map((t) => t.name);
  if (asked) return usable.includes(asked) ? { name: asked } : { why: `${asked} is not a deploy target a cut-over can use: ${usable.length ? usable.join(", ") : "none has the provider cli"}` };
  if (usable.length === 1) return { name: usable[0]! };
  return { why: usable.length ? `.loki/policies.json lists more than one deploy target: add --deploy-target (${usable.join(", ")})` : "no deploy target in .loki/policies.json has the provider cli, and a cut-over sets its switches in a deploy Loki runs itself" };
}

const newestDeploy = (tree: string, since: number): string | null => {
  const dir = join(tree, ".loki", "deploys");
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort().reverse()) {
    const path = join(dir, name);
    const d = JSON.parse(readFileSync(path, "utf8")) as { finished_at?: string };
    if (Date.parse(d.finished_at ?? "") >= since) return path;
  }
  return null;
};

export function switchSlice(o: CutoverInput): CutoverResult {
  const tree = treeDir(o.repoDir, o.id);
  const sideNow = (slice: string): Side => o.status.slices.find((s) => s.slice === slice)?.targets[o.target]?.side ?? "old";
  const why = refusal(o, sideNow(o.slice));
  if (why) return { ok: false, reasons: [why] };
  const place = policyTarget(o.repoDir, o.deployTarget ?? null);
  if ("why" in place) return { ok: false, reasons: [place.why] };
  const here = commitOf(tree, "HEAD");
  const commit = o.side === "old" ? deployedCommit(o.repoDir, o.id, o.target) : provenCommit(o.repoDir, o.id);
  if (commit === null || (o.side === "new" && commitOf(o.repoDir, `refs/heads/${o.status.branch}`) !== headCommit(o.repoDir, o.id))) return { ok: false, reasons: ["the transformation's branch is not where Loki left it, so what would be deployed is not what was proven"] };
  const switched = o.status.slices.filter((s) => s.prepared !== null && gitOk(o.repoDir, ["merge-base", "--is-ancestor", s.prepared, commit])).map((s) => s.slice);
  const before: Record<string, Side> = Object.fromEntries(switched.map((s) => [s, sideNow(s)]));
  const after: Record<string, Side> = { ...before, [o.slice]: o.side };
  if (o.side === "new") { // each slice was proven alone; what is deployed is this combination
    const diffs = withCheckout(o.repoDir, commit, (dir) => switched.flatMap((name) => {
      const slice = o.plan.slices.find((s) => s.id === name)!;
      const captured = o.status.slices.find((s) => s.slice === name)!.captured!;
      const found = sideDifferences(dir, slice, sealedTests(o.id, captured), after, captured);
      return [...found.diffs, ...found.kept_back].map((d) => `${name}: ${d}`);
    }));
    if (diffs.length > 0) return { ok: false, reasons: [`${diffs.length} recorded test(s) differ with the slices set as they would be on ${o.target}`, ...diffs.slice(0, 5)] };
  }
  const by = userInfo().username;
  const slice = o.plan.slices.find((s) => s.id === o.slice)!;
  const unseen = o.side === "new" && o.status.slices.find((s) => s.slice === o.slice)?.captured?.program_runs === 0 ? ` Not known: ${notRunAsProgram(slice)}.` : "";
  if (!o.confirm(`Switch ${o.slice} to its ${o.side} code on ${o.target}, commit ${commit.slice(0, 12)}?${unseen}`)) return { ok: false, reasons: [`no yes for ${o.target}: nothing was deployed`] };
  const run = (sides: Record<string, Side>): { exit: number; record: string | null } => {
    const dir = mkdtempSync(join(tmpdir(), "loki-cutover-"));
    try {
      const file = join(dir, "settings.env");
      const own = o.envFile ? `${readFileSync(o.envFile, "utf8").trimEnd()}\n` : "";
      writeFileSync(file, own + Object.entries(sides).map(([s, side]) => `${switchVariable({ id: s })}=${side}\n`).join(""), { mode: 0o600 });
      const since = Math.floor(Date.now() / 1000) * 1000;
      const from = (folder: string): number => (o.deploy ?? lokiDeploy)([
        "--dir", folder, "--no-clip", "--execute", "--env-file", file, ...(o.target === "live" ? [] : ["--destination", o.target]), ...(place.name ? ["--target", place.name] : []),
        ...(o.healthUrl ? ["--health-url", o.healthUrl] : []), ...(o.healthMatch ? ["--health-match", o.healthMatch] : []),
      ], folder, join(tree, ".loki"));
      const exit = commit === here && git(tree, ["status", "--porcelain"]) === "" ? from(tree) : withCheckout(o.repoDir, commit, (folder) => {
        for (const link of PROJECT_LINKS) if (existsSync(join(tree, link)) && !existsSync(join(folder, link))) cpSync(join(tree, link), join(folder, link), { recursive: true });
        return from(folder);
      }, true);
      return { exit, record: newestDeploy(tree, since) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = { slice: o.slice, target: o.target, side: o.side, commit, by };
  const r = run(after);
  const deployed = r.exit === 0 || DEPLOYED_NOT_RIGHT.has(r.exit);
  if (!deployed) { // refused, or the provider's own command failed: the target still runs what it ran
    o.log.append("slice.cutover", { ...base, ok: false, exit: r.exit, deploy_record: r.record });
    return { ok: false, reasons: [`the deploy step ended with exit ${r.exit}: ${o.target} still runs the ${before[o.slice]} code of ${o.slice}`] };
  }
  if (r.exit === 0 || o.side === "old") { // the old code is where a rollback ends, healthy or not: it never turns the new code on again
    o.log.append("slice.cutover", { ...base, ok: true, exit: r.exit, deploy_record: r.record });
    if (r.exit === 0) return { ok: true, deployRecord: r.record };
    return { ok: false, reasons: [`${o.target} runs the old code of ${o.slice} again, but it is not healthy (exit ${r.exit})`] };
  }
  const back = run(before);
  const restored = back.exit === 0 || DEPLOYED_NOT_RIGHT.has(back.exit);
  o.log.append("slice.cutover", { ...base, ok: !restored, exit: r.exit, restored, restore_exit: back.exit, deploy_record: r.record, restore_record: back.record });
  const after0 = back.exit === 0 ? "" : ` and ${o.target} is still not healthy (exit ${back.exit})`;
  return { ok: false, reasons: [restored ? `${o.target} was not healthy after the switch (exit ${r.exit}), so ${o.slice} was put back on its old code${after0}` : `${o.target} is not healthy after the switch (exit ${r.exit}) and putting it back failed (exit ${back.exit}): it runs the new code of ${o.slice} now`] };
}
