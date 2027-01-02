import "./home-guard.ts";
// Build two real Git histories and measure the compatibility of each mixed and reversed artifact set without invoking repository commands.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateDelivery } from "../../../loki-ts/src/workspace/delivery.ts";

const root = join(process.argv[2]!, "delivery-" + randomUUID());
mkdirSync(root);
const file = join(root, "evidence.json");
const config = `schemaVersion: "0.2.0"
name: checkout
networkPolicy: {}
workerDefaults: {model: unbound}
repositories:
  - {owner: shop, name: orders}
  - {owner: partner, name: warehouse}
x-autonomi:
  profile: 1
  scopeRef: demo/shop/orders
  autonomy: {requestedMode: observe}
  services:
    orders: {repo: shop/orders, ownerRef: shop-team, provides: [events]}
    worker: {repo: partner/warehouse, consumes: [events]}
    archive: {repo: partner/warehouse, consumes: [events]}
  contracts:
    events: {kind: asyncapi, source: orders, path: events.yaml, compatibility: backward, coverageRef: registry, replayEvidenceRef: retained}
  verification:
    checkSource: protected-base
    evidenceTTLSeconds: 600
    checks:
      outcome: {kind: outcome, repo: shop/orders, script: tests/ship, assertion: Ship only ready orders.}
      restore: {kind: recovery, repo: partner/warehouse, script: tests/restore, assertion: Read retained events.}
  delivery:
    inventoryRef: releases
    rollout: [orders, worker, archive]
    strategy: rolling
    recovery: verify-reverse-or-hold
    environments:
      stage: {targetRef: preview}
`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function build(repo: string, versions: string[]) {
  const dir = join(root, repo);
  mkdirSync(dir, {recursive: true});
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=test", "-c", "user.email=t@example.test",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {encoding: "utf8"}).trim();
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/" + repo + ".git");
  return versions.map(version => {
    writeFileSync(join(dir, "fields.txt"), version);
    git("add", "fields.txt");
    git("commit", "-q", "-m", "Update fields");
    const fields = git("show", "HEAD:fields.txt");
    return { artifact: "sha256:" + sha(repo + "/" + fields), revision: git("rev-parse", "HEAD") };
  });
}
const orders = build("shop/orders", ["ready", "ready state"]);
const workers = build("partner/warehouse", ["ready", "state ready"]);
const [oldA, newA] = [orders[0]!, orders[1]!], [oldB, newB] = [workers[0]!, workers[1]!];
const deployed = { orders: oldA, worker: oldB, archive: oldB };
const candidate = { orders: newA, worker: newB, archive: newB };
const heads = [["shop/orders", newA.revision], ["partner/warehouse", newB.revision]];
const now = Date.now();
const time = (seconds: number) => new Date(now + seconds * 1000).toISOString();
const state = {...deployed};
const path = ["orders", "worker", "archive", "archive", "worker", "orders"] as const;
const fields = (repo: string, revision: string) => execFileSync("git", ["-C", join(root, repo), "show", revision + ":fields.txt"], {encoding: "utf8"}).trim().split(" ");
const steps = path.map((id, i) => {
  state[id] = i < 3 ? candidate[id] : deployed[id];
  const produced = fields("shop/orders", state.orders.revision);
  const compatible = (name: "worker" | "archive", event: string[]) =>
    fields("partner/warehouse", state[name].revision).some(field => event.includes(field));
  const replayed = compatible("archive", ["ready"]);
  return { service: id, direction: i < 3 ? "forward" : "reverse", at: time(i - 20),
    artifacts: Object.fromEntries(Object.entries(state).map(([key, row]) => [key, row.artifact])),
    checks: [
      {id:"outcome", sha256:sha(compatible.toString()), status:compatible("worker", produced) ? "pass" : "fail"},
      {id:"restore", sha256:sha("archive:" + compatible.toString()), status:replayed ? "pass" : "fail"},
    ], replays: [{contract:"events", consumer:"archive", status:replayed ? "pass" : "fail"}],
  };
});
const proof = { schema:"autonomi.delivery/1", configSha256:sha(config), inventoryRef:"releases", environment:"stage",
  observedAt:time(-30), recheckedAt:time(-5), deployed, candidate, current:deployed, steps,
  coverage:{events:{ownerRef:"shop-team", coverageRef:"registry", confirmedAt:time(-120), expiresAt:time(600),
    active:["worker"], dormant:["archive"], observed:["worker"], retained:["archive"], replayEvidenceRef:"retained"}}
};
const raw = JSON.stringify(proof);
writeFileSync(file, raw);
writeFileSync(join(root,"factory.yaml"), config);
const good = evaluateDelivery(file, config, heads);
assert.ok(good.passed, JSON.stringify(good));
assert.equal(good.steps, 6);
assert.equal(good.replays, 6);
assert.equal(good.evidenceSha256, sha(raw));
assert.equal(good.basis, "operator-supplied");
const shared = structuredClone(proof);
shared.candidate.archive = { ...newB, artifact: oldB.artifact };
shared.steps = shared.steps.filter(s => s.service !== "archive");
writeFileSync(file, JSON.stringify(shared));
const sameArchive = evaluateDelivery(file, config, heads);
assert.ok(sameArchive.passed && sameArchive.steps === 4, JSON.stringify(sameArchive));
writeFileSync(file, raw);
assert.ok(!evaluateDelivery(file, config + "\n", heads).passed);
assert.ok(!evaluateDelivery(file, config, heads.slice(0,1)).passed);
assert.ok(!evaluateDelivery(file, config, [heads[0]!, heads[0]!]).passed);
symlinkSync(file, file + ".link");
assert.ok(!evaluateDelivery(file + ".link", config, heads).passed);
let cases = 0;
function hold(change: (p: typeof proof) => void, pattern: RegExp) {
  const p = JSON.parse(raw) as typeof proof;
  change(p);
  writeFileSync(file, JSON.stringify(p));
  const result = evaluateDelivery(file, config, heads);
  assert.equal(result.passed, false);
  assert.match(result.reasons.join(), pattern);
  cases++;
}
hold(p => { p.inventoryRef = "wrong"; }, /Inventory/);
hold(p => { p.environment = "live"; }, /environment/);
hold(p => { p.observedAt = time(-800); }, /expired/);
hold(p => { p.recheckedAt = time(120); }, /future/);
hold(p => { p.steps[1]!.at = time(-29); }, /time/);
hold(p => { p.steps[1]!.at = "2024-02-30T00:00:00Z"; }, /time/);
hold(p => { p.current.worker.revision = newB.revision; }, /drift/);
hold(p => { p.current.orders.artifact = newA.artifact; }, /drift/);
hold(p => { p.candidate.orders.revision = oldA.revision; }, /Stale/);
hold(p => { p.candidate.archive.artifact = "latest"; }, /Invalid/);
hold(p => { Reflect.deleteProperty(p.current, "worker"); }, /service/);
hold(p => { Reflect.deleteProperty(p.coverage, "events"); }, /coverage/);
hold(p => { p.coverage.events.confirmedAt = time(-3); }, /owner/);
hold(p => { p.coverage.events.expiresAt = time(-1); }, /Expired/);
hold(p => { p.coverage.events.ownerRef = "someone"; }, /owner/);
hold(p => { p.coverage.events.coverageRef = "other"; }, /owner/);
hold(p => { p.coverage.events.observed.push("unknown"); }, /coverage/);
hold(p => { p.coverage.events.dormant = []; }, /coverage/);
hold(p => { p.coverage.events.retained.push("unknown"); }, /coverage/);
hold(p => { p.coverage.events.observed.push("archive"); }, /coverage/);
hold(p => { p.coverage.events.active.push("worker"); }, /consumer/);
hold(p => { p.coverage.events.replayEvidenceRef = "wrong"; }, /replay/);
hold(p => { p.steps.pop(); }, /every/);
hold(p => { p.steps.reverse(); }, /transition/);
hold(p => { p.steps[2]!.checks.pop(); }, /Incomplete/);
hold(p => { p.steps[3]!.checks[0]!.sha256 = sha("edited"); }, /changed/);
hold(p => { p.steps[4]!.checks[1]!.id = "outcome"; }, /invalid/);
hold(p => { p.steps[5]!.artifacts.orders = newA.artifact; }, /mixed/);
hold(p => { p.steps[0]!.artifacts.archive = newB.artifact; }, /mixed/);
hold(p => { p.steps[1]!.replays.pop(); }, /Incomplete/);
hold(p => { p.steps[2]!.replays[0]!.consumer = "worker"; }, /replay/);
hold(p => { p.steps[4]!.replays[0]!.status = "fail"; }, /replay/);
for (const step of [0, 5]) for (const status of ["fail","timeout","not-run"]) hold(p => { p.steps[step]!.checks[0]!.status = status; }, /Failed/);
writeFileSync(file, raw.replace('"status":"pass"', '"status":"fail","sta\\u0074us":"pass"'));
assert.match(evaluateDelivery(file, config, heads).reasons.join(), /Duplicate/);
writeFileSync(file, raw);
console.log(`factory delivery: verified six transition comparisons over two Git histories, ${cases} mutation holds and file controls`);
