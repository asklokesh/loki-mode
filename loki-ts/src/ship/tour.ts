// The only customer walkthrough spanning the real workspace runner, a file-only host and local delivery.
// There is deliberately no option for caller content, paths, commands, model keys or destinations.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { killGroup } from "../runner/worker_proc.ts";
import { ownedTempDir } from "../util/credential_env.ts";
import { makeDefaultRunner } from "../commands/queue.ts";
import { readProgram } from "../plan/record.ts";
import { startProgram } from "../plan/driver.ts";
import type { RoundPlan } from "../plan/planner.ts";
import { workspaceOf } from "../plan/orders.ts";
import { finishedGoal } from "../workspace/index.ts";
import { standInForge, STAND_IN_APP_ID } from "../integrations/git_plain.ts";
import { withStandInForges } from "../integrations/other_hosts.ts";
import { appendRun, appendOutcome, repoRecord, repoId } from "../util/repo_record.ts";
import { historyDir } from "../commands/verify_pr_history.ts";
import { confirmJourney } from "./journeys.ts";
import { STATUS_NAME, allowAlone, trustedApp, deliverOn } from "./merge_policy.ts";
import { rehearsedCommit } from "./providers.ts";
import { ENVIRONMENTS, readShip } from "./ledger.ts";
import { moveTo, placeOf, verifiedReceipt } from "./environments.ts";
import { localRehearsalHost, rehearseMergePass, settleRehearsalPull, type LocalRehearsalEntry } from "./deliver_local.ts";
import { monitorProgram, readProgramBuilds, verifyMergedRehearsal, planProgram } from "./program_deploy.ts";

const roles = ["inventory", "shelf", "catalog"] as const;
const actions = ["availability", "badge", "detail"] as const;
const simulated = ["goal breakdown", "coding and review replies", "code host", "prior reviews and owner policy", "release targets"];
const ROW = "loki:store-event ";
const explain = "Seven in stock, five reserved. Can both views show only two left? This local example simulates planning, coding and review replies, the host, policy and release targets.";
const write = (path: string, text: string, mode = 0o600) => writeFileSync(path, text, { mode, flag: "wx" });
const git = (dir: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, "Git could not prepare this step");
  return r.stdout.trim();
};

// Bun caches the home folder at process start. Give the example its own process, keys, configuration and PATH.
// Explicit executable links also work with npm's bundled runtime when bun isn't installed globally.
export async function runDeliveryTour(json: boolean): Promise<number> {
  const path = ownedTempDir("loki-store.", {}, "exit");
  assert(path);
  const root = realpathSync(path), bin = join(root, "bin"), home = join(root, "home"), tmp = join(root, "tmp");
  for (const dir of [bin, home, tmp]) mkdirSync(dir, { mode: 0o700 });
  symlinkSync(process.execPath, join(bin, "bun"));
  for (const tool of ["git", "node"]) {
    const exe = Bun.which(tool);
    if (exe) symlinkSync(realpathSync(exe), join(bin, tool));
  }
  write(join(bin, "claude"), scripted, 0o700);
  const env = {
    HOME: home, TMPDIR: tmp, LOKI_RUN_TMP: root, PATH: bin + ":/usr/bin:/bin", PWD: root, LANG: "en_US.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", BUN_INSTALL_CACHE_DIR: join(root, "cache"), npm_config_offline: "true", PIP_NO_INDEX: "1", UV_OFFLINE: "1",
    CI: "true", DO_NOT_TRACK: "1", LOKI_NO_CAPTURE: "1", LOKI_TELEMETRY_DISABLED: "true", LOKI_NO_UPDATE_CHECK: "1",
    LOKI_NO_BROWSER: "1", LOKI_DASHBOARD: "false", LOKI_CONTROL: "0", LOKI_DELEGATE_PR: "0", LOKI_JUDGE: "off",
    LOKI_E10_INVOKER: "cli", LOKI_CLAUDE_CLI: join(bin, "claude"), CLAUDE_CONFIG_DIR: join(home, ".claude"),
    LOKI_E10_PLAN: "1", LOKI_E10_INSTALL: "0", LOKI_E10_NO_FETCH: "1", LOKI_ISOLATION: "none", LOKI_ALLOW_UNPINNED_AGENT: "1",
    LOKI_PLAN_WAIT: "0", LOKI_NO_COMPLETIONS: "1", LOKI_NONINTERACTIVE: "1", LOKI_DEPLOY_HEALTH_ATTEMPTS: "1", LOKI_DEPLOY_HEALTH_INTERVAL: "0",
  };
  // Drain the program driver before its workspace disappears. It stops active workers through their own
  // run records and waits up to 60 seconds. The detached group belongs only to this invocation.
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", "-e",
    `await (await import(${JSON.stringify(import.meta.path)})).runStore()`],
    { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true });
  let interrupted = 0, timer: ReturnType<typeof setTimeout> | undefined, drain: ReturnType<typeof setTimeout> | undefined;
  const stop = (status: number) => {
    if (interrupted) return;
    interrupted = status;
    try { child.kill("SIGTERM"); } catch { /* the worker exited */ }
    timer = setTimeout(() => killGroup(child.pid, "SIGKILL"), 210_000); // includes the 180s app startup timeout and stop
  };
  const interrupt = () => stop(130), terminate = () => stop(143), hangup = () => stop(129); // closing the terminal
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", hangup);
  const events: { step: string; words: string; sample: true }[] = [];
  try {
    const decoder = new TextDecoder();
    let pending = "";
    // Once the worker has ended, only drain what it wrote: a process it left behind can hold the pipe open for ever.
    const reader = child.stdout.getReader();
    void child.exited.then(() => { drain = setTimeout(() => { reader.cancel().catch(() => {}); }, 500); });
    for (;;) {
      const { done, value: bytes } = await reader.read();
      if (done) break;
      const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith(ROW)) continue; // do not forward raw worker output, paths or errors
        const event = JSON.parse(line.slice(ROW.length));
        if (typeof event?.step !== "string" || typeof event.words !== "string") continue;
        events.push({ ...event, sample: true });
        if (!json && interrupted !== 129) console.log("Sample: " + event.words); // after a hangup nobody is there to read
      }
    }
    const rc = await child.exited, last = events.at(-1)?.step;
    const ok = !interrupted && rc === 0 && last === "complete";
    const error = interrupted ? "The local example stopped at your request." :
      !last || last === "start" ? "The example could not start. Check local Git, Node and temporary folder access." :
      `The example stopped after '${last}'. Check local Git and loopback access. No live service was used.`;
    if (interrupted === 129) return interrupted;
    if (json) console.log(JSON.stringify({ ok, events, simulated, ...(!ok ? { error } : {}) }));
    else if (!ok) process.stderr.write("loki: " + error + "\n");
    return interrupted || (ok ? 0 : 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { stop(1); await child.exited; }
    clearTimeout(timer);
    clearTimeout(drain); // after the worker has ended, so the timer it arms then is cleared too
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangup);
  }
}

