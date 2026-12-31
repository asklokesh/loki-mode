import "./home-guard.ts";
// Legs for the three open deploy targets (loki-ts/src/ship/adapters/command.ts, gitops.ts, local.ts), run by tests/min/delivery.sh. Hermetic: a throwaway HOME
// with a git identity, a small script as the team's command, a bare repository on this machine as the configuration repository (no cluster), and a tiny HTTP
// server as the app, its PID recorded and stopped here. Every pass is a stand-in pass and says so. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// Usage: HOME=<tmp>/home bun ship-open-targets.ts <repo root> <tmp dir>
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
await import(src("ship/adapters/index.ts")); // the way the product loads them: the list first, then each adapter
const { commandDeploy } = await import(src("ship/adapters/command.ts"));
const { gitopsDeploy } = await import(src("ship/adapters/gitops.ts"));
const { localDeploy } = await import(src("ship/adapters/local.ts"));
const { deployConformance } = await import(src("ship/adapters/conformance.ts"));
const HOME = process.env["HOME"]!;

const lines: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  try {
    await f();
    lines.push(`PASS ${name} (stand-in)`);
  } catch (e) {
    lines.push(`FAIL ${name}: ${(e as Error).message.split("\n").slice(0, 3).join(" / ").slice(0, 600)}`);
  }
};
const eq = (a: unknown, b: unknown, what: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
};
const yes = (c: unknown, what: string): void => {
  if (!c) throw new Error(what);
};
const git = (cwd: string, ...args: string[]): string => {
  const g = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, HOME } });
  if (g.status !== 0) throw new Error(`git ${args.join(" ")}: ${g.stderr}`);
  return g.stdout.trim();
};

writeFileSync(join(HOME, ".gitconfig"), "[user]\n\tname = Loki Test\n\temail = loki-test@example.invalid\n[init]\n\tdefaultBranch = main\n");
mkdirSync(T, { recursive: true });
const A = "a".repeat(40);
const B = "b".repeat(40);
const SECRET = ["made", "up", "value", "for", "a", "test"].join("-");
let n = 0;
const fresh = (): string => {
  const d = join(T, `open-${++n}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const base = { name: "web", environments: ["preview", "staging", "production"], provider: "rehearsal", url: { staging: "http://127.0.0.1:1" } };
const request = (recordDir: string, target: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ id: "dep-1", repoDir: T, recordDir, target: { ...base, ...target }, environment: "staging", commit: A, secrets: { SECRET_TOKEN: SECRET }, env: process.env, ...extra });

// ---------- command ----------
const state = join(T, "cmd-state.txt");
const script = join(T, "cmd.sh");
writeFileSync(script, `#!/usr/bin/env bash
case "$1" in
  deploy) printf '%s %s %s\\n' "$2" "$3" "$4" > "${state}"; echo "done with $SECRET_TOKEN" ;;
  plan) echo "would set $4 to $2 in $3"; echo "token is $SECRET_TOKEN" ;;
  health) test -f "${state}" ;;
  remove) rm -f "${state}"; echo removed ;;
  fail) echo "broken with $SECRET_TOKEN" >&2; exit 3 ;;
