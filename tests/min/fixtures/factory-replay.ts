import "./home-guard.ts";
// Paired controls exercise the same local evidence comparator as workspace factory.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runComparison, compareReplay, evaluateReplay } from "../../../loki-ts/src/workspace/replay.ts";

const config = `schemaVersion: "0.2.0"
name: orders
networkPolicy: {}
workerDefaults: {model: unbound}
repositories:
  - {owner: org, name: api}
  - {owner: partner, name: worker}
x-autonomi:
  profile: 1
  scopeRef: demo/shop/orders
  autonomy: {requestedMode: observe}
  verification:
    checkSource: protected-base
    checks:
      once: {kind: outcome, repo: org/api, script: tests/joint.sh, assertion: One refund.}
      ordinary: {kind: regression, repo: partner/worker, script: checks/ship.sh, assertion: Normal orders ship.}
`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const api = "a".repeat(40), worker = "b".repeat(40), old = "c".repeat(40);
const candidate = { "org/api": api, "partner/worker": worker };
const heads = Object.entries(candidate);
const once = { id: "once", sha256: sha("same outcome check"), status: "pass" };
const ordinary = { id: "ordinary", sha256: sha("ordinary check"), status: "pass" };
const proof = {
  schema: "autonomi.replay/1",
  configSha256: sha(config),
  before: { revisions: { ...candidate, "org/api": old }, checks: [{ ...once, status: "fail" }, ordinary] },
  after: { revisions: candidate, checks: [ordinary, once] },
};
const raw = JSON.stringify(proof);
const good = compareReplay(raw, config, heads);
assert.deepEqual(good, { passed: true, reasons: [], basis: "operator-supplied", evidenceSha256: sha(raw),
  changed: ["org/api"], reproduced: ["once"], checkCount: 2 });
let cases = 0;
function reject(payload: string, match: RegExp, root = heads) {
  const got = compareReplay(payload, config, root);
  assert.equal(got.passed, false);
  assert.match(got.reasons.join(","), match);
  cases++;
}
function hold(edit: (r: typeof proof) => void, pattern: RegExp) {
  const r = JSON.parse(raw) as typeof proof;
  edit(r);
  reject(JSON.stringify(r), pattern);
}
hold(r => { r.schema = "autonomi.replay/2"; }, /report/);
hold(r => { r.configSha256 = sha(config + " "); }, /different/);
hold(r => { r.before.revisions["org/api"] = api; }, /identical/);
hold(r => { r.after.revisions["partner/worker"] = old; }, /stale/);
hold(r => { r.before.revisions["partner/worker"] = "0".repeat(40); }, /Invalid/);
hold(r => { Reflect.deleteProperty(r.before.revisions, "partner/worker"); }, /repository/);
hold(r => { Object.assign(r.after.revisions, { extra: api }); }, /repository/);
hold(r => { r.before.checks[0]!.status = "pass"; r.before.checks[1]!.status = "fail"; }, /No outcome/);
hold(r => { r.before.checks[0]!.status = "pass"; r.after.checks[1]!.status = "fail"; }, /failed/);
hold(r => { r.after.checks[0]!.status = "fail"; }, /failed/);
hold(r => { r.before.checks[0]!.sha256 = sha("edited"); }, /changed/);
hold(r => { r.before.checks[0]!.sha256 = "0".repeat(64); }, /malformed/);
for (const stage of ["before", "after"] as const) {
  hold(r => { r[stage].checks.pop(); }, /exactly once/);
  hold(r => { r[stage].checks[1] = r[stage].checks[0]!; }, /duplicate/);
  hold(r => { r[stage].checks[0]!.id = "extra"; }, /Unknown/);
  for (const status of ["skipped", "timeout", "error", "unknown"]) hold(r => { r[stage].checks[0]!.status = status; }, /inconclusive/);
}
reject(raw, /unique/, [heads[0]!, heads[0]!]);
reject(raw, /entire/, heads.slice(0, 1));
reject(raw.replace('"status":"fail"', '"status":"pass","sta\\u0074us":"fail"'), /Duplicate/);
reject(raw.slice(0, -1), /parse/);
reject(" ".repeat(1024 * 1024 + 1), /larger/);
assert.ok(!compareReplay(raw, config, [["org/api", null], heads[1]!]).passed);
const dir = process.argv[2];
if (dir) {
  const file = join(dir, "replay-" + randomUUID()), link = file + ".link";
  assert.ok(!evaluateReplay(file, config, heads).passed);
  writeFileSync(file, raw, { flag: "wx" });
  try {
    assert.deepEqual(evaluateReplay(file, config, heads), good);
    symlinkSync(file, link);
    try { assert.ok(!evaluateReplay(link, config, heads).passed); } finally { unlinkSync(link); }
    writeFileSync(file, Buffer.from([255]));
    assert.ok(!evaluateReplay(file, config, heads).passed);
    writeFileSync(file, Buffer.alloc(1024 * 1024 + 1));
    assert.ok(!evaluateReplay(file, config, heads).passed);
  } finally { unlinkSync(file); }
}
if (dir) {
  const root = realpathSync(dir), file = join(root, "probe-" + randomUUID());
  const beforeDir = file + "-old", afterDir = file + "-new";
  mkdirSync(beforeDir); mkdirSync(afterDir);
  const before = { dirs: { "org/api": beforeDir, "partner/worker": beforeDir }, revisions: Object.entries(proof.before.revisions) };
  const after = { dirs: { "org/api": afterDir, "partner/worker": afterDir }, revisions: heads };
  const execute = () => runComparison(file, config, before, after);
  const check = `case "$LOKI_WORKSPACE_DIRS" in
  *-old*) echo '{"once":"fail","ordinary":"pass"}' ;;
  *) echo '{"once":"pass","ordinary":"pass"}' ;;
esac
`;
  writeFileSync(file, check, { flag: "wx" });
  try {
    assert.equal((await execute()).passed, true);
    await assert.rejects(() => runComparison(file, config, before, before), /identical/);
    await assert.rejects(() => runComparison(file, config, before, { ...after, dirs: { ...after.dirs, "org/api": root } }), /outside/);
    for (const command of ["exit 2", "echo invalid", "echo '{}'", "echo '{\"once\":\"skip\",\"ordinary\":\"pass\"}'"]) {
      writeFileSync(file, command);
      await assert.rejects(execute);
    }
    writeFileSync(file, `echo '{"once":"pass","ordinary":"pass"}'`);
    assert.equal((await execute()).passed, false);
  } finally { unlinkSync(file); rmdirSync(beforeDir); rmdirSync(afterDir); }
}
console.log(`factory replay: red-to-green comparison passed and ${cases} negative controls held${dir ? " with file checks" : ""}`);
