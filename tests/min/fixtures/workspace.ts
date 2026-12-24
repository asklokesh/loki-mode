// Workspaces in TypeScript (loki-ts/src/workspace): inferred ordering, the clone of a member with no checkout, the deploy of a finished workspace goal
// (loki-ts/src/ship/front.ts), the workspace check on the final trees, the status of an older version's run, the infer output, the loki.yaml keys, the CLI.
// Driven by tests/min/workspace.sh (it makes the repos and the fake gh). Prints PASS: / FAIL: / INFO: lines.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const T = process.env["T"]!, ROOT = process.env["ROOT"]!;
// a fixture that never ends is a failure of this test, not a hang of the suite
setTimeout(() => { console.log("FAIL: the workspace fixture did not finish in 150 s "); process.exit(1); }, 150_000).unref();
const W = (n: string): Promise<any> => import(join(ROOT, "loki-ts/src/workspace", n));
const ws = await W("config.ts"), cli = await W("index.ts");
const integ: any = await import(join(ROOT, "loki-ts/src/plan/integrate.ts")), epic: any = await import(join(ROOT, "loki-ts/src/commands/issues_epic.ts"));
const chk = (desc: string, cond: boolean, detail: unknown = ""): void => { console.log(`${cond ? "PASS" : "FAIL"}: ${desc}${cond ? "" : ` (${JSON.stringify(detail)})`}`); };
const lines = (): { say: (s: string) => void; text: () => string } => { const l: string[] = []; return { say: (s) => { l.push(s); }, text: () => `${l.join("\n")}\n` }; };

const R = join(T, "repos");
const repo = (n: string) => ({ repo: `acme/${n}`, path: join(R, n) });
const cfg = (names: string[], extra: Record<string, unknown> = {}) => ({ workspaces: { shop: { repos: names.map(repo), ...extra } } });
const load = (c: object): any => { const l = ws.loadWorkspaces(c); return l.workspaces; };

const w3 = load(cfg(["api", "web", "docs"]));

// golden: the infer output
let inf: string;
{ const o = lines(); const rc = await cli.infer("shop", w3, o.say); inf = o.text();
  chk("infer prints web after api with manifest evidence", rc === 0 && inf.includes("acme/web") && inf.includes("acme/api") && inf.includes("manifest dependency"), inf); }
console.log(`INFER_BEGIN\n${inf}INFER_END`);