esac
`);
const cmd = { name: "web", provider: "command", command: { deploy: ["bash", script, "deploy", "{commit}", "{environment}", "{target}"], rollback: ["bash", script, "deploy", "{commit}", "{environment}", "{target}"], plan: ["bash", script, "plan", "{commit}", "{environment}", "{target}"], health: ["bash", script, "health"], remove: ["bash", script, "remove"] } };
const snap = (): string => (existsSync(state) ? readFileSync(state, "utf8") : "none");

await leg("O1 the command target conforms, with its own script as the team's command", async () => {
  eq(await deployConformance(commandDeploy, request(fresh(), cmd), { snapshot: snap }), [], "conformance");
});
await leg("O2 the command target fills in the three names, runs no shell, and says what it cannot do", async () => {
  const r = request(fresh(), cmd);
  yes((await commandDeploy.deploy(r)).ok && readFileSync(state, "utf8") === `${A} staging web\n`, `the names were filled in: ${snap()}`);
  const p = await commandDeploy.plan(r);
  yes(p.ok && p.changes[0] === `would set web to ${A} in staging` && !JSON.stringify(p).includes(SECRET) && p.changes[1] === "token is [SECRET_TOKEN]", `plan prints its own lines, masked: ${JSON.stringify(p)}`);
  yes((await commandDeploy.health(r)).ok, "health passes while the file is there");
  const meta = await commandDeploy.deploy(request(fresh(), { command: { ...cmd.command, deploy: ["bash", script, "deploy", "$(touch " + join(T, "shell-ran") + ")", "x", "y"] } }));
  yes(meta.ok && !existsSync(join(T, "shell-ran")), "no shell ran an argument");
  const bad = await commandDeploy.deploy(request(fresh(), { command: { ...cmd.command, deploy: ["bash", script, "fail"] } }));
  yes(!bad.ok && bad.note.includes("exit 3") && !bad.note.includes(SECRET), `a failing command is not ok and is masked: ${bad.note}`);
  const lone = request(fresh(), { command: { deploy: cmd.command.deploy, rollback: cmd.command.rollback } });
  const h = await commandDeploy.health(lone);
  const pl = await commandDeploy.plan(lone);
  const rm = await commandDeploy.remove(lone);
  yes(h.unsupported && !h.ok && rm.unsupported && h.note.includes("names no health command"), `unsupported verbs say so: ${h.note}`);
  yes(pl.ok && pl.unlisted === true && !pl.unsupported, `a target with no plan command is planned, and says that nothing is listed (13.18.0): ${JSON.stringify(pl)}`);
});
await leg("O12 a command target is confirmed only by its serving command naming the exact commit; an exit code alone says not confirmed", async () => {
  const env = { ...process.env, LOKI_DEPLOY_HEALTH_ATTEMPTS: "2", LOKI_DEPLOY_HEALTH_INTERVAL: "0" };
  const served = (serving?: string[]) => request(fresh(), { command: { deploy: cmd.command.deploy, rollback: cmd.command.rollback, ...(serving ? { serving } : {}) } }, { env });
  const none = await commandDeploy.deploy(served());
  yes(none.ok && !none.unhealthy && none.note.includes("is not confirmed: the target names no serving command"), `exit 0 is no confirmation: ${none.note}`);
  for (const verb of ["deploy", "rollback"] as const) {
    const good = await commandDeploy[verb](served(["echo", "{commit}"]));
    yes(good.ok && !good.unhealthy && good.note.includes("the approved build"), `${verb} read back: ${good.note}`);
    for (const wrong of [["echo", B], ["echo", A.slice(0, 12)], ["echo", `not ${A}`], ["false"]]) {
      const bad = await commandDeploy[verb](served(wrong));
      yes(bad.unhealthy === true && bad.note.includes("is not confirmed as") && (verb === "deploy" ? bad.ok : !bad.ok && bad.unsure === true), `${verb} with ${wrong.join(" ")} is held: ${JSON.stringify(bad)}`);
    }
  }
  const sick = await commandDeploy.rollback(request(fresh(), { command: { deploy: cmd.command.deploy, rollback: cmd.command.rollback, health: ["false"], serving: ["echo", B] } }, { env }));
  yes(!sick.ok && sick.unsure === true && sick.note.includes("is not confirmed as"), `a failing health command does not skip the read back of a rollback: ${JSON.stringify(sick)}`);
});
await leg("O20 a serving command in the policy file is read, not refused as an unknown key", async () => {
  const { productionPolicy } = await import(src("ship/targets.ts"));
  const dir = fresh();
  mkdirSync(join(dir, ".loki"), { recursive: true });
  const command = { deploy: ["true"], rollback: ["true"], serving: ["echo", "{commit}"] };
  writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ production: { targets: [{ name: "web", provider: "command", environments: ["preview"], command }] } }));
  eq((productionPolicy(dir).targets[0] as { command?: unknown }).command, command, "the block is kept");
});
await leg("O21 the target's address is asked for the build record as often as configured", async () => {
  const { servedBuild, hostTool } = await import(src("ship/adapters/host_cli.ts"));
  const { writeProvenance } = await import(src("ship/record.ts"));
  const dir = fresh();
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "index.html"), "app\n");
  yes(writeProvenance(dir, join(dir, "dist"), A, "c".repeat(40), "d".repeat(64), "run-1"), "a signed record was written");
  // its own process, because the read is a blocking child process: the first request finds no record, as a slow alias would
  const server = Bun.spawn([process.execPath, "-e", 'let n = 0; const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => ++n === 1 ? new Response("not yet", { status: 404 }) : new Response(Bun.file(process.env.DOC)) }); console.log(s.port);'],
    { env: { ...process.env, DOC: join(dir, "dist", ".well-known", "loki-provenance.json") }, stdout: "pipe" });
  const entry = process.argv[1]!;
  try {
    const port = new TextDecoder().decode((await server.stdout.getReader().read()).value).trim();
    process.argv[1] = src("cli.ts"); // the read runs the product's entry again, not this fixture
    const env = { ...process.env, LOKI_DEPLOY_HEALTH_ATTEMPTS: "3", LOKI_DEPLOY_HEALTH_INTERVAL: "0" };
    const ask = (commit: string) => servedBuild(request(dir, { url: { staging: `http://127.0.0.1:${port}` } }, { repoDir: dir, commit, env }), "static");
    const got = await ask(A);
    yes(!got.other && got.note.includes("serves the signed build record"), `a later read counts: ${JSON.stringify(got)}`);
    eq((await ask(B)).other, true, "another build's record is still refused");
    const cli = await hostTool.serving(request(dir, { url: { staging: `http://127.0.0.1:${port}` } }, { repoDir: dir, commit: B, env }));
    eq([cli.confirmed, cli.other, cli.commit ?? null], [false, true, null], "the cli target reads a record for another commit as another build");
  } finally {
    process.argv[1] = entry;
    server.kill();
  }
});
await leg("O11 the health command a target names runs after a deploy and after a rollback, and one that fails is said and holds the build", async () => {
  const env = { ...process.env, LOKI_DEPLOY_HEALTH_ATTEMPTS: "2", LOKI_DEPLOY_HEALTH_INTERVAL: "0" };
  const asked = join(T, "health-asked");
  const withHealth = (what: string) => request(fresh(), { command: { ...cmd.command, health: ["bash", "-c", `echo asked >> "${asked}"; ${what}`] } }, { env });
  const good = await commandDeploy.deploy(withHealth("exit 0"));
  yes(good.ok && !good.unhealthy && good.note.includes("the health command passed") && readFileSync(asked, "utf8") === "asked\n", `a passing health command is run once and said: ${JSON.stringify(good)}`);
  for (const verb of ["deploy", "rollback"] as const) {
    const bad = await commandDeploy[verb](withHealth(`echo "db is down with $SECRET_TOKEN" >&2; exit 7`));
    yes(bad.ok && bad.unhealthy === true && bad.note.includes("the health command ended with exit 7: db is down") && !bad.note.includes(SECRET), `${verb}: the build is there and not healthy: ${JSON.stringify(bad)}`);
  }
  eq(readFileSync(asked, "utf8"), "asked\n".repeat(5), "a failing health command is asked again as often as the health address is");
  const none = await commandDeploy.deploy(request(fresh(), { command: { deploy: cmd.command.deploy, rollback: cmd.command.rollback } }));
  yes(none.ok && !none.unhealthy, `no health command, no verdict: ${JSON.stringify(none)}`);
});

// ---------- gitops ----------
const bare = join(T, "config.git");
git(T, "init", "--quiet", "--bare", "-b", "main", bare);
const gspec = (extra: Record<string, unknown> = {}) => ({ name: "web", provider: "gitops", gitops: { repo: bare, path: "apps/web/{environment}", image: "registry.example.test/web:{commit}", port: 8080, namespace: "web-{environment}", host: "web.example.test", gateway: "main", ...extra } });
const remoteSnap = (): string => {
  try {
    return `${git(bare, "rev-list", "--count", "main")} ${git(bare, "rev-parse", "main^{tree}")}`;
  } catch {
    return "none";
  }
};
const fileOnMain = (p: string): string => git(bare, "show", `main:${p}`);

