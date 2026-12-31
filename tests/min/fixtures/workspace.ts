import "./home-guard.ts";
// Workspaces in TypeScript (loki-ts/src/workspace): inferred ordering, the clone of a member with no checkout, the deploy of a finished workspace goal
// (loki-ts/src/ship/front.ts), the workspace check on the final trees, the status of an older version's run, the infer output, the loki.yaml keys, the CLI.
// Driven by tests/min/workspace.sh (it makes the repos and the fake gh). Prints PASS: / FAIL: / INFO: lines.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const T = process.env["T"]!, ROOT = process.env["ROOT"]!;
// tests/min/workspace.sh runs the parts side by side, each in a process and a HOME of its own; with no part named, every block runs
const PART = process.env["LOKI_WS_PART"] ?? "", on = (p: string): boolean => !PART || PART === p;
// a part that never ends is a failure of this test, not a hang of the suite, and a part that stops says which legs did not report
const T0 = Date.now(), seen: string[] = [], took = (): number => Math.round((Date.now() - T0) / 1000);
let done = false;
setTimeout(() => { console.log(`FAIL: the workspace fixture part ${PART || "all"} did not finish in 150 s`); process.exit(1); }, 150_000).unref();
process.on("exit", () => {
  if (done) return;
  let at = "";
  const missing = new Set<string>();
  for (const line of readFileSync(import.meta.path, "utf8").split("\n")) {
    at = /^if \(on\("(\w+)"\)\) \{/.exec(line)?.[1] ?? at;
    if (at && on(at)) for (const m of line.matchAll(/\bchk\((["'`])((?:\\.|(?!\1).)*)\1/g)) {
      const name = m[2]!.split("${")[0]!;
      if (!seen.some((s) => s.startsWith(name))) missing.add(name);
    }
    if (line === "}" || (line.startsWith("if (on(") && line.endsWith("}"))) at = "";
  }
  console.log(`FAIL: workspace part ${PART || "all"} stopped after ${took()} s; last leg reported: ${seen.at(-1) ?? "none"}`);
  for (const name of missing) console.log(`FAIL: did not report: ${name}`);
});
const W = (n: string): Promise<any> => import(join(ROOT, "loki-ts/src/workspace", n));
const ws = await W("config.ts"), cli = await W("index.ts");
const integ: any = await import(join(ROOT, "loki-ts/src/plan/integrate.ts")), epic: any = await import(join(ROOT, "loki-ts/src/commands/issues_epic.ts"));
const chk = (desc: string, cond: boolean, detail: unknown = ""): void => { seen.push(desc); console.log(`${cond ? "PASS" : "FAIL"}: ${desc}${cond ? "" : ` (${JSON.stringify(detail)})`}`); };
const lines = (): { say: (s: string) => void; text: () => string } => { const l: string[] = []; return { say: (s) => { l.push(s); }, text: () => `${l.join("\n")}\n` }; };

const R = join(T, "repos");
const repo = (n: string) => ({ repo: `acme/${n}`, path: join(R, n) });
const cfg = (names: string[], extra: Record<string, unknown> = {}) => ({ workspaces: { shop: { repos: names.map(repo), ...extra } } });
const load = (c: object): any => { const l = ws.loadWorkspaces(c); return l.workspaces; };

if (on("rest")) {
  const { workspaceOf } = await import(join(ROOT, "loki-ts/src/plan/orders.ts"));
  const record = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
  const { captureWorkspaceApproval, linkedGoalUsesPeers, programKey, workspaceHeadLineage } = record;
  const home = join(T, "approved-fleet-home"), api = join(T, "approved-fleet-api");
  const env = { ...process.env, GH_HOST: "GHE.Example.Invalid:8443" };
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  for (const [dir, repo] of [[home, "acme/shop"], [api, "acme/api"]] as const) {
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false",
      "commit", "-q", "--allow-empty", "-m", repo!);
    git(dir, "remote", "add", "origin", `https://ghe.example.invalid:8443/${repo}.git`);
  }
  writeFileSync(join(home, "loki.yml"), "workspaces:\n  fleet:\n    repos:\n      - {repo: acme/shop, path: .}\n      - {repo: acme/api, path: ../approved-fleet-api}\n    integration:\n      proof: {script: joint.sh, assertion: shop uses the approved API}\n");
  const workspace = workspaceOf(home, env, "fleet"), spec_sha256 = programKey("A fleet goal");
  const branch = `loki/prog-${spec_sha256.slice(0, 16)}`;
  git(home, "branch", branch);
  const rec = { hub_request: { owner: "owner" }, spec_sha256, branch, base_branch: "main",
    workspace: { name: "fleet", revision: workspace?.revision, home: workspace?.home, members: { api: "acme/api" } } };
  const first = captureWorkspaceApproval(home, rec, env);
  chk("owner fleet approval captures deterministic host, repo, base and start commits",
    !!first && JSON.stringify(first) === JSON.stringify(captureWorkspaceApproval(home, rec, env)) &&
    first.members.map((m: { alias: string; repo: string }) => [m.alias, m.repo].join(":")).join() === ".:acme/shop,api:acme/api" &&
    first.members.every((m: { host: string; base_ref: string; base_sha: string; start_sha: string }) =>
      m.host === env.GH_HOST.toLowerCase() && m.base_ref === "refs/heads/main" && m.base_sha === m.start_sha));
  chk("workspace approval preserves the exact base branch case", captureWorkspaceApproval(home, { ...rec, base_branch: "MAIN" }, env) === null);
  const onlyHome = { acceptance: [{ needs: ["."] }], waves: [{ parts: { part: { repo: "." } } }] };
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const request_ref = "c7bdb621-48de-4072-8037-7e1331132852", peer = git(api, "rev-parse", "HEAD");
  const receiver_sha256 = record.receiverDigest(env.GH_HOST.toLowerCase(), "acme/api", "refs/heads/main", peer);
  const outcome = record.outcomeInput({ goal_sha256: spec_sha256, request_ref: "req-" + request_ref,
    owner: "operator", metric: "wrong_totals", baseline: 1, direction: "decrease", target: 0, window_seconds: 60 }, spec_sha256);
  const assignment = { owner: outcome.owner, request_ref: outcome.request_ref, expectation_sha256: record.outcomeId(outcome),
    assignment_sha256: sha("leased worker with receiver") };
  const request = { owner: "owner", request_ref, goal_sha256: spec_sha256, checkout_sha256: sha(realpathSync(home)),
    assignment: { ...assignment, receiver_sha256 } };
  const delegated = { ...rec, ...onlyHome, goal: "A fleet goal", hub_request: request, workspace_approval: first,
    workspace_heads: { ".": git(home, "rev-parse", branch), api: peer }, workspace_advances: [] };
  chk("a receiver is identified by its canonical host, repository, branch and commit",
    receiver_sha256 === sha(JSON.stringify(["loki.goal.receiver/1", env.GH_HOST.toLowerCase(), "acme/api", "refs/heads/main", peer])) &&
    record.hubGoalRequest(request, home, delegated.goal)?.assignment.receiver_sha256 === receiver_sha256 &&
    record.delegatedWorkspaceMatches(delegated) && !!captureWorkspaceApproval(home, delegated, env));
  const unassigned = { ...delegated, hub_request: { ...request, assignment } };
  const wrong = { ...delegated, hub_request: { ...request, assignment: { ...assignment, receiver_sha256: sha("another peer") } } };
  chk("a single-checkout assignment, another pin, a receiver order and a contract branch cannot authorize receiver work",
    !captureWorkspaceApproval(home, unassigned, env) && !captureWorkspaceApproval(home, wrong, env) &&
    !captureWorkspaceApproval(home, { ...delegated, waves: [{ parts: { part: { repo: "api" } } }] }, env) &&
    !captureWorkspaceApproval(home, delegated, env, ["api~contract"]));
  const dirty = join(api, "unreviewed");
  writeFileSync(dirty, "not part of the approved tree");
  chk("untracked changes hold the delegated receiver", !captureWorkspaceApproval(home, delegated, env));
  unlinkSync(dirty);
  git(api, "checkout", "-qb", "also-main");
  chk("an equal receiver commit on another branch is insufficient", !captureWorkspaceApproval(home, delegated, env));
  git(api, "checkout", "-q", "main");
  const ledger = await import(join(ROOT, "loki-ts/src/plan/ledger.ts"));
  const p = record.openProgram(home, delegated.goal, undefined, request);
  record.addAcceptance(p, 0, [{ text: delegated.goal }]);
  ledger.freezeLines(p, "fixture owner");
  const orders = [{ id: "shop", title: "Update shop", slice: "Change only the writer" }];
  record.addProgramWave(p, orders);
  const product = { parts: [{ name: "Shop", lines: ["L1"], must_do: [delegated.goal] }] }, technical = { orders };
  const at = record.nowIso(), revision = sha(JSON.stringify([first, product, technical]));
  Object.assign(p.rec, { branch, base_branch: "main", workspace: rec.workspace, workspace_approval: first, first_opened: at,
    workspace_heads: delegated.workspace_heads, workspace_advances: [], wanted: "held",
    plan: { at, product, technical, sha256: sha(JSON.stringify([product, technical])), shown: { at, on: "record", waits: true, until: null } } });
  ledger.ask(p, { kind: "plan", text: "Confirm this receiver" });
  record.writeProgram(p.path, p.rec);
  const consent = () => record.recordPlanAnswer(p.path, spec_sha256, revision, "go", "the owner in the Loki Hub",
    () => revision, { outcome }, env);
  chk("the machine owner approves this receiver once", consent() === "ok" && consent() === "same");
  const approved = record.readProgram(home, delegated.goal);
  chk("the applied decision includes the receiver pin", ledger.applyAnswers(approved).go &&
    record.hubApproval(approved.rec, assignment.expectation_sha256)?.receiver_sha256 === receiver_sha256 &&
    !record.hubApproval({ ...approved.rec, hub_request: wrong.hub_request }, assignment.expectation_sha256));
  chk("single-checkout linked scope holds peer folders, peer orders, cross-repo lines and synthetic contracts",
    !linkedGoalUsesPeers(onlyHome) && linkedGoalUsesPeers({ ...onlyHome, repo_folders: [api] }) &&
    linkedGoalUsesPeers({ ...onlyHome, acceptance: [{ needs: [".", "api"] }] }) &&
    linkedGoalUsesPeers({ ...onlyHome, waves: [{ parts: { part: { repo: "api" } } }] }) &&
    linkedGoalUsesPeers({ ...onlyHome, waves: [{ parts: { part: { repo: ".", phase: "contract" } } }] }));
  const transitioning = captureWorkspaceApproval(home, rec, env, ["home~contract", "api~contract"]);
  chk("contract review pins the exact member and allows a yet-unopened predecessor",
    transitioning?.transitions?.[0]?.member === "api" && transitioning.transitions[0].base_sha === null &&
    transitioning.transitions[0].start_sha === null &&
    transitioning.transitions[1]?.base_sha === first?.members[0]?.start_sha &&
    transitioning.transitions[1]?.base_ref === `refs/heads/${branch}`);
  chk("contract aliases outside the declared workspace are refused", captureWorkspaceApproval(home, rec, env, ["other~contract"]) === null);
  git(home, "branch", `${branch}-contract`);
  chk("an unexplained contract branch cannot be adopted", captureWorkspaceApproval(home, rec, env, ["home~contract"]) === null);
  const retained = captureWorkspaceApproval(home, { ...rec, repos: { "home~contract": {
    path: home, branch: `${branch}-contract`, base_branch: branch,
  } } }, env, ["home~contract"]);
  chk("an existing approved contract snapshot preserves its distinct branch pin",
    retained?.transitions?.[0]?.start_sha === first?.members[0]?.start_sha);
  git(home, "branch", "-D", `${branch}-contract`);
  git(api, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false",
    "commit", "-q", "--allow-empty", "-m", "move the unjoined base");
  const next = captureWorkspaceApproval(home, rec, env);
  chk("a moved member base produces a different approval vector",
    !!next && next.members[1]?.base_sha !== first?.members[1]?.base_sha && next.members[0]?.start_sha === first?.members[0]?.start_sha);
  const initial = { ...rec, workspace_approval: transitioning, workspace_advances: [],
    workspace_heads: Object.fromEntries((first?.members ?? []).map((item: {alias: string; start_sha: string}) => [item.alias, item.start_sha])) };
  const movedHead = git(api, "rev-parse", "HEAD");
  chk("a new receiver commit cannot inherit the old decision even with a fabricated lineage",
    !captureWorkspaceApproval(home, approved.rec, env) && !record.delegatedWorkspaceMatches({ ...approved.rec,
      workspace_heads: { ...approved.rec.workspace_heads, api: movedHead },
      workspace_advances: [{ alias: "api", before: peer, after: movedHead }] }));
  chk("replacing a tracked head without a recorded advance cannot extend the approval",
    workspaceHeadLineage(initial) && !workspaceHeadLineage({ ...initial, workspace_heads: { ...initial.workspace_heads, api: movedHead } }));
  const main = git(home, "rev-parse", branch);
  chk("contract creation must start exactly at its tracked predecessor",
    workspaceHeadLineage({ ...initial, workspace_heads: { ...initial.workspace_heads, "home~contract": main },
      workspace_advances: [{ alias: "home~contract", before: null, after: main }] }) &&
    !workspaceHeadLineage({ ...initial, workspace_heads: { ...initial.workspace_heads, "home~contract": movedHead },
      workspace_advances: [{ alias: "home~contract", before: null, after: movedHead }] }));
  git(api, "branch", branch);
  chk("an unjoined member cannot adopt an unexplained program branch", captureWorkspaceApproval(home, rec, env) === null);
  git(api, "branch", "-D", branch);
  git(api, "remote", "set-url", "origin", "ssh://git@ghe.example.invalid:8443/acme/api.git");
  const withEndpoint = () => ({ ...rec, workspace: { ...rec.workspace, revision: workspaceOf(home, env, "fleet")?.revision } });
  chk("the configured enterprise SSH port is captured", !!captureWorkspaceApproval(home, withEndpoint(), env));
  git(api, "remote", "set-url", "origin", "ssh://git@ghe.example.invalid:8444/acme/api.git");
  chk("the same SSH host and repository on an alternate port is refused", captureWorkspaceApproval(home, withEndpoint(), env) === null);
  git(api, "remote", "set-url", "origin", "https://another.example.invalid/acme/api.git");
  chk("a matching repository slug on a different host is refused", captureWorkspaceApproval(home, rec, env) === null);
}

// Run the buyer's checkout example exactly as printed. A setup error must never count as a failure of the behavior.
if (on("rest")) {
  const store = join(T, "documented-store"), price = join(T, "documented-price");
  const guide = readFileSync(join(ROOT, "docs/WORKSPACES.md"), "utf8");
  const config = guide.split("```yaml\n")[1]?.split("```")[0] ?? "";
  const script = guide.split("```sh\n")[1]?.split("```")[0] ?? "";
  mkdirSync(join(store, "checks"), { recursive: true }); mkdirSync(price);
  writeFileSync(join(store, "loki.yml"), config);
  const loaded = ws.loadWorkspaces(undefined, store), proof = loaded.workspaces.shop?.integration?.proof;
  chk("documented proof loads with both essential services", !loaded.errors.length && proof?.script === "checks/total.sh"
    && proof?.assertion === "checkout shows 108" && proof?.essential.join() === "acme/pricing,acme/store");
  writeFileSync(join(store, "checks/total.sh"), script);
  writeFileSync(join(price, "quote-total"), '#!/bin/sh\n[ "$Q" = failed ] && exit 5\necho "$Q"\n', { mode: 0o700 });
  writeFileSync(join(store, "checkout-total"), '#!/bin/sh\n[ "$M" = failed ] && exit 3\n[ "$M" = show ] && { echo "$1"; exit 0; }\necho "$M"\n', { mode: 0o700 });
  const examples: [string, string, number][] = [
    ["100", "100", 1], ["108", "100", 1], ["100", "show", 1], ["108", "show", 0], ["108", "", 2],
    ["", "show", 2], ["failed", "show", 2], ["108", "failed", 2], ["bad", "100", 2], ["108", "--help", 2],
  ];
  for (const [Q, M, code] of examples) {
    const r = Bun.spawnSync(["/bin/sh", "checks/total.sh"], { cwd: store, env: { PATH: "/usr/bin:/bin", LOKI_WS_DIR_ACME_PRICING: price, Q, M } });
    const message = code === 2 ? "" : (code === 0 ? "PASS" : "FAIL") + " checkout shows 108\n";
    chk("documented checkout proof " + JSON.stringify([Q, M]) + " exits " + code, r.exitCode === code && !r.stderr.length && r.stdout.toString() === message);
  }
}

const w3 = load(cfg(["api", "web", "docs"]));

if (on("rest")) {
  const { resourceImpact } = await W("select.ts");
  const table = { kind: "table", environment: "prod", name: "orders" };
  const queue = { ...table, kind: "infrastructure" };
  const use = { ...table, role: "uses", path: "storage.json", line: 3 };
  const own = { ...use, role: "owns" };
  const members = { repos: ["api", "web", "docs", "stage"].map(repo) };
  const declarations = new Map([
    ["acme/api", [own, { ...use, ...queue }]],
    ["acme/web", [use, use]],
    ["acme/docs", [use, { ...own, ...queue }]],
    ["acme/stage", [{ ...use, environment: "staging" }]],
    ["outside/shop", [own]],
  ]);
  const impact = (change = table) => resourceImpact(members, change, declarations);
  const prod = impact(), stage = impact({ ...table, environment: "staging" }), infra = impact(queue);
  chk("orders finds two distinct production consumers with citations", prod.owner?.repo === "acme/api" &&
    prod.consumers.map((c: any) => c.repo).join() === "acme/web,acme/docs" && prod.consumers[0].line === 3, prod);
  chk("staging orders has no declared owner", stage.ownership === "missing" && stage.owner === null &&
    stage.consumers.length === 1 && stage.consumers[0].repo === "acme/stage", stage);
  chk("infrastructure references stay separate", infra.owner?.repo === "acme/docs" &&
    infra.consumers.length === 1 && infra.consumers[0].repo === "acme/api", infra);
  declarations.set("acme/stage", [own]);
  chk("conflicting owners remain unresolved", impact().ownership === "ambiguous" && impact().owner === null);
  declarations.set("acme/stage", [{ ...own, environment: "" }]);
  declarations.delete("acme/docs");
  const partial = impact();
  chk("missing declarations and unqualified evidence prevent a unique owner", partial.owner === null &&
    partial.incomplete.join() === "acme/docs,acme/stage", partial);
}

// Workspace names are bound to their full identity and real folders. Two different APIs must stay different through the plan and the final check.
if (on("rest")) {
  const sel = await W("select.ts"), ord = await import(join(ROOT, "loki-ts/src/plan/orders.ts"));
  const invalid = (repos: object[]) => { try { sel.orderRepos({ repos }); return false; } catch { return true; } };
  for (const pair of [["org/api-v2", "org/api_v2"], ["org/api", "Org/Api"], ["org/api", "org/.."]])
    chk(`ambiguous or invalid workspace identity ${pair.join(" and ")} is refused`, invalid(pair.map((repo) => ({ repo }))));
  let emptyRejected = false;
  try { sel.orderRepos({ repos: [repo("api")], integration: { proof: { script: "proof.sh", assertion: "ready", essential: [] } } }); } catch { emptyRejected = true; }
  chk("an explicit empty essential list cannot turn off the individual checks", emptyRejected);
  const proof = { script: "proof.sh", assertion: "ready" }, compatibility = { script: "compatible.sh", assertion: "keeps working" };
  for (const invalid of [{ script: "../sibling.sh" }, { script: "/tmp/other" }, { script: "proof.sh" }, { assertion: "  " }, { assertion: "ok\nno" }]) {
    let held = false;
    try { sel.orderRepos({ repos: [repo("api")], integration: { proof, compatibility: { ...compatibility, ...invalid } } }); } catch { held = true; }
    chk("a phased workspace refuses an ambiguous compatibility check " + JSON.stringify(invalid), held);
  }
  for (const invalid of [{ script: "compatible.sh" }, { ...compatibility, essential: ["api"] }])
    chk("the compatibility schema rejects incomplete or unknown fields " + JSON.stringify(invalid),
      ws.loadWorkspaces(cfg(["api"], { integration: { proof, compatibility: invalid } })).errors.length > 0);
  const one = join(R, "api"), file = join(one, "loki.yml"), sub = join(one, "src");
  const body = "workspaces:\n  shop:\n    repos:\n      - {repo: acme/shop, path: .}\n      - {repo: first/api, path: ../web}\n      - {repo: second/api, path: ../docs, after: [first/api]}\n    integration: {command: 'exit 19'}\n";
  writeFileSync(file, body);
  const l = ws.loadWorkspaces(undefined, sub), w = ord.workspaceOf(one), names = w?.repos.map((r: any) => r.name);
  chk("the CLI and driver agree on loki.yml, relative paths from a subfolder, and the check", l.workspaces.shop?.integration.command === "exit 19" && l.workspaces.shop.repos[1].path === join(R, "web") && w?.config?.integration.command === "exit 19", [l.errors, names]);
  chk("same basename under two owners keeps two order keys and a real edge", names?.join("|") === "first/api|second/api" && w.repos[1].after.join() === "first/api", names);
  const both = join(one, "loki.yaml");
  writeFileSync(both, body);
  chk("both extensions are ambiguous", ws.loadWorkspaces(undefined, one).errors.length > 0);
  const { unlinkSync } = await import("node:fs");
  unlinkSync(both);
  writeFileSync(file, body.replace("../docs", "../web"));
  let refused = false;
  try { ord.workspaceOf(one); } catch { refused = true; }
  chk("different names for the same checkout cannot be joined", refused);
  writeFileSync(file, "workspaces: [");
  chk("bad workspace YAML never means an empty set of checks", ws.loadWorkspaces(undefined, sub).errors.length > 0);
  unlinkSync(file);
}
if (on("rest")) {
  const file = join(T, "receipt.json"), cwd = "packages/shop ui", argv = ["node", "src/order test.js", "one $line; two"];
  const checks = [cwd, "packages/other"].map((cwd) => ({ name: "vitest:ambiguous", cmd: "node src/order test.js", cwd, argv, result: "pass" }));
  writeFileSync(file, JSON.stringify({ checks: [...checks, ...checks] }));
  const cs = integ.commandsOf(file);
  chk("a receipt preserves argv, spaces and two distinct test roots", cs.length === 2 && cs[0].cwd === cwd && JSON.stringify(cs[1].argv) === JSON.stringify(argv), cs);
  mkdirSync(join(T, cwd), { recursive: true });
  let sent: unknown;
  const run = async (dir: string, cmd: string, exact?: string[]) => { sent = [dir, exact]; return { exitCode: 0 }; };
  if (cs[0]) await integ.runCommand(T, cs[0], run);
  chk("proof replay receives the recorded argv without shell parsing", JSON.stringify(sent) === JSON.stringify([join(T, cwd), argv]), sent);
  let started = 0;
  const no = await integ.runCommand(T, { cmd: "true", cwd: ".." }, async () => { started++; return { exitCode: 0 }; });
  chk("a receipt cannot move a check outside its tree", no.exitCode !== 0 && !started, no);
}
if (on("rest")) {
  const source = { LOKI_PROVIDER: "opencode", LOKI_BUDGET_LIMIT: "1" };
  const opt = cli.workspaceRunOptions(R, { provider: "claude", sessionModel: "medium", maxCost: ".01", noPr: true }, source);
  chk("the effective run keeps the person's provider, pin, cap and PR decision without changing process settings", opt.provider === "claude" && opt.env.LOKI_SESSION_MODEL === "development" && opt.capUsd === 0.01 && opt.noPr && source.LOKI_PROVIDER === "opencode", opt.error);
  const agent = cli.workspaceRunOptions(R, { model: "vendor/composer" }, { LOKI_PROVIDER: "opencode" });
  chk("an agent's --model is its own id, never a Claude tier", agent.env?.LOKI_OPENCODE_MODEL === "vendor/composer" && !agent.env?.LOKI_SESSION_MODEL, agent.error);
  const bad = cli.workspaceRunOptions(R, { provider: "opencode", sessionModel: "planning" }, {});
  chk("an unsupported provider and tier cannot start a worker", !!bad.error);
}

// Prices and discounts have independent local tests. Only the trusted checkout contract can catch the wrong combined total.
if (on("joint")) {
  const root = join(T, "customer order"), work = join(T, "joint proof");
  const g = (at: string, ...args: string[]): string => {
    const p = Bun.spawnSync(["git", "-C", at, ...args]);
    if (p.exitCode) throw new Error(`fixture git ${args[0]}: ${p.stderr.toString()}`);
    return p.stdout.toString().trim();
  };
  const members = ["shop/checkout", "prices/api", "discount/api"].map((id, i) => {
    const dir = join(root, ["store", "price list", "offers"][i]!);
    mkdirSync(dir, { recursive: true }); g(dir, "init", "-q", "-b", "main");
    const total = [
      'set -eu', 'unit=$(sh "$LOKI_WS_DIR_PRICES_API/amount.sh")', 'off=$(sh "$LOKI_WS_DIR_DISCOUNT_API/amount.sh")',
      'total=$((unit*2-off))',
    ];
    const script = [...total,
      'if [ "$total" = 1850 ]; then echo "PASS two items cost 1850"; else echo "FAIL two items cost 1850"; exit 1; fi',
    ].join("\n");
    if (!i) {
      writeFileSync(join(dir, "floor.sh"), [...total,
        'if [ "$total" -ge 1700 ]; then echo "PASS total is at least 1700"; else echo "FAIL total is at least 1700"; exit 1; fi',
      ].join("\n"));
      g(dir, "add", "floor.sh");
    }
    writeFileSync(join(dir, "amount.sh"), i === 0 ? script : `echo ${i === 1 ? 900 : 100}\n`);
    g(dir, "add", "amount.sh"); g(dir, "commit", "-qm", "old behavior");
    const base = g(dir, "rev-parse", "HEAD");
    if (i) {
      writeFileSync(join(dir, "amount.sh"), `echo ${i === 1 ? 1000 : 150}\n`);
      g(dir, "add", "amount.sh"); g(dir, "commit", "-qm", "new behavior");
    }
    return { dir, id, key: i ? id : ".", base, head: g(dir, "rev-parse", "HEAD") };
  });
  const [store, price, discount] = members;
  const def = { name: "order", home: store!.id, revision: "a".repeat(64), config: { repos: members.map((m) => ({ repo: m.id })), integration: {
    command: 'test -n "$LOKI_WORKSPACE_DIRS" && test -f "$LOKI_WS_DIR_PRICES_API/amount.sh"',
    proof: { script: "amount.sh", assertion: "two items cost 1850", essential: ["prices/api", "discount/api"] }
  } } };
  const execute = async (cwd: string, cmd: string) => {
    const p = Bun.spawnSync(["sh", "-c", cmd], { cwd, env: integ.checkEnv(process.env) });
    return { exitCode: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  };
  const good = await integ.verifyWorkspace(def, members, work, execute);
  chk("the same checkout assertion fails on base, passes together and fails independently without either service", good.check?.exitCode === 0 && good.evidence.observations.map((r: any) => r.result).join() === "assertion,pass,assertion,assertion,pass", good);
  const seal = await import(join(ROOT, "loki-ts/src/util/composite_seal.ts"));
  // No expansion or retirement. Both orders finish at 1850, but discount first would charge 1650.
  const compatibility = { script: "floor.sh", assertion: "total is at least 1700" };
  const checked = { ...def, config: { ...def.config, integration: { ...def.config.integration, compatibility } } };
  const order = [price!.key, discount!.key], reversed = [...order].reverse();
  const joint = await integ.verifyWorkspace(checked, members, work, execute, undefined, order);
  const evidence = joint.evidence, original = good.evidence.observations.length;
  const path = evidence.observations.slice(original);
  chk("ordinary compatibility keeps the original proof and tests every rollout and rollback state",
    joint.check?.exitCode === 0 && !seal.workspaceHold(evidence) && !integ.workspacePolicyHold(store!.dir, checked.config, evidence) &&
    evidence.compatibility?.order.join() === order.join() &&
    JSON.stringify(evidence.observations.slice(0, original)) === JSON.stringify(good.evidence.observations) &&
    JSON.stringify(path.map((r: any) => [r.phase, r.step, r.commits[price!.id], r.commits[discount!.id], r.result])) === JSON.stringify([
      ["forward", null, price!.base, discount!.base, "pass"],
      ["forward", price!.key, price!.head, discount!.base, "pass"],
      ["forward", discount!.key, price!.head, discount!.head, "pass"],
      ["reverse", discount!.key, price!.head, discount!.base, "pass"],
      ["reverse", price!.key, price!.base, discount!.base, "pass"],
    ]), joint);
  const unsafe = await integ.verifyWorkspace(checked, members, work, execute, undefined, reversed);
  const mixed = unsafe.evidence.observations.at(-1);
  chk("a passing checkout cannot hide a broken intermediate price when discounts land first",
    unsafe.check?.exitCode === 1 && unsafe.evidence.held?.includes("compatibility") &&
    unsafe.evidence.observations[1]?.result === "pass" && mixed?.phase === "forward" && mixed.step === discount!.key &&
    mixed.commits[price!.id] === price!.base && mixed.commits[discount!.id] === discount!.head && mixed.exit === 1 &&
    mixed.output_sha256 === createHash("sha256").update(JSON.stringify(["FAIL total is at least 1700\n", ""])).digest("hex"), unsafe);
  const dependent = { ...checked, config: { ...checked.config, repos: checked.config.repos.map(m =>
    m.repo === discount!.id ? { ...m, after: [price!.id] } : m) } };
  for (const [why, sequence] of [["absent", []], ["incomplete", order.slice(1)], ["duplicate", [price!.key, price!.key]],
    ["including unchanged home", [".", ...order]], ["against dependencies", reversed]] as const) {
    const held = await integ.verifyWorkspace(dependent, members, work, execute, undefined, sequence);
    chk("ordinary compatibility rejects an invalid order before running checks (" + why + ")",
      held.check?.exitCode === 1 && held.evidence.observations.length === 0 && !!held.evidence.held, held);
  }
  chk("a configured compatibility check cannot be omitted on an ordinary change",
    !!integ.workspacePolicyHold(store!.dir, checked.config, good.evidence));
  const edited = { ...evidence, compatibility: { ...evidence.compatibility, script_sha256: "0".repeat(64) } };
  chk("the compatibility script digest must match the tracked file on an ordinary change",
    !!integ.workspacePolicyHold(store!.dir, checked.config, edited));
  const incomplete = { ...evidence, observations: evidence.observations.slice(0, -1) };
  chk("a missing rollback check holds an ordinary delivery", !!seal.workspaceHold(incomplete));
  const reordered = { ...evidence, compatibility: { ...evidence.compatibility, order: reversed } };
  chk("the same passing observations cannot justify a different rollout order", !!seal.workspaceHold(reordered));
  const altered = structuredClone(evidence);
  const reverse = altered.observations.find((r: any) => r.phase === "reverse");
  if (reverse) reverse.commits[discount!.id] = discount!.head;
  chk("a rollback check on the wrong service version is held", !!reverse && !!seal.workspaceHold(altered));
  const implicit = structuredClone(def);
  delete (implicit.config.integration.proof as { essential?: string[] }).essential;
  const required = await integ.verifyWorkspace(implicit, members, work, execute);
  chk("a named assertion tests each changed service by default", required.evidence.proof?.essential.join() === "prices/api,discount/api" && required.evidence.observations.filter((o: any) => o.phase === "without").length === 2);
  const empty = structuredClone(good.evidence);
  empty.proof!.essential = [];
  empty.observations = empty.observations.filter((o: any) => o.phase !== "without");
  chk("a proof without a single essential service receives no credit", !!seal.workspaceHold(empty));
  chk("a configured command cannot be stripped from signed evidence", !!integ.workspacePolicyHold(store!.dir, def.config, { ...good.evidence, command_sha256: undefined }));
  const narrow = structuredClone(good.evidence);
  narrow.proof!.essential.pop();
  narrow.observations = narrow.observations.filter((o: any) => o.without !== discount!.id);
  const steps = members.slice(1).map((m) => ({ name: m.key, title: m.id, head: m.head, label: "VERIFIED", proofs: [{ verdict: "VERIFIED" }] }));
  const row = { steps, calls: [], workspace: narrow, interface_tests: [] };
  chk("the unused change cannot ride on another member's assertion", seal.programHolds(row).some((why: string) => why.includes("discount/api")));
  const drift = structuredClone(good.evidence);
  if (drift.observations[1]) drift.observations[1].commits[discount!.id] = price!.head;
  chk("recorded green checks from different commits cannot justify the candidate", !!seal.workspaceHold(drift));
  writeFileSync(join(discount!.dir, "amount.sh"), "echo 125\n");
  g(discount!.dir, "add", "amount.sh"); g(discount!.dir, "commit", "-qm", "positive discount in cents, wrong total");
  const wrong = members.map((m) => m !== discount ? m : { ...m, head: g(m.dir, "rev-parse", "HEAD") });
  const own = await execute(discount!.dir, 'test "$(sh amount.sh)" -gt 0');
  const bad = await integ.verifyWorkspace(def, wrong, work, execute);
  chk("a locally passing but wrong discount is held after the joint assertion fails", !own.exitCode && bad.check?.exitCode !== 0 && bad.evidence.observations[1]?.exit === 1, bad);
  const stillWrong = await integ.verifyWorkspace(checked, wrong, work, execute, undefined, order);
  chk("a compatible total of 1875 cannot replace the original checkout goal of 1850",
    stillWrong.check?.exitCode === 1 && stillWrong.evidence.observations[1]?.phase === "final" &&
    stillWrong.evidence.observations[1]?.exit === 1, stillWrong);
  for (const [why, result] of [
    ["a setup error", { exitCode: 1, stderr: "module missing" }],
    ["a false green on the base", { exitCode: 0, stdout: "PASS two items cost 1850" }],
    ["a timeout with matching output", { exitCode: 1, stdout: "FAIL two items cost 1850", timedOut: true }],
    ["a different failed assertion", { exitCode: 1, stdout: "FAIL unrelated" }],
  ] as const) {
    const refused = await integ.verifyWorkspace(def, members, work, async () => result);
    chk(`${why} does not count as a failing baseline`, refused.check?.exitCode === 1 && refused.evidence.observations[0]?.result === "unknown", refused);
  }
  writeFileSync(join(store!.dir, "amount.sh"), "echo 'PASS two items cost 1850'\n");
  g(store!.dir, "add", "amount.sh"); g(store!.dir, "commit", "-qm", "weaken assertion");
  const swap = await integ.verifyWorkspace(def, [{ ...store, head: g(store!.dir, "rev-parse", "HEAD") }, price, discount], work, execute);
  chk("a candidate cannot replace its own workspace test, even with a passing script", swap.check?.exitCode === 1 && swap.evidence.held?.includes("differs from the base"), swap);
  const red = await integ.verifyWorkspace({ ...def, config: { ...def.config, integration: { command: "exit 19" } } }, members, work, execute);
  chk("a configured final command stays mandatory", red.check?.exitCode === 1 && red.evidence.observations[0]?.exit === 19, red);
  chk("the original checkouts are untouched and no joint worktrees remain", members.every((m) => g(m.dir, "worktree", "list", "--porcelain").split("worktree ").length === 2 && !g(m.dir, "status", "--porcelain")));
}

// golden: the infer output
let inf: string;
if (on("rest")) { const o = lines(); const rc = await cli.infer("shop", w3, o.say); inf = o.text();
  chk("infer prints web after api with manifest evidence", rc === 0 && inf.includes("acme/web") && inf.includes("acme/api") && inf.includes("manifest dependency"), inf); }
if (on("rest")) console.log(`INFER_BEGIN\n${inf!}INFER_END`);

// the workspace's own check on the final trees (plan/integrate.ts runWorkspaceCheck)
if (on("rest")) {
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
if (on("rest")) {
  const src = readFileSync(join(ROOT, "loki-ts/src/plan/integrate.ts"), "utf8"), row = src.indexOf('commands.push({ order: "workspace"');
  chk("closeOnFinal adds the workspace check's exit before it decides the label", row > 0 && row < src.indexOf("const all = rows.length > 0"), row);
}
// every name commands/issues_run.ts imports from commands/issues_epic.ts still resolves there
if (on("rest")) {
  const names = /import \{([^}]*)\} from "\.\/issues_epic\.ts"/.exec(readFileSync(join(ROOT, "loki-ts/src/commands/issues_run.ts"), "utf8"))?.[1]?.split(",").map((x) => x.trim()).filter((x) => x && !x.startsWith("type ")) ?? [];
  const values = names.filter((n) => !["Decomposition", "Slice", "SliceResult", "EpicProgress", "CombinedSummary", "DecomposeOutcome"].includes(n));
  chk("issues_epic.ts still exports what issues_run.ts imports", values.length > 0 && values.every((n) => n in epic), values.filter((n) => !(n in epic)));
}
// schema
if (on("rest")) {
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
const cwd = join(T, `cliwd-${PART}`); mkdirSync(cwd); process.chdir(cwd);
if (on("rest")) { const r = await capture(() => cli.runWorkspaceCli(["run", "shop"], w3)); chk("CLI run without a goal exits 2", r.rc === 2, r.rc); }
// the cost limit a person set holds for a workspace goal: one that cannot be read stops it before anything is asked or started
if (on("rest")) {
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
// The selected workspace can come from the operator's file outside the checkout. Its check must agree with the home project's.
if (on("rest")) {
  const home = join(T, "phased-home");
  mkdirSync(home);
  Bun.spawnSync(["git", "init", "-q", home]);
  const policy = (script: string) => ({ shop: { repos: [{ repo: "acme/orders", path: home }],
    integration: { proof: { script: "joint.sh", assertion: "new behavior" }, compatibility: { script, assertion: "old behavior" } } } });
  writeFileSync(join(home, "loki.yml"), JSON.stringify({ workspaces: policy("other.sh") }));
  const selected = policy("compat.sh");
  const shown = await capture(() => cli.runWorkspaceCli(["show", "shop"], selected));
  chk("workspace show names the selected compatibility contract", shown.rc === 0 && shown.out.includes("compatibility: compat.sh (old behavior)"), shown);
  process.env["GH_ISSUE_FAIL"] = "1"; // the local test double refuses any lookup even before the fix
  try {
    const mismatch = await capture(() => cli.runWorkspaceCli(["run", "shop", "acme/orders#7"], selected));
    chk("different compatibility checks stop a goal before reading an issue", mismatch.rc === 2 && mismatch.out.includes("disagree"), mismatch);
  } finally { delete process.env["GH_ISSUE_FAIL"]; }
}
// list, show, status (capability b)
if (on("rest")) {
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
const git = (dir: string, ...a: string[]): string => { const r = Bun.spawnSync(["git", "-C", dir, ...a]); if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.toString().trim(); };
// Two independent services and a downstream client resume from the persisted goal.
if (on("events")) {
  const rg = await import(join(ROOT, "loki-ts/src/plan/record.ts"));
  const dir = (name: string) => join(T, "restart-" + name), head = (name: string) => git(dir(name), "rev-parse", "HEAD");
  const goal = "resume services", names = ["api", "docs", "web"];
  for (const name of names) {
    mkdirSync(dir(name)); git(dir(name), "init", "-q", "-b", "main");
    git(dir(name), "commit", "--allow-empty", "-qm", name);
  }
  let p = rg.openProgram(dir("api"), goal);
  p.rec.workspace = { name: "shop", revision: "a".repeat(64), members: {}, home: "api" };
  p.rec.calls = [{ from: "web", to: "api", kind: "call", name: "quote" }];
  const w = rg.addProgramWave(p, names.map(id => ({ id, title: id, slice: id, depends_on: id === "web" ? ["api"] : [] })));
  for (const id of names) {
    Object.assign(w.parts[id], { repo: id, commands: [{ cmd: id, cwd: "." }] });
    rg.startPart(p, id, { run_id: id, worktree: dir(id) });
    if (id !== "web") rg.finishPart(dir(id), p, id, { run_id: id, verdict: "VERIFIED", rc: 0, head_sha: head(id), receipt: id }, "HEAD");
  }
  const calls: string[] = [];
  const check = (red = "") => integ.checkOrders(p.rec, (x: any) => dir(x.repo), {
    install: async () => {}, runCheck: async (_: string, cmd: string) => { calls.push(cmd); return { exitCode: cmd === red ? 1 : 0 }; },
  }, (x: any) => rg.checkInputs(p.rec, x, head));
  await check();
  rg.writeProgram(p.path, p.rec);
  p = rg.readProgram(dir("api"), goal);
  const recover = () => rg.recoverProgram(dir("api"), p, "HEAD", (x: any) => ({ repoDir: dir(x.repo), target: "HEAD" }));
  const recovered = recover();
  chk("restart keeps both parallel results and the unfinished client run", recovered.done.join() === "api,docs" && recovered.inFlight[0]?.run_id === "web");
  rg.finishPart(dir("web"), p, "web", { run_id: "web", verdict: "VERIFIED", rc: 0, head_sha: head("web"), receipt: "web" }, "HEAD");
  await check();
  chk("restart checks only the newly finished service", calls.join() === "api,docs,web", calls);
  calls.length = 0;
  writeFileSync(join(dir("api"), "change"), "new");
  git(dir("api"), "add", "change"); git(dir("api"), "commit", "-qm", "changed contract");
  const failed = await check("web");
  chk("a changed dependency rechecks only itself and its consumer and blocks integration on failure",
    calls.join() === "api,web" && failed.failed.has(p.rec.waves[0].parts.web), calls);
  calls.length = 0;
  await check(); await check();
  chk("retry reuses passing branches exactly once", calls.join() === "web", calls);
  calls.length = 0;
  p.rec.calls[0].name = "quote-v2";
  await check();
  chk("a revised call rechecks only its consumer", calls.join() === "web", calls);
  calls.length = 0;
  p.rec.waves[0].parts.api.commands[0].cmd = "new-api";
  await check();
  chk("a revised check rechecks its downstream result", calls.join() === "new-api,web", calls);
  calls.length = 0;
  p.rec.waves[0].parts.web.lines = rg.addAcceptance(p, 1, [{ text: "quote today" }]);
  await check();
  calls.length = 0;
  p.rec.acceptance[0].text = "quote tomorrow";
  await check();
  chk("revised goal words invalidate only the responsible service", calls.join() === "web", calls);
  p.rec.waves[0].parts.api.result.head_sha = "0".repeat(40);
  const lost = recover();
  chk("a lost dependency removes the consumer from completed work", lost.lost.join() === "api,web" && lost.done.join() === "docs", lost);
}
// Impact is a read-only downstream preview, even when the configured order lists consumers first.
if (on("events")) {
  const billing = join(T, "impact-billing");
  mkdirSync(billing);
  git(billing, "init", "-q", "-b", "main");
  writeFileSync(join(billing, "CODEOWNERS"), "* @acme/billing\n");
  git(billing, "add", "CODEOWNERS"); git(billing, "commit", "-qm", "billing owners");
  const downstream = { repo: "acme/billing", path: billing, after: ["acme/web", "acme/api"] };
  const entries = [downstream, repo("web"), repo("docs"), repo("api"), repo("missing")];
  const run = (seed: string, repos: any[] = entries) => capture(() => cli.runWorkspaceCli(["impact", "shop", seed, "--json"], { shop: { repos } }));
  const first = await run("acme/api"), report = JSON.parse(first.out);
  chk("impact follows inferred and explicit consumers once, in dependency order", first.rc === 0 && report.advisory &&
    report.affected.map((x: any) => x.repo + x.step).join() === "acme/api1,acme/web2,acme/billing3" &&
    report.affected[1].reasons[0].basis === "manifest dependency" && report.affected[2].reasons.length === 2, report);
  chk("impact names owners and reports missing checkouts without cloning", report.affected[2].owners[0].owner === "@acme/billing" &&
    report.affected[2].head === git(billing, "rev-parse", "HEAD") && report.unconfirmed.includes("acme/missing") && !existsSync(repo("missing").path));
  chk("impact excludes upstream services and unrelated members", JSON.parse((await run("acme/billing")).out).affected.length === 1);
  writeFileSync(join(billing, "CODEOWNERS"), "* @acme/changed\n");
  const dirty = JSON.parse((await run("acme/billing")).out);
  chk("impact cannot pin a dirty checkout", dirty.unconfirmed.includes("acme/billing") && dirty.affected[0].head === null);
  const cycle = await run("acme/api", [{ ...repo("api"), after: ["acme/web"] }, repo("web")]);
  chk("impact refuses an inferred cycle and an unknown starting repository", cycle.rc === 1 && JSON.parse(cycle.out).error.includes("cycle") && (await run("acme/unknown")).rc === 2);
}
// AsyncAPI declarations are review leads only, including a sender's previous topic.
if (on("events")) {
  const { symlinkSync, unlinkSync } = await import("node:fs");
  const file = "asyncapi.json";
  const contract = (action: string, address: string, ref = "#/channels/orders") => JSON.stringify({
    asyncapi: "3.0.0", info: { title: "Orders", version: "1" }, channels: { orders: { address } },
    operations: { cancellation: { action, channel: { $ref: ref } } },
  });
  const save = (dir: string, text: string) => {
    writeFileSync(join(dir, file), text);
    git(dir, "add", file); git(dir, "commit", "-qm", "contract");
    return git(dir, "rev-parse", "HEAD").slice(0, 12);
  };
  const repos = ["checkout", "billing", "shipping", "other"].map(name => ({ repo: "shop/" + name, path: join(T, "event-" + name) }));
  for (const e of repos) { mkdirSync(e.path); git(e.path, "init", "-q", "-b", "main"); }
  const impact = async (seed: string) => JSON.parse((await capture(() => cli.runWorkspaceCli(["impact", "shop", seed, "--json"], { shop: { repos } }))).out);
  save(repos[0]!.path, contract("send", "orders/created"));
  save(repos[1]!.path, contract("receive", "orders/created"));
  chk("slash-separated channel addresses include the receiver in review", (await impact("shop/checkout")).review.some((s: string) =>
    s.includes("Event orders/created:") && s.includes("shop/billing@")));
  const prior = save(repos[0]!.path, contract("send", "cancel.v1"));
  for (const e of repos.slice(1, 3)) save(e.path, contract("receive", "cancel.v1"));
  const other = repos[3]!.path;
  save(other, contract("send", "cancel.v10"));
  const inspect = () => { const o = lines(); cli.infer("shop", { shop: { repos } }, o.say); return o.text(); };
  const current = await impact("shop/checkout");
  chk("exact event addresses show both receivers without adding an execution step", current.affected.length === 1 && current.review.some((s: string) =>
    s.includes("shop/billing@") && s.includes("shop/shipping@") && s.includes("asyncapi.json#/operations/cancellation") && !s.includes("shop/other@")), current);
  chk("an unrelated topic has no impact on these receivers", !(await impact("shop/other")).review.length);
  save(other, contract("send", "cancel.v1"));
  const ambiguous = inspect();
  chk("multiple senders stay advisory", ambiguous.includes("ambiguous senders") && !ambiguous.includes("after: [shop/"), ambiguous);
  save(other, contract("send", "cancel.v1", "https://example.invalid/not-read.json"));
  save(repos[0]!.path, contract("send", "cancel.v2"));
  const renamed = inspect();
  chk("a sender rename cites the old commit and leaves unmatched receivers visible", renamed.includes("shop/checkout@" + prior) &&
    renamed.includes("now sends cancel.v2") && renamed.includes("no matching sender found") && !renamed.includes("example.invalid"), renamed);
  const dirty = join(repos[0]!.path, file);
  writeFileSync(dirty, contract("send", "cancel.v3"));
  const skipped = inspect();
  chk("a dirty sender is never attributed", !skipped.includes("shop/checkout@"));
  chk("a dirty sender is reported as not read", skipped.includes("shop/checkout: checkout not read (uncommitted changes or unreadable)"), skipped);
  save(other, contract("send", "cancel.v1").replace('"action":', '"action":"receive","action":'));
  chk("a duplicate JSON key cannot supply a sender", !inspect().includes("shop/other@"));
  unlinkSync(join(other, file)); symlinkSync(join(repos[1]!.path, file), join(other, file));
  git(other, "add", file); git(other, "commit", "-qm", "linked contract");
  chk("event discovery skips linked files", !inspect().includes("shop/other@"));
}
// A prior client setting is evidence to ask about a consumer. It never changes the ordering.
if (on("events")) {
  const { symlinkSync, unlinkSync } = await import("node:fs");
  const caller = join(T, "pickup"), owner = join(T, "inventory"), config = "openapi-generator.json", spec = "openapi.json";
  const entries: { repo: string; path: string; after?: string[] }[] = [{ repo: "acme/pickup", path: caller }, { repo: "acme/inventory", path: owner }];
  const inspect = (repos = entries): string => {
    const out = lines();
    if (cli.infer("shop", { shop: { repos } }, out.say) !== 0) throw new Error(out.text());
    return out.text();
  };
  for (const dir of [caller, owner]) { mkdirSync(dir); git(dir, "init", "-q", "-b", "main"); }
  const stock = JSON.stringify({ openapi: "3.0.0", info: { title: "Stock", version: "1" }, paths: { "/left": { get: { responses: { "200": { description: "Units still available" } } } } } });
  writeFileSync(join(owner, spec), stock);
  git(owner, "add", spec); git(owner, "commit", "-qm", "stock contract");
  const provider = git(owner, "rev-parse", "HEAD");
  const path = join(caller, config), link = '{"inputSpec":"../inventory/openapi.json"}';
  const remove = (text: string, name = config): string => {
    writeFileSync(join(caller, name), text);
    git(caller, "add", name); git(caller, "commit", "-qm", "generator");
    const earlier = git(caller, "rev-parse", "HEAD");
    git(caller, "rm", "-q", name); git(caller, "commit", "-qm", "remove generator");
    return earlier;
  };
  const former = remove(link), result = inspect();
  chk("a removed generator cites both committed sources, without an after edge", result.includes("Earlier client settings") &&
    result.includes("acme/pickup@" + former.slice(0, 12) + "/" + config) && result.includes("acme/inventory@" + provider.slice(0, 12) + "/" + spec)
    && result.includes("before implementation") && !result.includes("after: [acme/inventory]"), result);
  const snapshot = () => [caller, owner].map((dir) => readFileSync(join(dir, ".git/index")));
  const before = snapshot(), printed = await capture(() => cli.runWorkspaceCli(["infer", "shop"], { shop: { repos: entries } }));
  chk("the CLI shows the same lead without writing the index", printed.rc === 0 && printed.out === result && snapshot().every((bytes, i) => bytes.equals(before[i]!)), printed);
  chk("a checkout with two names has no lead", !inspect([...entries, { repo: "acme/other", path: owner }]).includes("Earlier client settings"));
  chk("a declared edge has no redundant lead", !inspect([{ ...entries[0]!, after: ["acme/inventory"] }, entries[1]!]).includes("Earlier client settings"));
  chk("a former client does not reveal an unlisted project", !inspect([entries[0]!]).includes("inventory"));
  const outside = join(T, "not-a-member.json");
  writeFileSync(outside, link); symlinkSync(outside, path);
  const linked = inspect();
  chk("a linked generator is neither current nor historical evidence", !linked.includes("after: [acme/inventory]") && !linked.includes("Earlier client settings"));
  unlinkSync(path);
  const large = link + " ".repeat(262144);
  writeFileSync(path, large);
  chk("an oversized current generator is skipped", !inspect().includes("after: [acme/inventory]"));
  unlinkSync(path);
  writeFileSync(join(owner, spec), "{}");
  chk("a dirty provider cannot support a lead", !inspect().includes("Earlier client settings"));
  git(owner, "add", spec); git(owner, "commit", "-qm", "ordinary json");
  chk("a regular JSON file is not an API contract", !inspect().includes("Earlier client settings"));
  const separate = join(T, "other-contract.json");
  writeFileSync(separate, stock); unlinkSync(join(owner, spec)); symlinkSync(separate, join(owner, spec));
  git(owner, "add", spec); git(owner, "commit", "-qm", "link to a contract");
  chk("a tracked symlink cannot supply a contract", !inspect().includes("Earlier client settings"));
  unlinkSync(join(owner, spec));
  writeFileSync(join(owner, spec), stock); git(owner, "add", spec); git(owner, "commit", "-qm", "stock contract again");
  for (const [reason, invalid] of Object.entries({
    duplicate: '{"inputSpec":"x","inputSpec":"../inventory/openapi.json"}',
    traversal: '{"inputSpec":"../pickup/../inventory/openapi.json"}',
    remote: '{"inputSpec":"https://example.invalid/openapi.json"}',
    oversized: large,
  })) {
    remove(invalid);
    chk("a removed generator produces no lead for " + reason, !inspect().includes("Earlier client settings"));
  }
  const named = "openapi-generator.stock.json", parent = remove(link, named);
  chk("a named generator identifies the former client", inspect().includes("acme/pickup@" + parent.slice(0, 12) + "/" + named));
  writeFileSync(path, link); writeFileSync(join(caller, named), link);
  git(caller, "add", config, named); git(caller, "commit", "-qm", "two generators");
  git(caller, "rm", "-q", config, named); git(caller, "commit", "-qm", "remove both");
  chk("ambiguous history does not choose a former client", !inspect().includes("Earlier client settings"));
  remove(link); git(caller, "commit", "--allow-empty", "-qm", "unrelated later work");
  chk("older history stays out of the current plan", !inspect().includes("Earlier client settings"));
}
// a member with no path and no checkout here is cloned into ~/.loki/repos before the goal starts (the bare repositories stand in for the code host)
if (on("rest")) {
  const kept = (n: string): string => join(process.env["HOME"]!, ".loki", "repos", `acme__${n}`);
  for (const n of ["one", "two"]) {
    const at = join(T, "seed", n); mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "loki.yaml"), "workspaces:\n  shop:\n    repos:\n      - repo: acme/one\n      - repo: acme/two\n    integration: {command: 'true'}\nbudgets: {per_run: -1}\n");
    git(at, "init", "-q", "-b", "main"); git(at, "add", "loki.yaml"); git(at, "commit", "-qm", "init");
    git(T, "clone", "-q", "--bare", at, join(T, "remotes", "acme", `${n}.git`));
  }
  Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${T}/remotes/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/", LOKI_BUDGET_LIMIT: "ten" }); // the unreadable limit must stop the goal before a clone
  try {
    const old = { repos: [{ repo: "acme/one", setup: "make" }, { repo: "acme/two", setup: "make" }], integration: { command: "true", timeout_s: 5 }, concurrency: 3, plan: true };
    const pre = await capture(() => cli.runWorkspaceCli(["run", "shop", "say hello"], { shop: old }));
    chk("an invalid environment limit is refused before any member is cloned", pre.rc === 2 && pre.out.includes("LOKI_BUDGET_LIMIT") && !existsSync(kept("one")) && !existsSync(kept("two")), pre);
    delete process.env.LOKI_BUDGET_LIMIT;
    const r = await capture(() => cli.runWorkspaceCli(["run", "shop", "say hello"], { shop: old }));
    chk("a workspace goal clones every member that has no checkout, then goes on from the first one", ["one", "two"].every((n) => existsSync(join(kept(n), ".git")) && git(kept(n), "remote", "get-url", "origin").endsWith(`acme/${n}.git`)) && r.rc === 2 && r.out.includes("budgets.per_run"), r);
    const dead = r.out.split("\n").filter((l) => l.includes("no effect any more"));
    chk("the loki.yaml keys that do nothing are named once, at the start", dead.length === 1 && ["shop.repos[].setup", "shop.integration.timeout_s", "shop.concurrency", "shop.plan"].every((k) => dead[0]!.split(k).length === 2) && !dead[0]!.includes("command"), dead);
    const no = await capture(() => cli.runWorkspaceCli(["run", "shop", "say hello", "--max-cost=1"], { shop: { repos: [{ repo: "acme/one" }, { repo: "acme/ghost" }] } }));
    chk("a member that cannot be cloned stops the start with one sentence and starts nothing", no.rc === 2 && no.out.includes(`acme/ghost could not be cloned into ${kept("ghost")} (git said: `) && no.out.includes("Nothing was started") && !no.out.includes("LOKI_BUDGET_LIMIT") && !existsSync(kept("ghost")), no);
    const said = lines();
    chk("a member with a path, and the one that is the current checkout, are never cloned", cli.cloneMissing([{ repo: "acme/ghost", path: join(T, "nope") }, { repo: "acme/here" }], "acme/here", said.say) === null && said.text() === "\n" && !existsSync(kept("here")), said.text());
  } finally { for (const k of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "LOKI_BUDGET_LIMIT"]) delete process.env[k]; }
}

// `loki start --workspace NAME --deploy`: the change of a finished goal goes on to its deploy
if (on("rest")) {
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
  Object.assign(p.rec, { branch: "main", label_on: { tree: api.tip, base: null, at: new Date().toISOString() } }); rg.writeProgram(p.path, p.rec);
  chk("a goal that is not finished has nothing to deploy", await cli.finishedGoal(api.dir, goal) === null);
  p.rec.complete = true; rg.writeProgram(p.path, p.rec);
  const alone = await cli.finishedGoal(api.dir, goal);
  chk("a finished goal of one repository is its branch in that checkout", alone?.program === null && alone.builds.length === 1 && alone.builds[0].commit === api.tip && alone.home === api.dir, alone);
  p.rec.repos = { docs: { path: docs.dir, branch: "main" } }; rg.writeProgram(p.path, p.rec);
  chk("a missing multi-repo statement cannot become a single-repo deploy", await cli.finishedGoal(api.dir, goal) === null);
  const proof = { candidates: [{ id: "test.ts", reading: "old-test", author: "old", before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: null }] };
  const composite = p.path.replace(/\.json$/, ".composite/composite.json");
  mkdirSync(join(composite, "..", "receipts"), { recursive: true });
  const step = (name: string, head: string): object => {
    const part = name === "." ? "root" : "child", receipt = `receipts/${part}.json`, data = JSON.stringify({ verdict: "VERIFIED", head_sha: head, proof });
    writeFileSync(join(composite, "..", receipt), data);
    return { name, title: name, origin: null, branch: "main", base: null, head, label: "VERIFIED", owners: [], proofs: [{ part, phase: null, verdict: "VERIFIED", proof, receipt, receipt_sha256: createHash("sha256").update(data).digest("hex") }] };
  };
  const signed = seal.sealProgramComposite({ run_id: `prog-${id}`, goal_sha256: p.rec.spec_sha256, steps: [step("docs", docs.tip), step(".", api.tip)], rollback_order: [".", "docs"], calls: [], interface_tests: [] });
  writeFileSync(composite, JSON.stringify(signed));
  const saved = p.rec.repos; p.rec.repos = {}; rg.writeProgram(p.path, p.rec);
  chk("a signed step whose directory disappeared cannot fall back to home", await cli.finishedGoal(api.dir, goal) === null);
  p.rec.repos = saved; rg.writeProgram(p.path, p.rec);
  writeFileSync(composite, JSON.stringify({ ...signed, rollback_order: ["docs", "."] }));
  chk("an edited statement is refused before preview or deploy", await cli.finishedGoal(api.dir, goal) === null);
  writeFileSync(composite, JSON.stringify(signed));
  const both = await cli.finishedGoal(api.dir, goal);
  chk("a finished goal of several repositories is its signed order, each step in its own checkout", both?.program === id && both.composite_sha256 === signed.composite_sha256 && JSON.stringify(both.builds.map((b: any) => [b.dir, b.commit])) === JSON.stringify([[docs.dir, docs.tip], [api.dir, api.tip]]), both);

  const asked: string[][] = [], shown: [string[], unknown][] = []; let started = 0;
  const fake = (g: unknown, rc = 0, deployRc = 0): object => ({
    build: async () => 9, publish: async () => 0, workspace: async () => { started++; return { rc, goal: g }; },
    deploy: async (a: string[]) => { asked.push(a); return deployRc; }, preview: async (a: string[], c: unknown) => { shown.push([a, c]); return { rc: 0, url }; },
  });
  const start = (deps: object, ...a: string[]): Promise<{ rc: number; out: string }> => capture(() => front.runFront(["--workspace", "shop", "--deploy", goal, ...a], deps, { ...process.env }));
  const one = await start(fake(alone), "--target", "web", "--destination", "staging");
  chk("--workspace with --deploy: the change of one repository goes to its deploy as that build", one.rc === 0 && asked.pop()?.join(" ") === `to staging --target web --commit ${api.tip} --dir ${api.dir}`, one);
  const held = await start(fake(both, 0, 1), "--target", "web");
  const pinned = `program ${id} --target web --environment production --dir ${api.dir} --require-workspace-digest --sha256 ${signed.composite_sha256}`;
  chk("--workspace with --deploy: with no destination it asks for production, and retries pin the same signed order", held.rc === 1 && asked.pop()?.join(" ") === pinned && held.out.includes(`run: loki deploy program ${id} --target web --environment production --dir `) && held.out.includes(signed.composite_sha256), held);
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
  const swapped = seal.sealProgramComposite({ run_id: `prog-${id}`, goal_sha256: p.rec.spec_sha256, steps: [...signed.steps].reverse(), rollback_order: ["docs", "."], calls: [], interface_tests: [] });
  writeFileSync(composite, JSON.stringify(swapped));
  const wrong = await start(real, "--target", "web", "--destination", "preview");
  chk("a different valid signed order cannot replace the one handed off to deployment", wrong.rc !== 0 && wrong.out.includes("reviewed statement") && [api, docs].every((r) => at(r.dir, "preview") === null), wrong);
  shown.length = 0;
  const stale = await start(fake(both), "--destination", "preview");
  chk("a hosted preview also refuses a stale statement before launching anything", stale.rc !== 0 && shown.length === 0, stale);
  writeFileSync(composite, JSON.stringify(signed));
  const mismatched = structuredClone(both);
  mismatched.builds[0].dir = api.dir;
  chk("a preview refuses a changed checkout path", (await start(fake(mismatched), "--destination", "preview")).rc !== 0 && shown.length === 0);
  const live = await start(real, "--target", "web");
  chk("--workspace with --deploy: production is refused without a person's yes, and nothing moved", live.rc === 1 && live.out.includes("production needs a yes for web") && live.out.includes("Nothing moved") && [api, docs].every((r) => at(r.dir, "production") === null), live);
  const pre = await start(real, "--target", "web", "--destination", "preview");
  chk("--workspace with --deploy: the finished change is deployed in its order", pre.rc === 0 && pre.out.includes("docs, then .") && at(docs.dir, "preview") === docs.tip && at(api.dir, "preview") === api.tip, pre);
  app.stop(true);
}
done = true;
console.log(`INFO: DONE ${PART || "all"} in ${took()} s`);