// Fixed CLI transport for offline workers. Only the scripted change and a separate executable check are supplied.
// The engine has to run the tests, reject the old behavior, sign the result and establish the joint outcome.
const scripted = `#!/bin/bash
set -eu
case "$1" in
  --help) echo "Usage: claude [options] -p <prompt>"; echo "  --dangerously-skip-permissions --model <m> --settings <json> -p, --print"; exit 0 ;;
  --version) echo "2.1.316 (Local simulation)"; exit 0 ;;
  auth) echo '{"loggedIn":true}'; exit 0 ;;
esac
while [ "$#" -gt 0 ] && [ "$1" != -p ]; do shift; done
[ "$#" -gt 0 ] || exit 1
prompt="\${2:-}"
if [ "$#" = 1 ] && [ ! -t 0 ]; then prompt="$(cat)"; fi
case "$prompt" in
  "Loki acceptance line check."*) echo '{"type":"result","result":"MET 1: Scripted check of the store behavior.","total_cost_usd":0}'; exit ;;
  *"code reviewer"*) echo '{"type":"result","result":"VERDICT: PASS","total_cost_usd":0}'; exit ;;
esac
base="$(cd "$(dirname "$0")" && pwd -P)"
case "$(cat package.json 2>/dev/null || :)" in
  *'"@demo/inventory"'*) role=inventory ;;
  *'"@demo/shelf"'*) role=shelf ;;
  *'"@demo/catalog"'*) role=catalog ;;
  *) exit 0 ;;
esac
case "\${LOKI_E10_STAGE:-}:$prompt" in
  implement:*) cp "$base/$role.ts" calc.ts; echo LOKI_DONE ;;
  prove:*"You did not write this change."*) cp "$base/$role.sh" "$LOKI_SCRATCH/loki-proof.sh"; echo LOKI_DONE ;;
esac
`;