// the workspace's own check on the final trees (plan/integrate.ts runWorkspaceCheck)
{
  const ran: [string, string][] = [];
  const run = async (dir: string, cmd: string): Promise<any> => { ran.push([dir, cmd]); return { exitCode: 0, stdout: "", stderr: "" }; };
  chk("runWorkspaceCheck is null when the workspace names no command", (await integ.runWorkspaceCheck({}, { "acme/api": T }, run)) === null && ran.length === 0, ran);
  const odd = join(T, "o'dd"); mkdirSync(odd, { recursive: true });
  const r = await integ.runWorkspaceCheck({ integration: { command: "true" } }, { "acme/api": T, "acme/web": odd }, run);
  const sent = ran[0]?.[1] ?? "";
  chk("runWorkspaceCheck runs in the first tree and exports one LOKI_WS_DIR per tree, quoted", ran.length === 1 && ran[0]![0] === T && sent.includes(`export LOKI_WS_DIR_ACME_API='${T}';`) && sent.includes(`export LOKI_WS_DIR_ACME_WEB='${odd.replace(/'/g, `'\\''`)}';`), ran);
  chk("runWorkspaceCheck returns the bare command", r.cmd === "true", r);
}
// the workspace check is one more command row of the closing check, pushed before the label is decided, so it can only take it down
{
  const src = readFileSync(join(ROOT, "loki-ts/src/plan/integrate.ts"), "utf8"), row = src.indexOf('commands.push({ order: "workspace"');
  chk("closeOnFinal adds the workspace check's exit before it decides the label", row > 0 && row < src.indexOf("const all = rows.length > 0"), row);
}
// every name commands/issues_run.ts imports from commands/issues_epic.ts still resolves there
{
  const names = /import \{([^}]*)\} from "\.\/issues_epic\.ts"/.exec(readFileSync(join(ROOT, "loki-ts/src/commands/issues_run.ts"), "utf8"))?.[1]?.split(",").map((x) => x.trim()).filter((x) => x && !x.startsWith("type ")) ?? [];
  const values = names.filter((n) => !["Decomposition", "Slice", "SliceResult", "EpicProgress", "CombinedSummary", "DecomposeOutcome"].includes(n));
  chk("issues_epic.ts still exports what issues_run.ts imports", values.length > 0 && values.every((n) => n in epic), values.filter((n) => !(n in epic)));
}
// schema
{
  const sch = ws.loadSchema();
  chk("schema accepts affected: true", ws.validate({ workspaces: { shop: { repos: [], affected: true } } }, sch).length === 0);
  const errs = ws.validate({ workspaces: { shop: { repos: [], afected: true } } }, sch);
  chk("schema rejects a misspelled key and names it", errs.length > 0 && JSON.stringify(errs).includes("afected"), errs);
}

// CLI
const capture = async (fn: () => Promise<number>): Promise<{ rc: number; out: string }> => {
  const o = process.stdout.write.bind(process.stdout); let out = "";
  const e = process.stderr.write.bind(process.stderr), take = (s: string): boolean => { out += s; return true; };
  Object.assign(process.stdout, { write: take }); Object.assign(process.stderr, { write: take });
  try { return { rc: await fn(), out }; } finally { Object.assign(process.stdout, { write: o }); Object.assign(process.stderr, { write: e }); }
};
const cwd = join(T, "cliwd"); mkdirSync(cwd); process.chdir(cwd);
{ const r = await capture(() => cli.runWorkspaceCli(["run", "shop"], w3)); chk("CLI run without a goal exits 2", r.rc === 2, r.rc); }
// the cost limit a person set holds for a workspace goal: one that cannot be read stops it before anything is asked or started
{
  const at = join(T, "capped");
  mkdirSync(join(at, "web"), { recursive: true });
  for (const d of [at, join(at, "web")]) Bun.spawnSync(["git", "init", "-q", d]);
  writeFileSync(join(at, "loki.yaml"), `workspaces:\n  shop:\n    repos:\n      - repo: acme/api\n        path: ${at}\n      - repo: acme/web\n        path: ${join(at, "web")}\n`);
  process.chdir(at);
  process.env["LOKI_BUDGET_LIMIT"] = "ten";
  const two = { shop: { repos: [{ repo: "acme/api", path: at }, { repo: "acme/web", path: join(at, "web") }] } };
  try { const r = await capture(() => cli.runWorkspaceCli(["run", "shop", "say hello"], two)); chk("a workspace goal reads the person's cost limit before it starts", r.rc === 2 && r.out.includes("LOKI_BUDGET_LIMIT must be a positive number"), r); }
  finally { delete process.env["LOKI_BUDGET_LIMIT"]; process.chdir(cwd); }
}
// list, show, status (capability b)
{
  const r = await capture(() => cli.runWorkspaceCli(["list"], w3));
  chk("CLI list names each workspace and its repos", r.rc === 0 && r.out.trim() === "shop: acme/api, acme/web, acme/docs", r.out);
  const sh = await capture(() => cli.runWorkspaceCli(["show", "shop"], w3));
  chk("CLI show prints the repos, their paths and the integration command", sh.rc === 0 && sh.out.startsWith("shop\n") && sh.out.includes("acme/api  path: ") && sh.out.includes("integration: not configured"), sh.out);
  const base = join(T, "base"), old = join(base, ".loki", "workspaces", "shop", "20260101T000000000000Z");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "integration.json"), JSON.stringify({ status: "passed", outcomes: { "acme/api": "ok" } }));
  const st = await capture(async () => cli.status(base, null, (x: string) => process.stdout.write(`${x}\n`)));
  chk("status says a run of an older version was made by one, and exits 0", st.rc === 0 && st.out.includes("made by an older version of Loki") && st.out.includes("acme/api") && st.out.includes("integration"), st.out);
  const none = await capture(async () => cli.status(base, "no-such-run", (x: string) => process.stdout.write(`${x}\n`)));
  chk("status of an unknown run exits 1 and says so", none.rc === 1 && none.out.includes("workspace: no such run no-such-run"), none);
  const off = await capture(async () => { process.env["LOKI_WORKSPACES"] = "0"; try { return await cli.runWorkspaceCli(["list"], w3); } finally { delete process.env["LOKI_WORKSPACES"]; } });
  chk("LOKI_WORKSPACES=0 disables the command with exit 2", off.rc === 2 && off.out.includes("disabled"), off);
}
// a member with no path and no checkout here is cloned into ~/.loki/repos before the goal starts (the bare repositories stand in for the code host)
const git = (dir: string, ...a: string[]): string => { const r = Bun.spawnSync(["git", "-C", dir, ...a]); if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.toString().trim(); };
{
  const kept = (n: string): string => join(process.env["HOME"]!, ".loki", "repos", `acme__${n}`);
  for (const n of ["one", "two"]) {
    const at = join(T, "seed", n); mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "loki.yaml"), "workspaces:\n  shop:\n    repos:\n      - repo: acme/one\n      - repo: acme/two\n");
    git(at, "init", "-q", "-b", "main"); git(at, "add", "loki.yaml"); git(at, "commit", "-qm", "init");
    git(T, "clone", "-q", "--bare", at, join(T, "remotes", "acme", `${n}.git`));
  }
  Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${T}/remotes/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/", LOKI_BUDGET_LIMIT: "ten" }); // the unreadable limit stops the goal after the clone
  try {
    const old = { repos: [{ repo: "acme/one", setup: "make" }, { repo: "acme/two", setup: "make" }], integration: { command: "true", timeout_s: 5 }, concurrency: 3, plan: true };
    const r = await capture(() => cli.runWorkspaceCli(["run", "shop", "say hello"], { shop: old }));
    chk("a workspace goal clones every member that has no checkout, then goes on from the first one", ["one", "two"].every((n) => existsSync(join(kept(n), ".git")) && git(kept(n), "remote", "get-url", "origin").endsWith(`acme/${n}.git`)) && r.rc === 2 && r.out.includes("LOKI_BUDGET_LIMIT must be"), r);
    const dead = r.out.split("\n").filter((l) => l.includes("no effect any more"));
    chk("the loki.yaml keys that do nothing are named once, at the start", dead.length === 1 && ["shop.repos[].setup", "shop.integration.timeout_s", "shop.concurrency", "shop.plan"].every((k) => dead[0]!.split(k).length === 2) && !dead[0]!.includes("command"), dead);
    const no = await capture(() => cli.runWorkspaceCli(["run", "shop", "say hello"], { shop: { repos: [{ repo: "acme/one" }, { repo: "acme/ghost" }] } }));
    chk("a member that cannot be cloned stops the start with one sentence and starts nothing", no.rc === 2 && no.out.includes(`acme/ghost could not be cloned into ${kept("ghost")} (git said: `) && no.out.includes("Nothing was started") && !no.out.includes("LOKI_BUDGET_LIMIT") && !existsSync(kept("ghost")), no);
    const said = lines();
    chk("a member with a path, and the one that is the current checkout, are never cloned", cli.cloneMissing([{ repo: "acme/ghost", path: join(T, "nope") }, { repo: "acme/here" }], "acme/here", said.say) === null && said.text() === "\n" && !existsSync(kept("here")), said.text());
  } finally { for (const k of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "LOKI_BUDGET_LIMIT"]) delete process.env[k]; }
}

// `loki start --workspace NAME --deploy`: the change of a finished goal goes on to its deploy
{
  Object.assign(process.env, { LOKI_JUDGE: "off", LOKI_DEPLOY_HEALTH_ATTEMPTS: "1", LOKI_DEPLOY_HEALTH_INTERVAL: "0" });
  const S = (n: string): Promise<any> => import(join(ROOT, "loki-ts/src", n));
  const front = await S("ship/front.ts"), rg = await S("plan/record.ts"), envs = await S("ship/environments.ts"), ledger = await S("ship/ledger.ts"), seal = await S("util/composite_seal.ts");
  const app = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") }), url = `http://127.0.0.1:${app.port}`;
  const policy = JSON.stringify({ production: { targets: [{ name: "web", environments: ["preview", "staging", "production"], provider: "rehearsal", url: { preview: url, staging: url, production: url }, health_path: "/health" }] } });
  const made = (n: string, next: boolean): { dir: string; tip: string } => {
    const dir = join(T, "ship", n); mkdirSync(join(dir, ".loki"), { recursive: true });
    writeFileSync(join(dir, "app.js"), `// ${n}\n`); if (next) writeFileSync(join(dir, "package.json"), '{"dependencies":{"next":"14"}}');
    git(dir, "init", "-q", "-b", "main"); git(dir, "add", "-A"); git(dir, "commit", "-qm", n); writeFileSync(join(dir, ".loki", "policies.json"), policy);
    return { dir, tip: git(dir, "rev-parse", "HEAD") };
  };
  const api = made("api", true), docs = made("docs", false), goal = "rename the customer id";
  const p = rg.openProgram(api.dir, goal), id = p.path.split("/").pop()!.replace(".json", "");
  Object.assign(p.rec, { branch: "main", repos: { docs: { path: docs.dir, branch: "main" } } }); rg.writeProgram(p.path, p.rec);
  chk("a goal that is not finished has nothing to deploy", cli.finishedGoal(api.dir, goal) === null);
  p.rec.complete = true; rg.writeProgram(p.path, p.rec);
  const alone = cli.finishedGoal(api.dir, goal);
  chk("a finished goal of one repository is its branch in that checkout", alone?.program === null && alone.builds.length === 1 && alone.builds[0].commit === api.tip && alone.home === api.dir, alone);
  const step = (name: string, head: string): object => ({ name, title: name, origin: null, branch: "main", base: null, head, label: "VERIFIED", owners: [], proofs: [] });
  mkdirSync(p.path.replace(/\.json$/, ".composite"));
  writeFileSync(p.path.replace(/\.json$/, ".composite/composite.json"), JSON.stringify(seal.sealProgramComposite({ run_id: `prog-${id}`, goal_sha256: "0".repeat(64), steps: [step("docs", docs.tip), step(".", api.tip)], rollback_order: [".", "docs"], calls: [], interface_tests: [] })));
  const both = cli.finishedGoal(api.dir, goal);
  chk("a finished goal of several repositories is its signed order, each step in its own checkout", both?.program === id && JSON.stringify(both.builds.map((b: any) => [b.dir, b.commit])) === JSON.stringify([[docs.dir, docs.tip], [api.dir, api.tip]]), both);

  const asked: string[][] = [], shown: [string[], unknown][] = []; let started = 0;
  const fake = (g: unknown, rc = 0, deployRc = 0): object => ({
    build: async () => 9, publish: async () => 0, workspace: async () => { started++; return { rc, goal: g }; },
    deploy: async (a: string[]) => { asked.push(a); return deployRc; }, preview: async (a: string[], c: unknown) => { shown.push([a, c]); return { rc: 0, url }; },
  });
  const start = (deps: object, ...a: string[]): Promise<{ rc: number; out: string }> => capture(() => front.runFront(["--workspace", "shop", "--deploy", goal, ...a], deps, { ...process.env }));
  const one = await start(fake(alone), "--target", "web", "--destination", "staging");
  chk("--workspace with --deploy: the change of one repository goes to its deploy as that build", one.rc === 0 && asked.pop()?.join(" ") === `to staging --target web --commit ${api.tip} --dir ${api.dir}`, one);
  const held = await start(fake(both, 0, 1), "--target", "web");
  chk("--workspace with --deploy: with no destination it asks for production, and a deploy that is not done names the command that goes on", held.rc === 1 && asked.pop()?.join(" ") === `program ${id} --target web --environment production --dir ${api.dir}` && held.out.includes(`run: loki deploy program ${id} --target web --environment production --dir `), held);
  const red = await start(fake(null, 6), "--target", "web");
  chk("--workspace with --deploy: a goal that exits 6 deploys nothing", red.rc === 6 && asked.length === 0 && red.out.includes("not deploying"), red);
  const links = await start(fake(both), "--destination", "preview");
  chk("--workspace with --deploy --destination preview and no target: a preview of each changed repository a host can run, at its build", links.rc === 0 && shown.length === 1 && shown[0]![1] === api.tip && shown[0]![0].join(" ").endsWith(`--dir ${api.dir}`) && asked.length === 0, [links, shown]);
  started = 0;
  const never = [await start(fake(both)), await start(fake(both), "--destination", "staging"), await start(fake(both), "--target", "web", "--domain", "x.example.com")];
  chk("--workspace with --deploy: flags no workspace deploy can use are refused before the goal starts", never.every((r) => r.rc === 2 && r.out.includes("Nothing was started")) && started === 0 && asked.length === 0, never);

  // through the real deploy step, on rehearsal targets: nothing leaves this machine
  const real = { ...front.productionDeps(), workspace: async () => ({ rc: 0, goal: both }) };
  const at = (dir: string, e: string): string | null => ledger.standings(envs.placeOf(dir).lines).find((x: any) => x.environment === e)?.commit ?? null;
  const live = await start(real, "--target", "web");
  chk("--workspace with --deploy: production is refused without a person's yes, and nothing moved", live.rc === 1 && live.out.includes("production needs a yes for web") && live.out.includes("Nothing moved") && [api, docs].every((r) => at(r.dir, "production") === null), live);
  const pre = await start(real, "--target", "web", "--destination", "preview");
  chk("--workspace with --deploy: the finished change is deployed in its order", pre.rc === 0 && pre.out.includes("docs, then .") && at(docs.dir, "preview") === docs.tip && at(api.dir, "preview") === api.tip, pre);
  app.stop(true);
}