await leg("O3 the gitops target conforms against a bare repository on this machine", async () => {
  eq(await deployConformance(gitopsDeploy, request(fresh(), gspec()), { snapshot: remoteSnap }), [], "conformance");
});
await leg("O3b a repository address with a user name in it is compared as it is, not as it is printed", async () => {
  const bare3 = join(T, "config3.git"), home = join(T, "ssh-home"), ssh = join(T, "fake-ssh.sh");
  git(T, "init", "--quiet", "--bare", "-b", "main", bare3);
  mkdirSync(home, { recursive: true });
  writeFileSync(ssh, '#!/bin/sh\nshift\neval "$1"\n', { mode: 0o755 });
  writeFileSync(join(home, ".gitconfig"), `[user]\n\tname = Loki Test\n\temail = loki-test@example.invalid\n[core]\n\tsshCommand = ${ssh}\n[ssh]\n\tvariant = simple\n`);
  const done = await gitopsDeploy.deploy(request(fresh(), gspec({ repo: `ssh://git@example.invalid${bare3}` }), { env: { ...process.env, HOME: home } }));
  yes(done.ok && !done.note.includes("git@"), `the deploy is sent and the address is not repeated: ${JSON.stringify(done)}`);
});
await leg("O4 plan lists the files and the image change and commits nothing; the same deploy twice is one commit; rollback is a new commit", async () => {
  const bare2 = join(T, "config2.git");
  git(T, "init", "--quiet", "--bare", "-b", "main", bare2);
  const dir = fresh();
  const t = gspec({ repo: bare2 });
  const first = await gitopsDeploy.plan(request(dir, t));
  yes(first.ok && first.changes.includes("add apps/web/staging/deployment.yaml") && first.changes.includes("add apps/web/staging/httproute.yaml") && first.note.includes("Argo CD or Flux"), `plan lists the files: ${JSON.stringify(first)}`);
  yes(spawnSync("git", ["-C", bare2, "rev-parse", "--verify", "main"]).status !== 0, "plan pushed nothing");
  yes((await gitopsDeploy.deploy(request(dir, t))).ok, "deploy works");
  const count = (): string => git(bare2, "rev-list", "--count", "main");
  eq(count(), "1", "one commit after the first deploy");
  yes((await gitopsDeploy.deploy(request(dir, t))).ok, "deploy again works");
  eq(count(), "1", "the same deploy twice is one commit");
  const dep = JSON.parse(git(bare2, "show", "main:apps/web/staging/deployment.yaml")) as { metadata: { labels: Record<string, string>; namespace: string }; spec: { template: { spec: { containers: { image: string }[] } } } };
  yes(dep.metadata.labels["app.kubernetes.io/managed-by"] === "loki" && dep.metadata.labels["loki/commit"] === A && dep.metadata.labels["loki/environment"] === "staging" && dep.metadata.labels["loki/target"] === "web", "Loki's label, the target, the environment and the commit are there");
  yes(dep.metadata.namespace === "web-staging" && dep.spec.template.spec.containers[0]!.image === `registry.example.test/web:${A}`, "the image holds the commit and the namespace the environment");
  const next = await gitopsDeploy.plan(request(dir, t, { commit: B }));
  yes(next.changes.includes(`change the image from registry.example.test/web:${A} to registry.example.test/web:${B}`), `plan names the image change: ${JSON.stringify(next.changes)}`);
  yes((await gitopsDeploy.rollback(request(dir, t, { commit: B }))).ok, "rollback works");
  eq(count(), "2", "a rollback is a new commit");
  yes(git(bare2, "show", "main:apps/web/staging/deployment.yaml").includes(`web:${B}`), "the earlier image is back as the head");
});
await leg("O5 remove deletes only files that carry Loki's label, then commits", async () => {
  const bare3 = join(T, "config3.git");
  git(T, "init", "--quiet", "--bare", "-b", "main", bare3);
  const dir = fresh();
  const t = gspec({ repo: bare3 });
  yes((await gitopsDeploy.deploy(request(dir, t))).ok, "deploy works");
  const wc = join(dir, "gitops", "web.staging");
  writeFileSync(join(wc, "apps/web/staging/keep.yaml"), '{"kind":"ConfigMap","metadata":{"name":"theirs"}}\n');
  git(wc, "add", "--", "apps/web/staging/keep.yaml");
  git(wc, "commit", "--quiet", "-m", "the team adds a file of its own");
  git(wc, "push", "--quiet", "origin", "HEAD:main");
  const r = await gitopsDeploy.remove(request(dir, t));
  yes(r.ok, r.note);
  const left = git(bare3, "ls-tree", "-r", "--name-only", "main").split("\n");
  eq(left, ["apps/web/staging/keep.yaml"], "only the team's own file is left");
  const again = await gitopsDeploy.remove(request(dir, t));
  yes(again.ok && git(bare3, "rev-list", "--count", "main") === "3", `a second remove still answers and makes no commit: ${again.note}`);
});
await leg("O6 without a git identity it refuses in one sentence; with no address, health is unsupported; a cut push is unsure", async () => {
  const empty = join(T, "no-identity");
  mkdirSync(empty, { recursive: true });
  const bare4 = join(T, "config4.git");
  git(T, "init", "--quiet", "--bare", "-b", "main", bare4);
  const r = await gitopsDeploy.deploy(request(fresh(), gspec({ repo: bare4 }), { env: { ...process.env, HOME: empty } }));
  yes(!r.ok && r.note.startsWith("git has no name and email on this machine"), `refused: ${r.note}`);
  const h = await gitopsDeploy.health(request(fresh(), { ...gspec(), url: {} }));
  yes(h.unsupported && !h.ok, `no address: ${h.note}`);
  // a repository that takes the fetch and then cannot be reached for the push
  const dir = fresh();
  const t = gspec({ repo: bare4 });
  yes((await gitopsDeploy.deploy(request(dir, t))).ok, "first deploy works");
  const real = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  const shim = join(T, "git-shim");
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, "git"), `#!/usr/bin/env bash\ncase "$1" in push|ls-remote) echo "fatal: the remote end hung up unexpectedly" >&2; exit 128 ;; esac\nexec "${real}" "$@"\n`);
  spawnSync("chmod", ["755", join(shim, "git")]);
  const cut = await gitopsDeploy.deploy(request(dir, t, { commit: B, env: { ...process.env, PATH: `${shim}:${process.env["PATH"]}` } }));
  yes(!cut.ok && cut.unsure === true && cut.note.includes("does not know whether commit"), `a cut push answers unsure: ${JSON.stringify(cut)}`);
});
/** A bare configuration repository whose first commit the team made. */
const teamRepo = (name: string, make: (dir: string) => void): string => {
  const at = join(T, `${name}.git`), seed = join(T, `${name}-seed`);
  git(T, "init", "--quiet", "--bare", "-b", "main", at);
  git(T, "clone", "--quiet", at, seed);
  make(seed);
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "the team's own");
  git(seed, "push", "--quiet", "origin", "HEAD:main");
  return at;
};
await leg("O12 a file of the team's own at a path Loki would write is never replaced: plan and deploy refuse and name it", async () => {
  const theirs = '{"kind":"Deployment","metadata":{"name":"theirs"}}\n';
  const at = teamRepo("theirs", (d) => { mkdirSync(join(d, "apps/web/staging"), { recursive: true }); writeFileSync(join(d, "apps/web/staging/deployment.yaml"), theirs); });
  const t = gspec({ repo: at });
  for (const verb of ["plan", "deploy", "rollback"] as const) {
    const r = await gitopsDeploy[verb](request(fresh(), t));
    yes(!r.ok && r.note.includes("apps/web/staging/deployment.yaml") && r.note.includes("Loki did not write"), `${verb} refuses and names the file: ${JSON.stringify(r)}`);
  }
  eq([git(at, "rev-list", "--count", "main"), git(at, "show", "main:apps/web/staging/deployment.yaml")], ["1", theirs.trim()], "the team's file is as it was");
});
await leg("O13 files git would not take are said, never read as there: a folder in .gitignore, and a folder that is a link out of the repository", async () => {
  const ignored = teamRepo("ignored", (d) => writeFileSync(join(d, ".gitignore"), "apps/\n"));
  const outside = join(T, "outside");
  mkdirSync(outside, { recursive: true });
  const linked = teamRepo("linked", (d) => symlinkSync(outside, join(d, "apps")));
  for (const [at, why] of [[ignored, "git ignores"], [linked, "is a link"]] as const) {
    for (const verb of ["plan", "deploy", "rollback"] as const) {
      const r = await gitopsDeploy[verb](request(fresh(), gspec({ repo: at })));
      yes(!r.ok && r.note.includes(why) && !r.note.includes("already hold"), `${verb}: ${JSON.stringify(r)}`);
    }
    eq(git(at, "rev-list", "--count", "main"), "1", "nothing was committed");
  }
  eq(readdirSync(outside), [], "nothing was written outside the working copy");
});
await leg("O14 two environments of one target moved at once both arrive, and a plan beside a deploy disturbs nothing", async () => {
  const at = teamRepo("both", (d) => writeFileSync(join(d, "README"), "x\n"));
  const t = gspec({ repo: at });
  for (let i = 0; i < 4; i++) {
    const commit = String(i).repeat(40), dir = join(T, "both-record");
    mkdirSync(dir, { recursive: true });
    const got = await Promise.all([...["preview", "staging", "production"].map((environment) => gitopsDeploy.deploy(request(dir, t, { environment, commit }))), gitopsDeploy.plan(request(dir, t, { commit: B }))]);
    yes(got.every((g) => g.ok), `all said they worked: ${JSON.stringify(got.map((g) => g.note))}`);
    for (const e of ["preview", "staging", "production"]) yes(git(at, "show", `main:apps/web/${e}/deployment.yaml`).includes(`web:${commit}`), `round ${i}: what was said to be pushed for ${e} is there`);
    yes(readdirSync(join(dir, "gitops")).every((n) => !n.includes("plan")), `a plan leaves no folder: ${readdirSync(join(dir, "gitops")).join(", ")}`);
  }
});
await leg("O16 concurrent first writes to an empty branch preserve each environment", async () => {
  const at = join(T, "first.git"), dir = fresh();
  git(T, "init", "--quiet", "--bare", "-b", "main", at);
  const t = gspec({ repo: at }), names = ["preview", "staging", "production"];
  const got = await Promise.all(names.map(environment => gitopsDeploy.deploy(request(dir, t, { environment }))));
  yes(got.every(g => g.ok && g.unseen), JSON.stringify(got));
  for (const name of names) yes(git(at, "show", `main:apps/web/${name}/deployment.yaml`).includes(A), name);
});
await leg("O17 a missing commit ID cannot delete a branch and only one exact remote ref can confirm a cut push", async () => {
  const real = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  const unexpected: string[] = [];
  for (const mode of ["missing", "zero", "short", "old", "empty", "wrong-ref", "duplicate", "received"]) {
    const at = teamRepo("ack-" + mode, d => writeFileSync(join(d, "README"), "initial\n"));
    const before = git(at, "rev-parse", "main"), dir = fresh(), shim = join(dir, "git"), tries = join(dir, "tries");
    // Never forward an invalid refspec, even to this throwaway repository.
    writeFileSync(shim, `#!/usr/bin/env bash
mode=${mode}
if [ "$*" = "rev-parse HEAD" ]; then
  case "$mode" in missing) exit 1 ;; zero) printf '%040d\\n' 0; exit 0 ;; short) echo 1234567; exit 0 ;; esac
fi
if [ "$1" = push ]; then
  echo attempt >> "${tries}"
  if [ "$mode" = received ]; then "${real}" "$@" >/dev/null || exit 2; fi
  exit 1
fi
if [ "$1" = ls-remote ] && [ -f "${tries}" ]; then
  sha=$("${real}" rev-parse HEAD)
  case "$mode" in
    empty) exit 0 ;;
    wrong-ref) printf '%s\\trefs/heads/other\\n' "$sha"; exit 0 ;;
    duplicate) printf '%s\\trefs/heads/main\\n' "$sha" "$sha"; exit 0 ;;
  esac
fi
exec "${real}" "$@"
`, { mode: 0o755 });
    const result = await gitopsDeploy.deploy(request(dir, gspec({ repo: at }), { env: { ...process.env, PATH: `${dir}:${process.env["PATH"]}` } }));
    const count = existsSync(tries) ? readFileSync(tries, "utf8").trim().split("\n").length : 0;
    if (mode === "received") {
      if (!result.ok || !result.unseen || count !== 1 || !git(at, "show", "main:apps/web/staging/deployment.yaml").includes(A)) unexpected.push(mode);
    } else {
      const attempted = !["missing", "zero", "short"].includes(mode);
      if (result.ok || !!result.unsure !== attempted || count !== Number(attempted) || git(at, "rev-parse", "main") !== before) unexpected.push(mode);
    }
  }
  eq(unexpected, [], "push outcomes");
});
await leg("O18 a competing writer to the same GitOps path is never overwritten by retry", async () => {
  const at = teamRepo("collision", d => writeFileSync(join(d, "README"), "initial\n"));
  const seed = join(T, "collision-seed"), path = "apps/web/staging", dir = fresh();
  mkdirSync(join(seed, path), { recursive: true });
  writeFileSync(join(seed, path, "deployment.yaml"), '{"metadata":{"labels":{"app.kubernetes.io/managed-by":"loki"}}}\n');
  git(seed, "add", "--", path);
  git(seed, "commit", "--quiet", "-m", "competing rollout");
  const real = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(dir, "git"), `#!/usr/bin/env bash
if [ "$1" = push ] && [ ! -e "${dir}/moved" ]; then
  "${real}" -C "${seed}" push --quiet origin HEAD:main || exit 2
  touch "${dir}/moved"
fi
exec "${real}" "$@"
`, { mode: 0o755 });
  const result = await gitopsDeploy.rollback(request(dir, gspec({ repo: at }), { env: { ...process.env, PATH: `${dir}:${process.env["PATH"]}` } }));
  yes(!result.ok && result.unsure && existsSync(join(dir, "moved")), JSON.stringify(result));
  eq(git(at, "rev-parse", "main"), git(seed, "rev-parse", "HEAD"), "the competing writer still owns this path");
});
await leg("GitOps retries a rejected push only while the original invocation is authorized", async () => {
  const real = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  // The final branch read can outlive the queue approval. Refusal here
  // precedes both the signed intent and the first provider write.
  {
    const at = teamRepo("gitops-post-read", d => writeFileSync(join(d, "README"), "initial\n"));
    const before = git(at, "rev-parse", "main"), dir = fresh();
    const read = join(dir, "branch-read"), sent = join(dir, "sent");
    writeFileSync(join(dir, "git"), [
      "#!/usr/bin/env bash",
      'if [ "$1" = ls-remote ] && [ "$2" = --refs ] && [ "$4" = refs/heads/main ]; then touch "' + read + '"; fi',
      'if [ "$1" = push ]; then touch "' + sent + '"; exit 1; fi',
      'exec "' + real + '" "$@"',
      "",
    ].join("\n"), { mode: 0o755 });
    let intent = 0, withdrawn = false;
    const result = await gitopsDeploy.deploy(request(dir, gspec({ repo: at }), {
      env: { ...process.env, PATH: dir + ":" + process.env["PATH"] },
      gitopsPush: {
        refresh: async () => { withdrawn = existsSync(read); return !withdrawn; },
        current: () => { intent++; return true; },
      },
    }));
    eq([result.ok, withdrawn, intent, existsSync(sent), git(at, "rev-parse", "main")],
      [false, true, 0, false, before], "withdrawal during the final branch read blocks dispatch");
  }
  for (const mode of ["deny-current", "deny-refresh", "allow"]) {
    const name = "gitops-retry-" + mode;
    const at = teamRepo(name, d => writeFileSync(join(d, "README"), "initial\n"));
    const dir = fresh(), sent = join(dir, "sent"), seed = join(T, name + "-seed");
    const originalBase = git(at, "rev-parse", "main");
    writeFileSync(join(seed, "README"), "unrelated update\n");
    git(seed, "add", "README");
    git(seed, "commit", "--quiet", "-m", "unrelated update");
    const movedBase = git(seed, "rev-parse", "HEAD");
    writeFileSync(join(dir, "git"), [
      "#!/usr/bin/env bash",
      'if [ "$1" = push ]; then',
      '  update="${!#}"',
      '  if [ ! -f "' + sent + '" ]; then',
      '    printf "%s\\n" "$update" > "' + sent + '"',
      '    "' + real + '" -C "' + seed + '" push --quiet origin HEAD:main || exit 2',
      '    printf "!\\t%s\\t[rejected] (fetch first)\\n" "$update"',
      "    exit 1",
      "  fi",
      '  printf "%s\\n" "$update" >> "' + sent + '"',
      "fi",
      'exec "' + real + '" "$@"',
      "",
    ].join("\n"), { mode: 0o755 });
    const checks: { candidate: string | null; base: string }[] = [];
    let refreshes = 0;
    const invocation = request(dir, gspec({ repo: at }), {
      env: { ...process.env, PATH: dir + ":" + process.env["PATH"] },
      gitopsPush: {
        refresh: async () => ++refreshes === 1 || mode !== "deny-refresh",
        current: (candidate: string | null, base: string) => {
          checks.push({ candidate, base });
          return checks.length === 1 || mode !== "deny-current";
        },
      },
    });
    const result = await gitopsDeploy.deploy(invocation);
    const pushed = readFileSync(sent, "utf8").trim().split("\n");
    const attempt = pushed[0]!.split(":")[0]!;
    eq([pushed[0], checks[0]?.candidate, checks[0]?.base, refreshes],
      [attempt + ":refs/heads/main", attempt, originalBase, 2], "first push uses the original base and retry refreshes its authority");
    if (mode === "deny-refresh") eq(checks.length, 1, "remote refusal does not reach the local gate");
    else {
      eq([checks.length, checks[1]?.base], [2, movedBase], "the same invocation checks its rebuilt candidate and new base");
      yes(checks[1]?.candidate && checks[1].candidate !== attempt, "the rebuilt configuration is a distinct candidate");
    }
    if (mode === "allow") {
      const confirmed = git(at, "rev-parse", "main");
      eq([result.ref, result.ok, result.unseen, result.configuration_commit, result.configuration_attempt, pushed],
        [invocation.id, true, true, confirmed, undefined, [attempt + ":refs/heads/main", confirmed + ":refs/heads/main"]],
        "the same invocation confirms only the rebuilt configuration, still unseen by the controller");
      eq(git(at, "rev-parse", "main^"), movedBase, "the unrelated commit is preserved");
    } else {
      eq([result.ok, result.unsure, result.configuration_attempt, result.configuration_commit, pushed.length, git(at, "rev-parse", "main")],
        [false, true, attempt, undefined, 1, movedBase], "a refused retry retains the original attempt and sends nothing again");
    }
  }

  const empty = join(T, "gitops-empty-retry.git"), dir = fresh(), sent = join(dir, "sent");
  git(T, "init", "--quiet", "--bare", "-b", "main", empty);
  writeFileSync(join(dir, "git"), [
    "#!/usr/bin/env bash",
    'if [ "$1" = push ]; then printf "%s\\n" "${!#}" >> "' + sent + '"; fi',
    'exec "' + real + '" "$@"',
    "",
  ].join("\n"), { mode: 0o755 });
  const env = { ...process.env, PATH: dir + ":" + process.env["PATH"] };
  const candidates: { candidate: string | null; base: string }[] = [];
  const denied = await gitopsDeploy.deploy(request(dir, gspec({ repo: empty }), {
    env, gitopsPush: { current: (candidate: string | null, base: string) => { candidates.push({ candidate, base }); return false; } },
  }));
  eq([denied.ok, !!denied.unsure, denied.configuration_commit, existsSync(sent), git(empty, "for-each-ref", "refs/heads/main")],
    [false, false, undefined, false, ""], "denying the first candidate leaves main absent");
  const created = await gitopsDeploy.deploy(request(dir, gspec({ repo: empty }), {
    id: "dep-2", commit: B, env,
    gitopsPush: { current: (candidate: string | null, base: string) => { candidates.push({ candidate, base }); return true; } },
  }));
  const root = git(empty, "rev-parse", "main");
  eq([created.ok, created.ref, created.unseen, created.configuration_commit, created.configuration_attempt],
    [true, "dep-2", true, root, undefined], "the fresh authorized invocation confirms its new configuration only");
  eq([candidates.length, candidates[0]?.base, candidates[1], git(empty, "rev-list", "--parents", "main"), readFileSync(sent, "utf8").trim()],
    [2, "", { candidate: root, base: "" }, root, root + ":refs/heads/main"], "one root was pushed against the still-absent branch");
  yes(candidates[0]?.candidate && candidates[0].candidate !== root &&
    git(empty, "show", "main:apps/web/staging/deployment.yaml").includes(B), "the discarded candidate did not become an ancestor");
});
await leg("GitOps refuses a push URL different from the pinned fetch repository", async () => {
  const at = teamRepo("gitops-pinned-fetch", d => writeFileSync(join(d, "README"), "configured source\n"));
  const wrong = teamRepo("gitops-foreign-push", d => writeFileSync(join(d, "README"), "different repository\n"));
  const original = git(at, "rev-parse", "main"), foreign = git(wrong, "rev-parse", "main");
  const dir = fresh(), wc = join(dir, "gitops", "web.staging"), sent = join(dir, "sent");
  mkdirSync(join(dir, "gitops"), { recursive: true });
  git(dir, "clone", "--quiet", at, wc);
  git(wc, "remote", "set-url", "--push", "origin", wrong);
  const real = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(dir, "git"), [
    "#!/usr/bin/env bash",
    'if [ "$1" = push ]; then',
    '  touch "' + sent + '"',
    "  exit 1",
    "fi",
    'exec "' + real + '" "$@"',
    "",
  ].join("\n"), { mode: 0o755 });
  const refused = await gitopsDeploy.deploy(request(dir, gspec({ repo: at }), {
    env: { ...process.env, PATH: dir + ":" + process.env["PATH"] }, gitopsPush: { current: () => true },
  }));
  eq([refused.ok, !!refused.unsure, refused.configuration_attempt, refused.configuration_commit, existsSync(sent)],
    [false, false, undefined, undefined, false], "foreign push URL refuses before any push is submitted");
  eq([git(at, "rev-parse", "main"), git(wrong, "rev-parse", "main")], [original, foreign], "both destinations are unchanged");

  const relative = fresh(), source = join(relative, "app"), config = join(relative, "config.git"), records = fresh();
  mkdirSync(source);
  git(relative, "init", "--quiet", "--bare", "-b", "main", config);
  const local = gspec({ repo: "../config.git" });
  const open = request(records, local, { repoDir: source });
  const plan = await gitopsDeploy.plan(open);
  yes(plan.ok && plan.changes.length > 0, "plan resolves the relative configuration against the application checkout");
  const installed = await gitopsDeploy.deploy(open);
  const ready = git(config, "rev-parse", "main"), witness = join(relative, "witness");
  eq([installed.ok, installed.unseen, installed.configuration_commit], [true, true, ready],
    "relative destination receives the exact requested configuration");
  git(relative, "clone", "--quiet", config, witness);
  writeFileSync(join(witness, "README"), "remote advanced\n");
  git(witness, "add", "README");
  git(witness, "commit", "--quiet", "-m", "unrelated move");
  const moved = git(witness, "rev-parse", "HEAD");

  const noops: { candidate: string | null; base: string }[] = [];
  const blocked = await gitopsDeploy.deploy(request(records, local, { repoDir: source, gitopsPush: {
    current: (candidate: string | null, base: string) => { noops.push({ candidate, base }); return false; },
  } }));
  eq([blocked.ok, blocked.unsure, blocked.configuration_commit, git(config, "rev-parse", "main"), noops],
    [false, true, undefined, ready, [{ candidate: null, base: ready }]], "existing desired files do not bypass the no-op authorization");
  const stale = await gitopsDeploy.deploy(request(records, local, { repoDir: source, gitopsPush: {
    refresh: async () => { git(witness, "push", "--quiet", "origin", "HEAD:main"); return true; },
    current: () => true,
  } }));
  eq([stale.ok, stale.unsure, stale.configuration_commit, git(config, "rev-parse", "main")],
    [false, true, undefined, moved], "a moved branch cannot confirm the stale fetched no-op");
  const stable = await gitopsDeploy.deploy(request(records, local, { repoDir: source, gitopsPush: { current: () => true } }));
  eq([stable.ok, stable.unseen, stable.configuration_commit, git(config, "rev-parse", "main")],
    [true, true, moved, moved], "fresh no-op recognizes the exact current configuration without writing a new commit");
});
await leg("O15 the name and email git has for the app's own repository are enough, and a plan says when there is none", async () => {
  const empty = join(T, "no-identity"), repo = join(T, "own-identity");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet", "-b", "main");
  const env = { ...process.env, HOME: empty };
  const at = teamRepo("who", (d) => writeFileSync(join(d, "README"), "x\n"));
  const none = await gitopsDeploy.plan(request(fresh(), gspec({ repo: at }), { env, repoDir: repo }));
  yes(none.ok && none.changes.length > 0 && none.note.includes("git has no name and email on this machine"), `the plan says a deploy could not commit: ${JSON.stringify(none)}`);
  git(repo, "config", "user.name", "App Person");
  git(repo, "config", "user.email", "app@example.invalid");
  const r = await gitopsDeploy.deploy(request(fresh(), gspec({ repo: at }), { env, repoDir: repo }));
  yes(r.ok, r.note);
  eq(git(at, "log", "-1", "--format=%an %ae", "main"), "App Person app@example.invalid", "committed as the app repository's own person");
});