const declaration = `workspaces:
  inventory:
    repos:
      - {repo: demo/catalog, path: ., after: [demo/shelf, demo/inventory]}
      - {repo: demo/inventory, path: ../inventory}
      - {repo: demo/shelf, path: ../shelf, after: [demo/inventory]}
    integration:
      proof: {script: check.sh, assertion: both views report available stock, essential: [demo/inventory, demo/shelf, demo/catalog]}
      compatibility: {script: compatible.sh, assertion: existing stock counts stay correct}
`;
const vectors = [[7, 5, 2, "Only 2 left"], [3, 2, 1, "Only 1 left"], [4, 1, 3, "Only 3 left"], [8, 4, 4, "In stock"], [4, 7, 0, "Sold out"], [0, 0, 0, "Sold out"]] as const;
const compatible = `#!/bin/sh
bun --no-install --no-env-file -e '
const load = n => import(process.env["LOKI_WS_DIR_DEMO_" + n] + "/calc.ts");
const [stock,shelf,catalog] = await Promise.all(["INVENTORY","SHELF","CATALOG"].map(load));
const ok = ${JSON.stringify(vectors)}.every(([n,h,units]) =>
  stock.available(n,h)===units && shelf.badge(stock,n,h).units===units && catalog.detail(stock,n,h).units===units);
console.log((ok?"PASS ":"FAIL ")+"existing stock counts stay correct");
process.exit(ok?0:1);'
`;
const joint = `#!/bin/sh
bun --no-install --no-env-file -e '
const load = n => import(process.env["LOKI_WS_DIR_DEMO_" + n] + "/calc.ts");
const [stock,shelf,catalog] = await Promise.all(["INVENTORY","SHELF","CATALOG"].map(load));
let ok=typeof stock.availability==="function";
if (ok) for(const [n,h,units,label] of ${JSON.stringify(vectors)}){
  const views=[shelf.badge(stock,n,h),catalog.detail(stock,n,h)];
  if(views.some(v=>v.units!==units||v.label!==label)) ok=false;
}
console.log((ok?"PASS ":"FAIL ")+"both views report available stock");
process.exit(ok?0:1);'
`;
const offer = `{available:(s,h)=>Math.max(s-h,0),availability:(s,h)=>({units:Math.max(s-h,0),label:s<=h?"Sold out":s-h>3?"In stock":"Only "+(s-h)+" left"})}`;
const serve = `import * as calc from "./calc";\nimport {stocked} from "./stock";
export {calc};
export function stock(api,held){
  const view=calc.badge||calc.detail;
  if(view)return view(api,stocked,held);
  return calc.availability?calc.availability(stocked,held):{units:calc.available(stocked,held),label:null};
}
if (import.meta.main) Bun.serve({hostname:"127.0.0.1",port:Number(process.env.LOKI_APP_PORT),fetch(req){
  if(new URL(req.url).pathname!=="/stock")return new Response("ready");
  const held=Number(new URL(req.url).searchParams.get("held") ?? 5);
  return Response.json(stock(${offer},held));
}});
`;
function configure(dir: string) {
  for (const [name, value] of [["user.name", "Local store"], ["user.email", "store@example.invalid"], ["protocol.allow", "never"], ["protocol.file.allow", "always"]] as const)
    git(dir, "config", name, value);
}
function prepare(root: string, id: typeof roles[number], i: number) {
  const dir = join(root, id), name = id === "catalog" ? "." : "demo/" + id, fn = actions[i]!;
  mkdirSync(dir);
  git(dir, "init", "-b", "main", "-q");
  configure(dir);
  const base = i === 0 ? "export function available(stock:number, held:number) { return Math.max(stock-held,0); }\n"
    : `export function ${fn}(api:any, stock:number, held:number) {\n  return {units:api.available(stock,held),label:null};\n}\n`;
  const changed = i === 0 ? base + `export function availability(stock:number, held:number) {
  const units = available(stock,held);
  return {units,label:units===0?"Sold out":units<=3?"Only "+units+" left":"In stock"};
}
` : `export function ${fn}(api:any, stock:number, held:number) {\n  const {units,label}=api.availability(stock,held);\n  return {units,label};\n}\n`;
  const line = i === 0 ? 'inventory.availability(stock,held) counts units after reservations. The display labels are "Sold out" at zero, "Only N left" for one through three and "In stock" from four. Keep available(stock,held).'
    : `${id}.${fn}(api,stock,held) uses availability and returns its exact units and label.`;
  // Use literal calls here so the verifier can distinguish several boundary cases from one copied example.
  const check = 'import {strict as assert} from "node:assert";' + (i === 0
    ? vectors.map(([n, held, units, label]) => `assert.deepEqual(c.availability(${n},${held}),{units:${units},label:"${label}"});`).join(" ") + 'assert.equal(c.available(3,2),1);console.log(c.availability(7,5))'
    : `const read=(a,b)=>c.${fn}(${offer},a,b);assert.deepEqual(read(7,5),{units:2,label:"Only 2 left"});assert.deepEqual(read(5,5),{units:0,label:"Sold out"});console.log(read(7,5))`);
  write(join(root, "bin", id + ".ts"), changed);
  write(join(root, "bin", id + ".sh"), `#!/bin/bash\n. "$LOKI_SCRATCH/loki-check.sh"\nloki_cmd 1 '${line}' bun -e 'import * as c from "./calc"; ${check}'\n`);
  const test = i === 0 ? "expect(api.available(7,5)).toBe(2); expect(api.available(0,4)).toBe(0);" : `expect(api.${fn}(${offer},7,5).units).toBe(2);`;
  const files = { ".gitignore": ".loki\n", "calc.ts": base, "bunfig.toml": "[test]\n", "serve.ts": serve,
    // A login shell can change PATH. Use only the runtime linked in this example, even with spaces in its temporary path.
    "serve.sh": '#!/bin/sh\nset -eu\nexec "$LOKI_RUN_TMP/bin/bun" --no-install --no-env-file --config=/dev/null serve.ts\n',
    "package.json": JSON.stringify({ name: "@demo/" + id, version: "1.0.0", private: true }) + "\n",
    "calc.test.ts": `import {test,expect} from "bun:test";\nimport * as api from "./calc";\ntest("available units",()=>{ ${test} });\n`,
    ...(name === "." ? { "loki.yml": declaration, "check.sh": joint, "compatible.sh": compatible } : {}) };
  for (const [path, body] of Object.entries(files)) write(join(dir, path), body);
  git(dir, "add", "--", ...Object.keys(files));
  git(dir, "commit", "-qm", "Existing shop");
  // A small real Git history for the simulated earlier reviews. The new work always starts at the last version.
  for (let count = 17; count >= 7; count--) {
    writeFileSync(join(dir, "stock.ts"), "export const stocked = " + count + ";\n");
    git(dir, "add", "--", "stock.ts");
    git(dir, "commit", "-qm", "Record the store's stock count");
  }
  const forge = standInForge(join(root, "host-" + id));
  git(dir, "remote", "add", "origin", forge.bare);
  assert.equal(git(dir, "remote", "get-url", "origin"), forge.bare);
  git(dir, "push", "-q", "origin", "main");
  return { id, name, dir, forge, line, base: git(dir, "rev-parse", "HEAD") };
}
type Service = ReturnType<typeof prepare>;
type Tell = (step: string, words: string, data?: object) => void;
async function buildShop(root: string, services: Service[], tell: Tell, signal: AbortSignal) {
  const home = join(root, "catalog"), goal = "Show the same available stock after reservations on both store views.";
  const workspace = workspaceOf(home, process.env, "inventory");
  assert(workspace);
  const lines = services.map(s => s.line);
  const orders = services.map(({ id, name, line }, i) => ({ id, repo: name, lines: ["L" + (i + 1)], title: line, files: ["calc.ts"],
    acceptance: [line], depends_on: [], ...(i ? { needs: [name, services[0]!.name] } : {}) }));
  let round = 0;
  const run = makeDefaultRunner(join(home, ".loki"));
  const result = await startProgram({ repoDir: home, goal, noPr: false, provider: "claude", workspace, explicit: true, parallel: 1, env: process.env, signal,
    inject: { runner: async (task, opts) => {
        signal.throwIfAborted();
        const name = services.find(s => opts.logName?.endsWith(`-${s.id}-1`))?.id;
        if (name) tell("building", `Building and testing ${name} in a temporary checkout.`, { id: name });
        return run(task, opts);
      }, askPerson: null, out: () => {}, landDeps: async () => [],
      read: async () => ({ lines, reading: { source: "goal", job: null, assumptions: [] }, questions: [] }),
      plan: async ({ program }): Promise<RoundPlan> => round++ === 0 ? { kind: "wave", wave: program.wave, dropped: [], orders } :
        { kind: "complete", wave: program.wave, dropped: [], account: "Changed all three services." } } });
  signal.throwIfAborted();
  assert.equal(result, 0, "The three worker runs must pass");
  const done = await finishedGoal(home, goal);
  assert(done?.program && done.composite_sha256 && done.builds.length === 3);
  const ask = { program: done.program, composite_sha256: done.composite_sha256, require_workspace_digest: true, target: "web", by: "Store owner" };
  const checked = await readProgramBuilds(home, ask, process.env);
  assert.deepEqual(checked.refused, []);
  assert(checked.statement?.workspace?.pull_requests && checked.workspace?.digest === ask.composite_sha256);
  assert.deepEqual(checked.statement.steps.map(s => s.name), services.map(s => s.name === "." ? "." : s.id));
  const record = readProgram(home, goal)?.rec;
  for (const [i, s] of services.entries()) {
    const pr = s.forge.read().changes[0], published = s.name === "." ? record?.publish : record?.repos?.[s.id]?.publish;
    assert(pr && published && published.url === "stand-in://" + pr.id && published.origin === s.forge.bare &&
      !published.draft && published.head === checked.statement.steps[i]!.head, "Missing local change");
  }
  tell("verified", "All three builds passed together. Leaving any service out failed the store check.", { workspace: ask.composite_sha256 });
  return { home, ask, steps: checked.statement.steps, members: checked.statement.workspace.members };
}

