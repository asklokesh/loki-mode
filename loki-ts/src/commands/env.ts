// loki control env: save a repository's installed environment once, list what is kept, open one, forget one.
// New file: the body of the env command; no command file owns a kept environment.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { egressDown, egressUp, registryPlan } from "../runner/container_network.ts";
import { installPlan, recipeFile, type OrgRecipe } from "../runner/org_scan.ts";
import { commitBox, containerDriver, spawnExec } from "../runner/box/container.ts";
import { ENV_REPO, envStoreDir, folderStore, type EnvRef } from "../runner/box/env_store.ts";
import { installId } from "../runner/box/labels.ts";
import { BOX_WORK } from "../runner/box/session_box.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { lokiDir } from "../util/paths.ts";
import { githubRepoOf } from "../util/receipt_record.ts";
import { redactSecrets } from "../util/redact.ts";
import { safeGit } from "../util/safe_git.ts";

const USAGE = "Usage: loki control env save <dir> [--repo owner/name] | list | open <owner/name> | forget <owner/name> | keep on|off\n";
const out = (s: string): void => { process.stdout.write(`${s}\n`); };
const fail = (s: string): number => { process.stderr.write(`loki control env: ${s}\n`); return 1; };

async function save(dir: string, repo: string, env: NodeJS.ProcessEnv, url: string): Promise<number> {
  let recipe: OrgRecipe;
  try { recipe = JSON.parse(readFileSync(join(lokiDir(), recipeFile(repo).replace(/^\.loki\//, "")), "utf8")) as OrgRecipe; } catch { return fail(`there is no recipe for ${repo}; run loki onboard org for its owner first`); }
  if (!recipe.install) return fail(`the recipe of ${repo} has no install command, so there is nothing to save`);
  const plan = installPlan(dir);
  if (plan?.missing_secret) return fail(`${plan.missing_secret} is missing, so the private packages of ${repo} cannot be installed`);
  const commit = safeGit(dir, ["rev-parse", "HEAD"]).trim();
  const archive = spawnSync("git", ["-C", dir, "archive", "--format=tar", "HEAD"], { maxBuffer: 1024 * 1024 * 1024 });
  if (archive.status !== 0) return fail("the checkout could not be packed");
  const tag = randomBytes(6).toString("hex"), gateName = `loki-session-env-${tag}`;
  const driver = containerDriver({ install: installId(env), stateDir: join(env["HOME"] || "", ".loki", "box") });
  let box = "";
  try {
    const gate = egressUp(gateName, registryPlan(recipe.hosts.length > 0 ? recipe.hosts : plan?.hosts ?? []), recipe.image, env);
    const boxEnv: Record<string, string> = { HOME: "/tmp", GOMODCACHE: "/work/.deps/go", GOFLAGS: "-modcacherw", CARGO_HOME: "/work/.deps/cargo" };
    for (let i = 0; i + 1 < gate.args.length; i++) {
      if (gate.args[i] !== "--env") continue;
      const kv = gate.args[i + 1]!, at = kv.indexOf("=");
      if (at > 0) boxEnv[kv.slice(0, at)] = kv.slice(at + 1);
    }
    const network = gate.args.find((a) => a.startsWith("--network="))!.slice("--network=".length);
    const flags = await driver.capabilities();
    const later = (): string => new Date(Date.now() + 15 * 60_000).toISOString();
    const made = await driver.create({ key: `env-${tag}`, image: recipe.image, size: { cpu: 2, memory_mb: 4096 }, cpu_kind: flags.cpu_kinds[0] ?? "x86_64", labels: { install: installId(env), org: "local", run: `env-${tag}`, attempt: "0", role: "box" }, end_time: later(), env: boxEnv, network: { gate: network } });
    box = made.id;
    await driver.put(box, new Uint8Array(archive.stdout), BOX_WORK);
    // The index lets a later run's checkout remove files deleted since; the objects go, so no file content is kept in git. What the install made is excluded from the run's changes, each by its path from the root: a bare name would hide a run's own new file of that name anywhere.
    const script = `cd ${BOX_WORK} && git init -q && git add -A -f && { ${recipe.install}\n} && git ls-files --others --exclude-standard --directory | sed 's|^|/|' >> .git/info/exclude && find .git/objects -type f -delete`;
    const job = await driver.run(box, ["sh", "-c", script], true);
    let at = 0, said = "";
    for (;;) {
      const s = await driver.status(job);
      const l = await driver.logs(job, at);
      at = l.next;
      said = (said + l.text).slice(-4000);
      if (s.state === "exited" && s.exit_code === 0) break;
      if (s.state !== "running") return fail(`the install did not finish: ${redactSecrets(said).trim().split("\n").pop()?.slice(0, 200) ?? ""}`);
      await driver.renew(box, later());
      await new Promise((r) => setTimeout(r, 1000));
    }
    const image = await commitBox(spawnExec, box, `loki-env/${repo.toLowerCase().replace("/", "__")}:${commit.slice(0, 12)}`);
    const ref = await folderStore(envStoreDir(env)).save(repo, commit, image);
    out(`Saved the environment of ${repo} at ${commit.slice(0, 12)}.`);
    if (url) await send(env, url, "PUT", "/v1/envs", ref);
    return 0;
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  } finally {
    if (box) {
      await driver.stop(box).catch(() => undefined);
      await driver.delete(box).catch(() => undefined);
    }
    egressDown(gateName, env);
  }
}

/** The Hub's copy of the list; a Hub that does not take it is said in one line and never undoes the local act. */
async function send(env: NodeJS.ProcessEnv, url: string, method: "PUT" | "DELETE", path: string, body?: EnvRef): Promise<void> {
  try {
    const res = await fetch(`${url}${path}`, { method, headers: { ...hubHeaders(env, url), "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!res.ok) {
      const said = await res.json().catch(() => ({})) as { error?: string };
      out(`The Hub did not take it: ${said.error ?? `HTTP ${res.status}`}`);
    }
  } catch {
    out("The Hub did not answer, so this is kept on this machine only.");
  }
}

export async function envCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const args: string[] = [];
  let named = "";
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--repo") named = rest[++i] ?? "";
    else args.push(rest[i]!);
  }
  const [verb, what] = args, root = envStoreDir(env), store = folderStore(root);
  if (verb === "list") {
    let names: string[] = [];
    try { names = readdirSync(root); } catch { /* nothing saved yet */ }
    const rows = names.filter((n) => n.includes("__")).map((n) => store.age(n.replace("__", "/"))).filter((r): r is EnvRef => r !== null);
    if (rows.length === 0) out("No environment is saved on this machine.");
    for (const r of rows) out(`${r.repo}  ${r.commit.slice(0, 12)}  ${r.at}  kept by ${r.kept_by === "run" ? "a run" : "a person"}`);
    if (rows.length > 0) out(`Total size: ${(rows.reduce((a, r) => a + (r.size_bytes ?? 0), 0) / 1e9).toFixed(2)} GB`);
    return 0;
  }
  if (verb === "keep" && (what === "on" || what === "off")) {
    if (agentSeated(env)) return fail("a person does this; an agent's session cannot");
    try {
      const res = await fetch(`${o.url}/v1/switches/saved_env`, { method: "PUT", headers: { ...hubHeaders(env, o.url), "content-type": "application/json" }, body: JSON.stringify({ on: what === "on" }) });
      if (!res.ok) return fail(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`);
    } catch { return fail("the Hub did not answer"); }
    out(what === "on" ? "Environments is on: an environment may be saved, started from, and kept by a run." : "Environments is off: nothing is saved, started from or kept by a run.");
    return 0;
  }
  if (verb === "save" && what) {
    const dir = resolve(what);
    let real = dir;
    try { real = realpathSync(dir); } catch { return fail(`there is no folder ${what}`); }
    const repo = named || githubRepoOf(real, env) || "";
    if (!ENV_REPO.test(repo)) return fail("name the repository with --repo owner/name");
    return save(real, repo, env, o.url);
  }
  if ((verb === "open" || verb === "forget") && what) {
    if (!ENV_REPO.test(what)) return fail("the repository is owner/name");
    if (verb === "forget") {
      await store.forget(what);
      out(`Forgot the environment of ${what}.`);
      if (o.url) await send(env, o.url, "DELETE", `/v1/envs?repo=${encodeURIComponent(what)}`);
      return 0;
    }
    const got = await store.restore(what);
    if (!got) return fail(`there is no saved environment of ${what} that can be loaded`);
    out(`${got.image}\nStart a shell from it with: docker run --rm -it --network none --entrypoint sh ${got.image}`);
    return 0;
  }
  process.stderr.write(USAGE);
  return 1;
}
