// A deploy target that is a command of the team's own (no file owned this target): each call runs the argv the target names, with {commit}, {environment}
// and {target} filled in, no shell, through runStep so only the deploy step's values reach it and its output comes back masked. Exit 0 is ok.
import { runStep } from "../secrets.ts";
import type { DeployRequest, DeployResult } from "../providers.ts";
import { healthTries } from "../record.ts";

export interface CommandSpec { deploy: string[]; rollback: string[]; plan?: string[]; health?: string[]; remove?: string[] } // argv, no shell; {commit} {environment} {target} filled in
export type Said = DeployResult & { unsupported?: true };
export interface OpenPlan { ok: boolean; changes: string[]; note: string; unsupported?: true; unlisted?: true }

const NO_WAIT = 2_147_483_647; // runStep needs a number; Loki sets no wait of its own, so this is the largest the timer takes
const first = (s: string): string => s.trim().split("\n")[0]!.slice(0, 200);
const specOf = (r: DeployRequest): CommandSpec | undefined => (r.target as { command?: CommandSpec }).command;
const fill = (r: DeployRequest, argv: readonly string[]): string[] =>
  argv.map((a) => a.replace(/\{commit\}|\{environment\}|\{target\}/g,
    (token) => token === "{commit}" ? r.commit : token === "{environment}" ? r.environment : r.target.name));
const run = (r: DeployRequest, argv: readonly string[]) => runStep(fill(r, argv), { cwd: r.repoDir, secrets: r.secrets, timeoutMs: NO_WAIT, env: r.env });
const no = (note: string, more: Partial<Said> = {}): Said => ({ ok: false, ref: null, url: null, note, ...more });

async function call(r: DeployRequest, verb: "deploy" | "rollback" | "health" | "remove", done: string): Promise<Said> {
  const spec = specOf(r);
  if (!spec) return no(`target ${r.target.name} names no command block in .loki/policies.json`);
  const argv = spec[verb];
  if (!argv || argv.length === 0) return no(`target ${r.target.name} names no ${verb} command, so Loki cannot do that here`, verb === "deploy" || verb === "rollback" ? {} : { unsupported: true });
  const got = await run(r, argv);
  const said = first(got.stdout);
  if (got.code !== 0) return no(`the ${verb} command ended with exit ${got.code}: ${first(got.stderr || got.stdout) || "it said nothing"}`, { exit: got.code, ...(verb === "health" ? { unhealthy: true as const } : {}) });
  return { ok: true, ref: verb === "health" ? null : r.id, url: r.target.url?.[r.environment] ?? null, note: `${done} ${r.commit.slice(0, 12)} in ${r.environment}${said ? `: ${said}` : ""}`, exit: 0 };
}

/** A deploy or rollback command, then the health command when the target names one, asked as often as a health address is. One that keeps failing is said, and
 *  the build is not healthy: it is there, so the move goes on to hold it. */
async function put(r: DeployRequest, verb: "deploy" | "rollback", done: string): Promise<Said> {
  const got = await call(r, verb, done);
  if (!got.ok || !specOf(r)?.health?.length) return got;
  const { attempts, interval } = healthTries(r.env);
  let h = await call(r, "health", "");
  for (let i = 1; i < attempts && !h.ok; i++) {
    await new Promise((d) => setTimeout(d, interval * 1000));
    h = await call(r, "health", "");
  }
  return h.ok ? { ...got, note: `${got.note}; the health command passed` } : { ...got, note: `${got.note}; ${h.note}`, unhealthy: true };
}

async function plan(r: DeployRequest): Promise<OpenPlan> {
  const argv = specOf(r)?.plan;
  if (!argv || argv.length === 0) return { ok: true, changes: [], note: `target ${r.target.name} names no plan command, so Loki cannot list what a deploy would change; its deploy command still makes the move`, unlisted: true };
  const got = await run(r, argv);
  if (got.code !== 0) return { ok: false, changes: [], note: `the plan command ended with exit ${got.code}: ${first(got.stderr || got.stdout) || "it said nothing"}` };
  const changes = got.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  return { ok: true, changes, note: changes.length ? `the plan command listed ${changes.length} change${changes.length === 1 ? "" : "s"}` : "the plan command listed no changes" };
}

export const commandDeploy = {
  name: "command",
  rehearsal: false,
  deploy: (r: DeployRequest) => put(r, "deploy", "the deploy command finished for"),
  rollback: (r: DeployRequest) => put(r, "rollback", "the rollback command finished for"),
  plan,
  health: (r: DeployRequest) => call(r, "health", "the health command passed for"),
  remove: (r: DeployRequest) => call(r, "remove", "the remove command finished for"),
};