type Shop = Awaited<ReturnType<typeof buildShop>>;

// Only the stand-in's review history and planted-fault record are simulated. Its prior commits exist and have no verdict or signature.
// Use the ordinary policy check, including its refusal on a new repository. No allowance on any real host.
async function priorReviews(root: string, dir: string, service: Service) {
  const repo = "standin.test/demo/" + service.id;
  assert.equal(dir, join(root, "worker-" + service.id));
  assert.equal(repoId(dir).key, repo);
  assert.equal(git(dir, "remote", "get-url", "--push", "origin"), service.forge.bare);
  const rec = repoRecord(dir).dir, owner = "Store owner";
  const allow = () => allowAlone(dir, "code", owner, process.env, STAND_IN_APP_ID);
  assert(!(await allow()).ok);
  const history = git(dir, "rev-list", "--reverse", "HEAD", "--", "stock.ts").split("\n");
  assert.equal(history.length, 11);
  for (const [i, head] of history.slice(1).entries()) {
    const day = new Date(Date.now() - (40 - i) * 86400000).toISOString();
    const run_id = "example-" + (i + 1), pr_url = `https://${repo}/pull/${101 + i}`;
    const folder = join(dir, ".loki", "runs", run_id);
    mkdirSync(folder, { recursive: true });
    write(join(folder, "receipt.json"), JSON.stringify({ simulated: true, base_sha: history[i], head_sha: head }));
    appendRun(rec, { ev: "start", run_id, host_id: "example", source_id: "0123456789abcdef", path: dir, kind: "user", issue: null, branch: run_id, started_at: day });
    appendRun(rec, { ev: "end", run_id, host_id: "example", ended_at: day, verdict: null, pr_url, pushed: true, worktree: "none", kept_reason: null, copy: null });
    appendOutcome(rec, { v: 1, run_id, pr_url, read_at: new Date().toISOString(), verdict: null, state: "merged", merged_at: day, delivered_head: head, final_head: head,
      edit: { kind: "as-delivered", commits: 0, base_merges: 0, files: 1, added: 1, deleted: 1, names: [] }, reverted: false, checks: null, later_fix: false,
      review: { others: 1, approvals: 1, asked: 0, rounds: 0, own: 0, open_minutes: null } });
  }
  // The planted-fault record is simulated too: no wrong version was built or judged here, and every file says so.
  const planted = historyDir(dir, "demo/" + service.id, "planted"), at = new Date().toISOString();
  mkdirSync(planted, { recursive: true });
  write(join(planted, "job.json"), JSON.stringify({ simulated: true, schema: "loki.verify-pr-planted/1", repo: "demo/" + service.id, host: "standin.test",
    pid: 0, started_at: at, ended_at: at, prs: [101], versions: null }));
  write(join(planted, "pr-101.json"), JSON.stringify({ simulated: true, pr: 101, done: true, not_made: 0,
    rows: Array.from({ length: 10 }, (_, i) => ({ pr: 101, id: "example-" + i, kind: "removed", file: null, lines: null, wrong: true, suite: "fail", check: "failed", reason: "simulated", seconds: 0 })) }));
  const permission = await allow();
  assert(permission.ok, permission.say);
  const check = ".loki/journeys/stock.mjs";
  mkdirSync(join(dir, ".loki", "journeys"), { recursive: true });
  write(join(dir, check), `const item = await (await fetch(process.env.APP_URL + "/stock")).json();
console.log(item.units, item.label);
process.exit(item.units === 2 && item.label === "Only 2 left" ? 0 : 1);`);
  write(join(dir, ".loki/journeys.json"), JSON.stringify({ v: 1, journeys: [{ id: "stock", words: "A shopper sees unreserved items",
    expected: "Only 2 left", wrong: [], kind: "http", routes: ["GET /stock"], check, sha256: "",
    coverage: { files: ["calc.ts"], path: "/stock", input: "held", limit: 3, cases: [
      { value: 3, status: 200, body: JSON.stringify({ units: 4, label: "In stock" }) },
      { value: 4, status: 200, body: JSON.stringify({ units: 3, label: "Only 3 left" }) },
      { value: 7, status: 200, body: JSON.stringify({ units: 0, label: "Sold out" }) },
    ] } }] }));
  assert((await confirmJourney(dir, "stock", owner)).ok);
  assert((await deliverOn(dir, { by: owner, targets: [] })).ok);
}
function test(dir: string) {
  const args = ["--no-install", "--no-env-file", "--config=/dev/null", "test", "calc.test.ts"];
  const r = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8", timeout: 30000 });
  assert.equal(r.status, 0);
  assert(/\b1 pass\b/.test(r.stderr + r.stdout));
  return { command: "bun " + args.join(" "), exit: r.status, output: r.stdout + r.stderr };
}