// ---------- local ----------
const free = (): number => {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const p = s.port as number;
  s.stop(true);
  return p;
};
const app = join(T, "app");
mkdirSync(app, { recursive: true });
git(app, "init", "--quiet", "-b", "main");
writeFileSync(join(app, "server.js"), 'Bun.serve({ port: Number(process.env.PORT), hostname: "127.0.0.1", fetch: () => new Response(process.env.SECRET_TOKEN ? "up" : "no token") });\n');
git(app, "add", "--", "server.js");
git(app, "commit", "--quiet", "-m", "one");
const one = git(app, "rev-parse", "HEAD");
writeFileSync(join(app, "server.js"), 'Bun.serve({ port: Number(process.env.PORT), hostname: "127.0.0.1", fetch: () => new Response("up two") });\n');
git(app, "add", "--", "server.js");
git(app, "commit", "--quiet", "-m", "two");
const two = git(app, "rev-parse", "HEAD");
const port = free();
const lspec = { name: "web", provider: "local", health_path: "/", local: { start: [process.execPath, "server.js"], port } };
const recorded: number[] = [];
const keptPid = (dir: string): number | null => {
  try {
    return (JSON.parse(readFileSync(join(dir, "local", "web.staging.json"), "utf8")) as { pid: number }).pid;
  } catch {
    return null;
  }
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const lsnap = (dir: string) => (): string => {
  const rec = existsSync(join(dir, "local", "web.staging.json")) ? JSON.parse(readFileSync(join(dir, "local", "web.staging.json"), "utf8")) : null;
  const folder = join(dir, "local", "web.staging");
  return JSON.stringify({ commit: rec?.commit ?? null, port: rec?.port ?? null, files: existsSync(folder) ? readdirSync(folder) : [] });
};
const waitUp = async (url: string): Promise<string> => {
  for (let i = 0; i < 200; i++) {
    try {
      return await (await fetch(url)).text();
    } catch {
      await new Promise((d) => setTimeout(d, 50));
    }
  }
  throw new Error(`nothing answered at ${url}`);
};

try {
  await leg("O7 the local target conforms, with a tiny HTTP server as the app", async () => {
    const dir = fresh();
    const r = request(dir, lspec, { repoDir: app, commit: one });
    const got = await deployConformance(localDeploy, r, { snapshot: lsnap(dir) });
    const pid = keptPid(dir);
    if (pid) recorded.push(pid);
    eq(got, [], "conformance");
  });
  await leg("O8 deploy starts the app on the port, health reads it, a new commit stops only the recorded process, and the note says the link is for this machine", async () => {
    const dir = fresh();
    const d1 = await localDeploy.deploy(request(dir, lspec, { repoDir: app, commit: one }));
    const p1 = keptPid(dir)!;
    recorded.push(p1);
    yes(d1.ok && d1.url === `http://127.0.0.1:${port}` && d1.note.includes("works on this machine only"), `deploy: ${JSON.stringify(d1)}`);
    eq(await waitUp(`http://127.0.0.1:${port}/`), "up", "the first commit answers, with the deploy step's value set");
    const pl = await localDeploy.plan(request(dir, lspec, { repoDir: app, commit: two }));
    yes(pl.changes[0]!.startsWith(`stop ${one.slice(0, 12)}`) && pl.changes[1]!.startsWith(`start ${two.slice(0, 12)}`), `plan says what stops and starts: ${JSON.stringify(pl.changes)}`);
    const d2 = await localDeploy.deploy(request(dir, lspec, { repoDir: app, commit: two }));
    const p2 = keptPid(dir)!;
    recorded.push(p2);
    yes(d2.ok && p2 !== p1 && !alive(p1), "the recorded process was stopped and a new one started");
    eq(await waitUp(`http://127.0.0.1:${port}/`), "up two", "the second commit answers");
    const read = await localDeploy.health(request(dir, lspec, { repoDir: app, commit: two }));
    yes(read.ok && read.note.includes("not confirmed") && d1.note.includes("not confirmed"), `health reads the address and claims no more: ${read.note}`);
    const other = await localDeploy.health(request(dir, lspec, { repoDir: app, commit: one }));
    yes(!other.ok && other.unhealthy === true && other.note.includes(two.slice(0, 12)), `another build is running than the one asked about: ${other.note}`);
    const back = await localDeploy.rollback(request(dir, lspec, { repoDir: app, commit: one }));
    recorded.push(keptPid(dir)!);
    yes(back.ok && existsSync(join(dir, "local", "web.staging", one.slice(0, 12))), "rollback is a deploy of the earlier commit");
    const last = keptPid(dir)!;
    const gone = await localDeploy.remove(request(dir, lspec, { repoDir: app }));
    yes(gone.ok && !alive(last) && !existsSync(join(dir, "local", "web.staging")) && !existsSync(join(dir, "local", "web.staging.json")), `remove stops the process and removes the folder and record: ${gone.note}`);
  });
  await leg("O9 a recorded PID that is no longer the process Loki started is left alone", async () => {
    const dir = fresh();
    const other = Bun.spawn(["sleep", "30"]);
    recorded.push(other.pid);
    mkdirSync(join(dir, "local"), { recursive: true });
    writeFileSync(join(dir, "local", "web.staging.json"), JSON.stringify({ pid: other.pid, commit: one, port, started_at: "x", proc_start: "Mon Jan  1 00:00:00 2001" }));
    const r = await localDeploy.deploy(request(dir, lspec, { repoDir: app, commit: two }));
    recorded.push(keptPid(dir)!);
    yes(r.ok && alive(other.pid), "the unrelated process still runs");
    await localDeploy.remove(request(dir, lspec, { repoDir: app }));
    other.kill();
  });
  await leg("O10 a port another program answers on is refused and that program is left alone; a start command that is not there is said in words", async () => {
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("theirs") });
    try {
      const r = await localDeploy.deploy(request(fresh(), { ...lspec, local: { ...lspec.local, port: other.port } }, { repoDir: app, commit: one }));
      yes(!r.ok && r.note.includes(`something else already answers on port ${other.port}`), `a taken port: ${JSON.stringify(r)}`);
      eq(await (await fetch(`http://127.0.0.1:${other.port}/`)).text(), "theirs", "the other program still answers");
    } finally {
      other.stop(true);
    }
    const gone = await localDeploy.deploy(request(fresh(), { ...lspec, local: { start: ["loki-no-such-program"], port: free() } }, { repoDir: app, commit: one }));
    yes(!gone.ok && gone.note.length > 0, `a missing program: ${JSON.stringify(gone)}`);
  });
  await leg("O22 serving reads our process under sh -c, another listener, nothing listening and no lsof; a serving command is read only when it prints a commit", async () => {
    const dir = fresh(), own = free();
    const spec = { ...lspec, local: { start: ["sh", "-c", `"${process.execPath}" server.js; true`], port: own } };
    const asked = (d: string, s: typeof spec, commit: string) => localDeploy.serving(request(d, s, { repoDir: app, commit }));
    yes((await localDeploy.deploy(request(dir, spec, { repoDir: app, commit: one }))).ok, "started");
    recorded.push(keptPid(dir)!);
    await waitUp(`http://127.0.0.1:${own}/`);
    const mine = await asked(dir, spec, one);
    eq([mine?.confirmed, mine?.commit], [true, one], `a child of the started shell is ours: ${mine?.note}`);
    const stale = await asked(dir, spec, two);
    eq([stale?.confirmed, stale?.commit], [false, one], `another commit is what runs: ${stale?.note}`);
    // lsof is not on this PATH; ps still is. A process of its own, because Bun 1.3 finds a program on the PATH it was started with.
    const bin = fresh();
    symlinkSync(Bun.which("ps")!, join(bin, "ps"));
    const read = `await import(${JSON.stringify(src("ship/adapters/index.ts"))});
const { localDeploy } = await import(${JSON.stringify(src("ship/adapters/local.ts"))});
console.log(JSON.stringify(await localDeploy.serving(JSON.parse(process.env.ASK))));`;
    const blind = spawnSync(process.execPath, ["-e", read], { encoding: "utf8", env: { ...process.env, PATH: bin, ASK: JSON.stringify(request(dir, spec, { repoDir: app, commit: one })) } });
    eq([blind.status, blind.stdout.trim()], [0, "null"], `without lsof it cannot tell: ${blind.stderr}`);
    const idle = fresh(), quiet = { ...lspec, local: { start: ["sleep", "30"], port: free() } };
    yes((await localDeploy.deploy(request(idle, quiet, { repoDir: app, commit: one }))).ok, "started a process that listens nowhere");
    recorded.push(keptPid(idle)!);
    const none = await asked(idle, quiet, one);
    yes(none?.confirmed === false && none.other === undefined && none.note.includes("nothing listens"), `nothing listening: ${JSON.stringify(none)}`);
    const other = Bun.serve({ hostname: "127.0.0.1", port: quiet.local.port, fetch: () => new Response("theirs") });
    try {
      const theirs = await asked(idle, quiet, one);
      yes(theirs?.confirmed === false && theirs.note.includes("cannot trace"), `another process on the port: ${JSON.stringify(theirs)}`);
    } finally {
      other.stop(true);
    }
    const printed = async (serving: string[]) => {
      const got = await commandDeploy.serving(request(fresh(), { command: { deploy: ["true"], rollback: ["true"], serving } }));
      return [got?.confirmed, got?.commit ?? null];
    };
    eq([await printed(["echo", "{commit}"]), await printed(["echo", B]), await printed(["echo", "junk"]), await printed(["false"])],
      [[true, A], [false, B], [false, null], [false, null]], "right, another, junk, non-zero exit");
  });
  await leg("O23 automatic recovery runs no rollback when the local record or the serving command is not the build it was to replace", async () => {
    const dir = fresh(), spec = { ...lspec, local: { ...lspec.local, port: free() } };
    yes((await localDeploy.deploy(request(dir, spec, { repoDir: app, commit: two }))).ok, "installed");
    const pid = keptPid(dir)!;
    recorded.push(pid);
    for (const expected of [{ commit: one, deploy: "dep-1" }, { commit: two, deploy: "dep-0" }]) {
      const got = await localDeploy.rollback(request(dir, spec, { repoDir: app, commit: one, recovery: true, expectedDeployment: expected }));
      recorded.push(keptPid(dir)!);
      yes(!got.ok && got.note.includes("automatic recovery did not run") && keptPid(dir) === pid && alive(pid), `the record differs: ${JSON.stringify(got)}`);
    }
    const mark = join(fresh(), "rolled-back");
    const back = (serving: string[]) => commandDeploy.rollback(request(fresh(), { command: { deploy: ["true"], rollback: ["touch", mark], serving } },
      { recovery: true, expectedDeployment: { commit: B, deploy: "dep-0" }, env: { ...process.env, LOKI_DEPLOY_HEALTH_ATTEMPTS: "1", LOKI_DEPLOY_HEALTH_INTERVAL: "0" } }));
    const third = await back(["echo", "c".repeat(40)]);
    yes(!third.ok && third.note.includes("automatic recovery did not run") && !existsSync(mark), `a third commit serves: ${JSON.stringify(third)}`);
    await back(["echo", B]);
    yes(existsSync(mark), "the rollback command runs when the build to replace is what serves");
  });
} finally {
  for (const pid of recorded) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
}

console.log(lines.join("\n"));
process.exit(lines.some((l) => l.startsWith("FAIL")) ? 1 : 0);
