import "./home-guard.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateModels } from "../../../loki-ts/src/workspace/qualify.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const file = join(process.argv[2]!, "cohort-" + randomUUID());
const revisions = { "retail/orders": "1".repeat(40), "partner/warehouse": "2".repeat(40) };
const heads = Object.entries(revisions);
const config = (raw: string) => `schemaVersion: "0.2.0"
name: Checkout
workerDefaults: {model: unbound}
networkPolicy: {}
repositories:
  - {owner: retail, name: orders}
  - {owner: partner, name: warehouse}
x-autonomi:
  profile: 1
  scopeRef: demo/retail/checkout
  autonomy: {requestedMode: observe}
  routing:
    adapters: [claude, pi, opencode]
    objective: cost-per-accepted-change
    qualificationRef: review-${hash(raw)}
    maxAttempts: 2
    maxUSDPerOutcome: 2
    unknownPrice: hold
`;
const attempt = (usd: number | null, accepted = true, correct = accepted) => ({ usd, accepted, correct });
const model = (adapter: string, name: string, usd: number) => ({
  adapter, model: name,
  rows: Array.from({ length: 10 }, (_, i) => ({
    task: "task-" + i, revision: hash("version-" + i), coverage: hash("tests-" + i),
    attempts: i === 0 ? [attempt(usd, false)] : i === 1 ? [attempt(usd, false), attempt(usd)] : [attempt(usd)],
  })),
});
const now = Date.now();
const date = (ms: number) => new Date(now + ms).toISOString();
const input = {
  schema: "autonomi.qualify/1", scopeRef: "demo/retail/checkout", kind: "bugfix", reviewedBy: "team-owner",
  observedAt: date(-1000), expiresAt: date(60000), revisions,
  baseline: model("claude", "baseline", 0.7), peers: [model("pi", "small", 0.2)],
};
const original = JSON.stringify(input);
let controls = 0;
function run(edit: (d: typeof input) => void) {
  const d = structuredClone(input);
  edit(d);
  const raw = JSON.stringify(d);
  writeFileSync(file, raw);
  return evaluateModels(file, config(raw), heads);
}
function hold(edit: (d: typeof input) => void) {
  const result = run(edit);
  assert.equal(result.passed, false, edit.toString());
  assert.equal(result.recommendation, null);
  assert.ok(result.reasons.length);
  controls++;
}
writeFileSync(file, original, { flag: "wx" });
try {
  const good = evaluateModels(file, config(original), heads);
  assert.equal(good.passed, true, JSON.stringify(good));
  assert.equal(good.advisoryOnly, true);
  assert.equal(good.recommendation?.model, "small");
  assert.equal(good.scores[1]?.totalUSD, 2.2);
  assert.equal(good.scores[1]?.attempts, 11);
  assert.equal(good.scores[1]?.correctAccepted, 9);
  assert.equal(good.recommendation?.usdPerCorrect, 2.2 / 9);
  assert.ok(!evaluateModels(file, config(original + " "), heads).passed);
  assert.ok(!evaluateModels(file, config(original), heads.slice(1)).passed);
  assert.ok(!evaluateModels(file, config(original), [[heads[0]![0], null], heads[1]!]).passed);
  assert.ok(!evaluateModels(file, config(original).replace("[claude, pi, opencode]", "[claude]"), heads).passed);
  const link = file + "-link";
  symlinkSync(file, link);
  try { assert.ok(!evaluateModels(link, config(original), heads).passed); } finally { unlinkSync(link); }
  const duplicate = original.replace('"kind":"bugfix"', '"kind":"other","kind":"bugfix"');
  writeFileSync(file, duplicate);
  assert.match(evaluateModels(file, config(duplicate), heads).reasons[0]!, /Duplicate/);
  hold(d => d.reviewedBy = "anonymous");
  hold(d => d.scopeRef = "other/retail/checkout");
  hold(d => d.expiresAt = date(-1));
  hold(d => d.observedAt = date(86400000));
  hold(d => d.expiresAt = date(31 * 86400000));
  hold(d => d.revisions["partner/warehouse"] = "3".repeat(40));
  hold(d => d.peers[0]!.rows.pop());
  hold(d => d.peers[0]!.rows[0]!.task = "task-1");
  hold(d => d.peers[0]!.rows[1]!.coverage = hash("changed"));
  hold(d => d.peers[0]!.rows[1]!.revision = hash("changed"));
  hold(d => d.peers[0]!.rows[2]!.attempts = [attempt(null)]);
  hold(d => d.peers[0]!.rows[0]!.attempts = [attempt(null, false)]);
  hold(d => d.baseline.rows[0]!.attempts = [attempt(null, false)]);
  hold(d => d.peers[0]!.rows[0]!.attempts = [attempt(0.1, true, false)]);
  hold(d => d.peers[0]!.rows[1]!.attempts[0] = attempt(0.1, true, false));
  hold(d => d.peers[0]!.rows[2]!.attempts = [attempt(0.1, false, true)]);
  hold(d => d.peers[0]!.rows[1]!.attempts.unshift(attempt(0.1, false)));
  hold(d => d.peers[0]!.rows[2]!.attempts.unshift(attempt(0.1, false)));
  hold(d => d.peers[0]!.rows[1]!.attempts[0] = attempt(1.99, false));
  hold(d => d.peers[0]!.rows[2]!.attempts[0] = attempt(-1));
  hold(d => d.peers[0] = model("pi", "same-price", 0.7));
  hold(d => d.peers.push(d.peers[0]!));
  hold(d => { d.peers[0]!.rows[0]!.attempts = [attempt(0.1)]; d.peers[0]!.rows[2]!.attempts = [attempt(0.1, false)]; });
  assert.equal(run(d => d.peers[0]!.rows.reverse()).passed, true);
  assert.equal(run(d => d.peers.push(model("opencode", "free", 0))).recommendation?.usdPerCorrect, 0);
  assert.equal(run(d => d.peers.push(model("opencode", "lower", 0.1))).recommendation?.model, "lower");
  console.log(`factory qualify: matched outcomes and all-attempt spend checked, ${controls} negative cohorts held`);
} finally { unlinkSync(file); }