async function worker(root: string, s: Service, signed: Shop["steps"][number]): Promise<LocalRehearsalEntry> {
  const { forge, dir: sourceDir, id } = s, workerDir = join(root, "worker-" + id);
  const { head, base, branch, name } = signed, state = forge.read(), pr = state.changes[0];
  assert(base === "main" && signed.label === "VERIFIED" && (signed.origin === null || signed.origin === forge.bare) && pr?.state === "open" && !pr.draft && pr.branch === branch && pr.head === head);
  const proof = await verifiedReceipt(sourceDir, placeOf(sourceDir).recordDir, head);
  assert("run_id" in proof);
  git(root, "clone", "--no-hardlinks", "-q", "-b", base, forge.bare, workerDir);
  configure(workerDir);
  const alias = "https://standin.test/demo/" + id + ".git";
  git(workerDir, "config", "url." + forge.bare + ".insteadOf", alias);
  git(workerDir, "remote", "set-url", "origin", alias);
  assert.equal(git(workerDir, "remote", "get-url", "origin"), forge.bare);
  cpSync(proof.folder, join(workerDir, ".loki", "runs", proof.run_id), { recursive: true });
  write(join(workerDir, ".loki/policies.json"), JSON.stringify({ production: { targets: [], merge_without_review: ["code"] } }));
  await priorReviews(root, workerDir, s);
  const app = trustedApp(workerDir, "code");
  assert.equal(app, STAND_IN_APP_ID);
  state.rules[base] = { branch: base, pull_request: true, auto_merge: true, required_reviews: 0, strict_statuses: [STATUS_NAME], required_statuses: [STATUS_NAME, "ci"],
    status_sources: [{ context: STATUS_NAME, integration_id: app }, { context: "ci", integration_id: app }] };
  git(workerDir, "checkout", "-q", "--detach", head);
  test(workerDir);
  git(workerDir, "checkout", "-q", base);
  state.checks[pr.id] = "green";
  forge.write(state);
  const pin = { name, origin: forge.bare, repo: repoId(workerDir).key, change: pr.id, url: "stand-in://" + pr.id, app };
  return { sourceDir, workerDir, forge, pin, branch, base, head, run: proof.run_id };
}

