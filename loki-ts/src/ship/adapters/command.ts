// A deploy target that is a command of the team's own (no file owned this target): each call runs the argv the target names, with {commit}, {environment}
// and {target} filled in, no shell, through runStep so only the deploy step's values reach it and its output comes back masked. Exit 0 is ok, and says only
// that the command ended: what serves is confirmed only when the target names a `serving` command whose whole output is the exact full commit.
import { runStep } from "../secrets.ts";
import { type DeployRequest, type DeployResult, type Served } from "../providers.ts";
import { healthTries } from "../record.ts";

export interface CommandSpec { deploy: string[]; rollback: string[]; plan?: string[]; health?: string[]; remove?: string[]; serving?: string[]; /** run only when a named person asks: loki deploy outcome --isolate or --restore */ isolate?: string[]; restore?: string[] } // argv, no shell; {commit} {environment} {target} filled in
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
  // Nothing reads the target back, so a failed write may have happened in part.
  const partial = verb === "deploy" || verb === "rollback";
  if (got.code !== 0) return no(`the ${verb} command ended with exit ${got.code}: ${first(got.stderr || got.stdout) || "it said nothing"}${partial ? `. Check what ${r.environment} holds before going on` : ""}`, { exit: got.code, ...(verb === "health" ? { unhealthy: true as const } : {}), ...(partial ? { unsure: true as const } : {}) });
  return { ok: true, ref: verb === "health" ? null : r.id, url: r.target.url?.[r.environment] ?? null, note: `${done} ${r.commit.slice(0, 12)} in ${r.environment}${said ? `: ${said}` : ""}`, exit: 0 };
}

/** Asks the team's own `serving` command which commit serves and compares it with the approved one, as often as a health address is asked. With none, exit 0 of
 *  the write is all Loki has, and that does not say what serves. A rollback the command does not confirm is not ok: schema changes are reversed only under a
 *  successful one, and the build it was to take back may still be the one serving. */
async function readBack(r: DeployRequest, got: Said, verb: "deploy" | "rollback"): Promise<Said> {
  const argv = specOf(r)?.serving;
  if (!argv?.length) return { ...got, note: `${got.note}; which build serves ${r.environment} is not confirmed: the target names no serving command, so check it there` };
  const { attempts, interval } = healthTries(r.env);
  let answer = "";
  for (let i = 0; i < attempts; i++) {
    if (i) await new Promise((d) => setTimeout(d, interval * 1000));
    const read = await run(r, argv);
    if (read.code === 0 && read.stdout.trim() === r.commit) return { ...got, note: `${got.note}; the serving command reports ${r.commit.slice(0, 12)}, the approved build` };
    answer = read.code !== 0 ? `ended with exit ${read.code}: ${first(read.stderr || read.stdout) || "it said nothing"}` : `reports ${first(read.stdout) || "nothing"}`;
  }
  const note = `${got.note}; which build serves ${r.environment} is not confirmed as ${r.commit.slice(0, 12)}: the serving command ${answer}`;
  return verb === "deploy" ? { ...got, note, unhealthy: true } : { ...got, ok: false, note: `${note}. Check what ${r.environment} holds before going on`, unhealthy: true, unsure: true };
}

/** A deploy or rollback command, then the health command when the target names one, asked as often as a health address is. One that keeps failing is said, and
 *  the build is not healthy: it is there, so the move goes on to hold it. A rollback is read back even then. */
async function put(r: DeployRequest, verb: "deploy" | "rollback", done: string): Promise<Said> {
  if (verb === "rollback" && r.recovery) {
    const there = await serving(r);
    if (!there?.commit || there.commit !== r.expectedDeployment?.commit)
      return no(`automatic recovery did not run: ${there?.note ?? "the target names no serving command"}, not the build it was to replace`);
  }
  const got = await call(r, verb, done);
  if (!got.ok) return got;
  if (!specOf(r)?.health?.length) return readBack(r, got, verb);
  const { attempts, interval } = healthTries(r.env);
  let h = await call(r, "health", "");
  for (let i = 1; i < attempts && !h.ok; i++) {
    await new Promise((d) => setTimeout(d, interval * 1000));
    h = await call(r, "health", "");
  }
  if (h.ok) return readBack(r, { ...got, note: `${got.note}; the health command passed` }, verb);
  const sick: Said = { ...got, note: `${got.note}; ${h.note}`, unhealthy: true };
  return verb === "rollback" && specOf(r)?.serving?.length ? readBack(r, sick, verb) : { ...sick, note: `${sick.note}; which build serves ${r.environment} is not confirmed` };
}

/** One run of the team's own `serving` command, read only. */
async function serving(r: DeployRequest): Promise<Served | null> {
  const argv = specOf(r)?.serving;
  if (!argv?.length) return null;
  const read = await run(r, argv), said = read.stdout.trim();
  if (read.code !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(said))
    return { confirmed: false, note: `the serving command ${read.code !== 0 ? `ended with exit ${read.code}` : "did not print a full commit"}` };
  return { commit: said, confirmed: said === r.commit, note: `the serving command reports ${said.slice(0, 12)}` };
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
  serving,
  recovers: (target: DeployRequest["target"]) => !!target.command?.serving?.length,
  deploy: (r: DeployRequest) => put(r, "deploy", "the deploy command finished for"),
  rollback: (r: DeployRequest) => put(r, "rollback", "the rollback command finished for"),
  plan,
  health: async (r: DeployRequest) => {
    const h = await call(r, "health", "the health command passed for");
    return h.ok ? { ...h, note: `${h.note}; which build serves there is not confirmed by it` } : h;
  },
  remove: (r: DeployRequest) => call(r, "remove", "the remove command finished for"),
};
