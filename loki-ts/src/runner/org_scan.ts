// Readiness of every repository one owner has: clone shallow, build, start the tests in the check box, keep the recipe. No model call and no fix.
// New file: repo_profile.ts reads one repository and knowledge/connect_many.ts adds many for knowledge; nothing scans many for readiness.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerLister } from "../integrations/code_hosts.ts";
import type { Listed } from "../integrations/adapter.ts";
import { buildProfile, discoverCommands } from "./repo_profile.ts";
import { checkCommand, sandboxRefused } from "./container_check.ts";
import { IN_SESSION_CONTAINER_ENV, sandboxImage } from "./providers.ts";
import { startFacts, suiteFacts, isStartFailure, stripAnsi } from "../util/check_result.ts";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";
import { redactSecrets } from "../util/redact.ts";
import { atomicWriteJson } from "../util/atomic.ts";
import { lokiDir } from "../util/paths.ts";

export type OrgState = "ready" | "not_yet" | "not_read";
export interface OrgRecipe { repo: string; commit: string; image: string; build: string | null; test: string | null; facts: { key: string; value: string; evidence: string }[] }
export interface OrgRow { repo: string; state: OrgState; first_error: string | null; build_cmd: string | null; test_cmd: string | null; commit: string | null; recipe: OrgRecipe | null }
export interface ScanOwnerOpts { env?: NodeJS.ProcessEnv; only?: readonly string[]; onRow?: (r: OrgRow) => void }

const NAME = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const KEPT = 200_000;
export const recipeFile = (repo: string): string => `.loki/onboard/${repo}.json`;

const clip = (s: string): string => redactSecrets(s).replace(/\s+/g, " ").trim().slice(0, 200);
/** The first failing line of a run in plain words, clipped. */
export function firstError(out: string): string {
  const lines = stripAnsi(out).split("\n").map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => isStartFailure(l)) ?? lines.find((l) => /error|failed|fatal|panic|exception/i.test(l)) ?? lines.at(-1);
  return clip(hit ?? "it stopped without saying why");
}

function runBoxed(cmd: string, cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  const c = checkCommand("sh", ["-c", cmd], { cwd, env });
  return new Promise((done) => {
    let out = "";
    const keep = (d: Buffer): void => { out = (out + d.toString("utf8")).slice(-KEPT); };
    const child = spawn(c.cmd, c.args, { cwd, env: c.env ?? env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.once("error", (e) => done({ code: 127, out: `${out}\n${e.message}` }));
    child.once("close", (code) => done({ code, out }));
  });
}

/** True when the tests got going: they passed, or they ran and reported, rather than stopping on something missing. */
function started(code: number | null, out: string): boolean {
  if (code === 0) return true;
  if (code === 126 || code === 127) return false;
  const facts = startFacts(out);
  if (facts.passed || facts.assertion) return true;
  const ran = suiteFacts(out).executed ?? 0;
  return ran > 0 && !stripAnsi(out).split("\n").some((l) => isStartFailure(l));
}

async function scanOne(l: Listed, work: string, env: NodeJS.ProcessEnv): Promise<OrgRow> {
  const row: OrgRow = { repo: l.name, state: "not_read", first_error: null, build_cmd: null, test_cmd: null, commit: null, recipe: null };
  const not = (why: string): OrgRow => ({ ...row, first_error: clip(why) });
  if (l.archived) return not("the repository is archived");
  if (l.empty) return not("the repository has no commits");
  const from = l.folder ?? l.address;
  if (!from) return not("the host gave no address to clone from");
  const dir = join(work, l.name.replace("/", "__"));
  const cloned = safeGitSpawn(work, ["clone", "--quiet", "--depth", "1", "--", from, dir], { env: { ...env, GIT_TERMINAL_PROMPT: "0" }, allowToken: true, encoding: "utf8" });
  if (cloned.status !== 0) return not(`it could not be cloned: ${firstError(cloned.stderr ?? "")}`);
  try {
    row.commit = safeGit(dir, ["rev-parse", "HEAD"]).trim() || null;
    const profile = buildProfile({ repoRoot: dir, lokiDirOverride: join(work, "profile") });
    const commands = discoverCommands(dir);
    row.build_cmd = commands.find((c) => c.kind === "build")?.cmd ?? null;
    row.test_cmd = commands.find((c) => c.kind === "test")?.cmd ?? null;
    row.recipe = { repo: l.name, commit: row.commit ?? "", image: sandboxImage(env), build: row.build_cmd, test: row.test_cmd, facts: profile.facts.map((f) => ({ key: f.key, value: f.value, evidence: f.evidence })) };
    atomicWriteRecipe(row.recipe);
    if (!row.test_cmd) return not("no test command was found in it");
    for (const cmd of [row.build_cmd, row.test_cmd]) {
      if (!cmd) continue;
      const r = await runBoxed(cmd, dir, env);
      if (sandboxRefused(r.out, r.code) || r.code === 125) return not(firstError(r.out));
      const good = cmd === row.test_cmd ? started(r.code, r.out) : r.code === 0;
      if (!good) return { ...row, state: "not_yet", first_error: firstError(r.out) };
    }
    return { ...row, state: "ready" };
  } catch (e) {
    return not(e instanceof Error ? e.message : String(e));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function atomicWriteRecipe(r: OrgRecipe): void {
  const file = join(lokiDir(), "onboard", `${r.repo}.json`);
  mkdirSync(join(file, ".."), { recursive: true });
  atomicWriteJson(file, r);
}

/** Every repository the owner has on its host, one at a time. Throws one plain sentence when the list itself cannot be had. */
export async function scanOwner(owner: string, o: ScanOwnerOpts = {}): Promise<OrgRow[]> {
  const env = o.env ?? process.env;
  const parts = owner.split("/");
  const host = parts.length > 1 ? parts.shift()! : (env["GH_HOST"] || "github.com");
  const name = parts.join("/");
  const lister = ownerLister(host, name);
  if (!lister?.listRepositories) throw new Error(`Loki cannot list the repositories of an owner on ${host}`);
  const listed = await lister.listRepositories({ host, owner: name, env });
  if (!listed.ok) throw new Error((listed as { reason: string }).reason);
  const only = new Set((o.only ?? []).map((n) => n.toLowerCase()));
  const wanted = listed.value.filter((l) => NAME.test(l.name) && !l.name.split("/").includes("..") && (only.size === 0 || only.has(l.name.toLowerCase()) || only.has(l.name.split("/")[1]!.toLowerCase())));
  // The box is not optional here: these are many repositories nobody has read, so their commands never run as processes of this machine.
  const before = process.env["LOKI_ISOLATION"];
  if (process.env[IN_SESSION_CONTAINER_ENV] !== "1") process.env["LOKI_ISOLATION"] = "container";
  const work = mkdtempSync(join(tmpdir(), "loki-org-"));
  const rows: OrgRow[] = [];
  try {
    for (const l of wanted) {
      const row = await scanOne(l, work, { ...env, ...(process.env["LOKI_ISOLATION"] ? { LOKI_ISOLATION: process.env["LOKI_ISOLATION"] } : {}) });
      rows.push(row);
      o.onRow?.(row);
    }
  } finally {
    if (before === undefined) delete process.env["LOKI_ISOLATION"];
    else process.env["LOKI_ISOLATION"] = before;
    rmSync(work, { recursive: true, force: true });
  }
  return rows;
}