async function mergeShop(root: string, services: Service[], built: Shop, tell: Tell, signal: AbortSignal) {
  const entries: LocalRehearsalEntry[] = [];
  for (const [i, s] of services.entries()) entries.push(await worker(root, s, built.steps[i]!));
  const local = localRehearsalHost(entries, process.env);
  // A member asks for the signed merge order through the checkouts on this machine; a real run lists the program's home there.
  repoRecord(built.home);
  const pass = async (mode: "plan" | "admit" | "advance") => {
    signal.throwIfAborted();
    const step = await rehearseMergePass(built.home, built.ask, local, mode, process.env);
    signal.throwIfAborted(); // wait for withAppAt to stop even a detached server before returning
    return step;
  };
  tell("rules", "A new store cannot merge unattended. The example now supplies ten simulated earlier reviews per service, a simulated planted-fault record and a local owner policy.");
  const commits: string[] = [];
  for (const [i, entry] of entries.entries()) {
    const { sourceDir, workerDir, forge, pin, head, base } = entry, { id, base: before } = services[i]!;
    const admitted = await pass("admit");
    assert(admitted.kind === "open" && admitted.name === pin.name, JSON.stringify(admitted));
    const port = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ready") });
    process.env["LOKI_APP_PORT"] = String(port.port);
    process.env["LOKI_APP_COMMAND"] = "/bin/sh serve.sh";
    port.stop(true);
    try {
      for (let j = 0; j < 3; j++) {
        const step = await pass("advance");
        assert(step.kind === "resume" && step.name === pin.name, JSON.stringify(step));
      }
    } finally {
      delete process.env["LOKI_APP_COMMAND"];
      delete process.env["LOKI_APP_PORT"];
    }
    assert.equal((await pass("plan")).kind, "wait");
    assert.deepEqual(forge.settle(), []);
    assert.equal(git(forge.bare, "rev-parse", base), before);
    if (i === 0) tell("waiting", "The host refused to merge until the separate test result arrived.");
    const status = await forge.adapter.setStatus({ repoDir: workerDir, pinnedOrigin: "https://" + pin.repo + ".git",
      env: process.env, sha: head, context: "ci", state: "success", description: "Detached test passed" });
    assert(status.ok);
    const settled = await settleRehearsalPull(built.home, built.ask, entries, pin, process.env, signal);
    assert(settled.ok, settled.why);
    const merged = git(forge.bare, "rev-parse", base);
    assert.deepEqual(git(forge.bare, "rev-list", "--parents", "-n1", merged).split(" "), [merged, before, head]);
    assert.equal(git(forge.bare, "rev-parse", merged + "^{tree}"), git(forge.bare, "rev-parse", head + "^{tree}"));
    const seen = await pass("advance");
    assert(seen.kind === "observe" && seen.name === pin.name, JSON.stringify(seen));
    git(sourceDir, "fetch", "-q", "origin", "main");
    git(sourceDir, "merge", "-q", "--ff-only", "origin/main");
    assert.equal(git(sourceDir, "rev-parse", "HEAD"), merged);
    commits.push(merged);
    tell("merged", `Merged ${id} automatically in the local store.`, { id, head, before, merged });
  }
  const after = local.snapshot();
  assert.deepEqual(await pass("advance"), { kind: "complete", commits });
  assert.equal(local.snapshot(), after);
  return { local, commits };
}

type Stage = "preview" | "staging";
type Item = { units: number; label: string | null };
type Stock = { available(n: number, held: number): number; availability?(n: number, held: number): Item };
type View = (stock: Stock, n: number, held: number) => Item;
type Store = [Stock, { badge: View }, { detail: View }];
type App = { calc: Store[number]; stock(api: Stock, held: number): Item };

// Measure the actual combination selected by the three local pointers, including every intermediate version.
// Service-level checks used a sample dependency. Here both consumers receive the selected inventory module.
function inspect([stock, shelf, catalog]: Store, level: number): Item {
  let first: Item | undefined;
  assert.equal(typeof stock.availability === "function", level >= 1);
  for (const [n, held, units, label] of vectors) {
    assert.equal(stock.available(n, held), units);
    if (level >= 1) assert.deepEqual(stock.availability!(n, held), { units, label });
    const badge = shelf.badge(stock, n, held), detail = catalog.detail(stock, n, held);
    assert.deepEqual(badge, { units, label: level >= 2 ? label : null });
    assert.deepEqual(detail, { units, label: level >= 3 ? label : null });
    first ??= detail;
  }
  return first!;
}
async function deliver(root: string, services: Service[], shop: Shop, merged: Awaited<ReturnType<typeof mergeShop>>, tell: Tell) {
  const { ask, home } = shop, { local, commits } = merged;
  const original: App[] = [], updated: App[] = [];
  for (const s of services) {
    const dir = join(root, "initial-" + s.id);
    mkdirSync(dir);
    for (const file of ["calc.ts", "stock.ts", "serve.ts"]) write(join(dir, file), git(s.dir, "show", s.base + ":" + file) + "\n");
    original.push(await import(join(dir, "serve.ts")));
  }
  const records = services.map(s => placeOf(s.dir).recordDir);
  const pointer = (i: number, stage: Stage | "production") => rehearsedCommit(records[i]!, ask.target, stage);
  let settingUp = true;
  const state = (stage: Stage) => {
    const flags = services.map((s, i) => {
      const commit = pointer(i, stage);
      if (commit === s.base || (!commit && settingUp)) return false;
      assert.equal(commit, commits[i]);
      return true;
    });
    const level = flags.filter(Boolean).length;
    assert.deepEqual(flags, flags.map((_, i) => i < level));
    const apps = flags.map((on, i) => (on ? updated : original)[i]!);
    const store = apps.map(app => app.calc) as Store;
    return { level, item: inspect(store, level), apps, inventory: store[0] };
  };
  // Count the deployment and recovery probes separately from the customer fault exercise.
  const probes: string[] = [], customerProbes: string[] = [];
  let failShelf = false, wrongAnswers = 0, customerCheck: "wrong" | "corrected" | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const url = new URL(req.url);
    const route = /^\/(inventory|shelf|catalog)\/(preview|staging)\/(health|stock)$/.exec(url.pathname);
    if (req.method !== "GET" || !route) return new Response("Unknown page", { status: 404 });
    try {
      const stage = route[2] as Stage, info = state(stage);
      const shelf = stage === "preview" && route[1] === "shelf" && info.level === 3;
      if (route[3] === "stock") {
        const held = Number(url.searchParams.get("held") ?? 5);
        const app = info.apps[services.findIndex(s => s.id === route[1])]!;
        // Simulate a shelf dropping reservations for one boundary case. Health stays green.
        const dropped = customerCheck === "wrong" && shelf && held === 4;
        if (dropped) wrongAnswers++;
        return Response.json(app.stock(info.inventory, dropped ? 0 : held));
      }
      (customerCheck ? customerProbes : probes).push(`${stage}/${route[1]}/${info.level}`);
      if (failShelf && shelf) return new Response("Shelf unavailable", { status: 503 });
      return Response.json(info.item);
    } catch { return new Response("Inconsistent shop state", { status: 503 }); }
  } });
  try {
    const stages = ["preview", "staging"] as const;
    for (const s of services) {
      const url = Object.fromEntries(ENVIRONMENTS.map(stage => [stage, `http://127.0.0.1:${server.port}/${s.id}/${stage}`]));
      const target = { name: ask.target, provider: "rehearsal", health_path: "/health", environments: ENVIRONMENTS, url };
      mkdirSync(join(s.dir, ".loki"), { recursive: true });
      write(join(s.dir, ".loki/policies.json"), JSON.stringify({ production: { targets: [target] } }));
    }
    for (const environment of stages) for (const [i, s] of services.entries()) {
      const first = await moveTo(placeOf(s.dir), { environment, target: ask.target, commit: s.base, by: ask.by });
      assert(first.ok && first.end === "accepted", first.refused.join(", "));
      assert.equal(pointer(i, environment), s.base);
    }
    assert.equal(probes.length, 6);
    settingUp = false;
    const release = await verifyMergedRehearsal(home, ask, {
      ...local,
      run: async (cwd, cmd) => {
        const r = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", timeout: 30000 });
        return { exitCode: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
      },
      build: async dir => {
        const passed = test(dir);
        const built = await Bun.build({ entrypoints: [join(dir, "serve.ts")], target: "bun", format: "esm" });
        assert(built.success && built.outputs.length === 1);
        return { ...passed, bytes: new Uint8Array(await built.outputs[0]!.arrayBuffer()) };
      },
    }, process.env);
    assert(release.ok, release.ok ? "" : release.why);
    assert.deepEqual(release.artifacts.map(a => a.commit), commits);
    for (const a of release.artifacts) {
      assert.equal(new Bun.CryptoHasher("sha256").update(readFileSync(a.path)).digest("hex"), a.sha256);
      updated.push(await import(a.path));
    }
    inspect(updated.map(app => app.calc) as Store, 3);
    tell("rebuilt", "Rebuilt all three merge commits and checked the store together again.", { release: release.release, artifacts: release.artifacts.map(a => a.sha256) });
    const sweep = (environment: Stage, level: number) =>
      shop.members.map(m => `${environment}/${m.id.split("/")[1]}/${level}`);
    const move = async (environment: Stage, back = false) => {
      const before = probes.length, order = back ? [...services].reverse() : services;
      const result = await release.move({ ...ask, environment, ...(back ? { reason: "Return to the starting shop" } : {}) });
      assert(result.ok && result.rehearsal && result.composite_sha256 === ask.composite_sha256, result.refused.join(", "));
      assert.deepEqual(probes.slice(before), [
        ...(!back && environment === "staging" ? sweep("preview", 3) : []),
        ...order.map((s, i) => `${environment}/${s.id}/${back ? 2 - i : i + 1}`),
        ...sweep(environment, back ? 0 : 3),
      ]);
      const { level, item } = state(environment);
      assert.equal(level, back ? 0 : 3);
      const waited = environment === "staging" ? "With four reserved, the shelf showed seven available instead of three. HTTP 200 did not prove the count was right. Staging waited until the shelf counted reservations correctly. " : "";
      tell(back ? "restored" : "tested", back ? `Restored ${environment} in reverse order. Both original views are back.` :
        `${waited}The ${environment} store shows "${item.label}" on both views. Seven in stock, five reserved.`, { environment, item, examples: vectors.length });
      return result;
    };
    const premature = await release.move({ ...ask, environment: "staging" });
    assert(!premature.ok && !premature.move_id && probes.length === 6);
    tell("held", "Staging waited for a healthy preview.");
    const preview = await move("preview");
    // A wrong 200 response must block promotion without authorizing a reversal.
    const watch = { ...ask, environment: "preview" as const, move: preview.move_id!, interval_s: 1 };
    const stagingHistory = () => records.map(dir => readShip(dir).filter(l => l.environment === "staging"));
    const baseline = stagingHistory();
    customerCheck = "wrong";
    const wrong = await monitorProgram(home, { ...watch, samples: 2, auto_rollback: true });
    assert.equal(wrong.state, "degraded", "A shelf showing seven units instead of three must not pass monitoring");
    assert(!wrong.ok && !wrong.rollback && wrong.samples === 2);
    assert.deepEqual(customerProbes, [...sweep("preview", 3), ...sweep("preview", 3)]);
    assert.deepEqual(wrong.phase_health?.map(h => [h.service, h.http, h.customer?.status]),
      shop.members.map(m => [m.id, 200, m.id === "demo/shelf" ? "failed" : "passed"]));
    assert.equal(wrongAnswers, 4); // Two reads of held=4 per sample.
    const blocked = await release.move({ ...ask, environment: "staging" });
    assert(!blocked.ok && !blocked.move_id && blocked.refused.length && !blocked.rolled_back.length);
    assert(blocked.moved.every(m => m.end === "refused" && !m.ship_id));
    assert.equal(wrongAnswers, 6, "Promotion must read the preview again");
    assert.deepEqual(stagingHistory(), baseline);
    assert.equal(state("preview").level, 3);
    assert.equal(state("staging").level, 0);
    customerCheck = "corrected";
    const corrected = await monitorProgram(home, { ...watch, samples: 1, auto_rollback: false });
    assert(corrected.ok && corrected.state === "healthy" && !corrected.rollback, corrected.why);
    assert.deepEqual(corrected.phase_health?.map(h => h.customer?.status), shop.members.map(() => "passed"));
    customerCheck = undefined;
    const staging = await move("staging");
    assert.deepEqual(staging.phase_health?.filter(h => h.environment === "staging").map(h => h.customer?.status),
      shop.members.map(() => "passed"));
    const retry = await release.move({ ...ask, environment: "staging" });
    assert(retry.ok && staging.move_id && retry.move_id === staging.move_id);
    assert.deepEqual(retry.moved.map(m => m.ship_id), staging.moved.map(m => m.ship_id));
    assert.deepEqual(probes.slice(21), [...sweep("preview", 3), ...sweep("staging", 3)]);
    const plan = await planProgram(home, { ...ask, environment: "production" }, process.env);
    assert.equal(plan.composite_sha256, ask.composite_sha256);
    assert.equal(plan.signed_verdict, "VERIFIED");
    assert.equal(plan.outcome, "VERIFIED");
    assert.deepEqual(plan.order, shop.steps.map(s => s.name));
    assert.deepEqual(plan.steps.map(s => [s.commit, s.checked]), shop.steps.map(s => [s.head, false]));
    assert(!plan.ok && !plan.authorized && plan.refused.includes("Production needs a fresh review at execution."));
    tell("production-held", "A staging retry reused its result. The original pull requests passed signature checks. Production still needs a live review. No production deployment was requested.", { authorized: false });
    await move("staging", true);
    failShelf = true;
    const before = probes.length;
    const observed = await monitorProgram(home, { ...watch, samples: 2, auto_rollback: true });
    assert(!observed.ok && observed.state === "rolled_back" && observed.rollback?.ok, observed.why);
    assert.deepEqual(probes.slice(before), [
      ...sweep("preview", 3), ...sweep("preview", 3),
      ...[...services].reverse().map((s, i) => `preview/${s.id}/${2 - i}`), ...sweep("preview", 0),
    ]);
    const history = readShip(placeOf(home).recordDir);
    const samples = history.filter(l => l.kind === "program_check" && l.data["move"] === preview.move_id);
    assert.equal(samples.length, 5);
    assert.deepEqual(samples.map(l => l.data["state"]), ["degraded", "degraded", "healthy", "degraded", "degraded"]);
    assert(samples.every(l => l.trusted && l.data["release_sha256"] === release.release));
    const reversal = history.findLast(l => l.id === observed.rollback!.move_id);
    assert(reversal?.trusted && reversal.data["monitor"] === samples.at(-1)!.id && reversal.data["release_sha256"] === release.release);
    const { level, item } = state("preview");
    assert.equal(level, 0);
    tell("restored", "The shelf failed twice in preview. Automatic rollback restored both original views.",
      { environment: "preview", item, examples: vectors.length, automatic: true });
    assert(records.every((_, i) => pointer(i, "production") === null));
    assert.equal(probes.length, 45);
    tell("complete", "The store is back at its starting point. All three services passed their final health checks.", { healthChecks: probes.length });
  } finally { server.stop(true); }
}

export async function runStore() {
  const root = process.cwd();
  assert.equal(homedir(), join(root, "home"));
  assert.equal(process.env["GIT_ALLOW_PROTOCOL"], "file");
  assert.equal(Bun.which("claude"), join(root, "bin", "claude"));
  const controller = new AbortController(), { signal } = controller, stop = () => controller.abort();
  process.on("SIGTERM", stop);
  let toldAt = performance.now();
  const tell: Tell = (step, words, data) => {
    signal.throwIfAborted();
    const now = performance.now(), since_previous_ms = Math.round(now - toldAt); // where the time went: what ran between the line before and this one
    toldAt = now;
    process.stdout.write(ROW + JSON.stringify({ step, words, ...data, since_previous_ms }) + "\n");
  };
  try {
    tell("start", explain, { simulated });
    const services = roles.map((role, i) => prepare(root, role, i));
    await withStandInForges(services.map(s => s.forge), async () => {
      const built = await buildShop(root, services, tell, signal);
      const merged = await mergeShop(root, services, built, tell, signal);
      await deliver(root, services, built, merged, tell);
    });
  } finally { process.off("SIGTERM", stop); }
}
