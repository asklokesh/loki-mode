import "./home-guard.ts";
// The import surface is shared by local workspace planning and Hub enrollment.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MAX_FACTORY_BYTES, parseFactoryYaml, starterFactoryYaml } from "../../../loki-ts/src/factory.ts";
import { factoryAuthorSchema } from "../../../packages/control-plane/src/factory_schema.ts";

const fresh = starterFactoryYaml("Checkout: one", ["Org/orders", "logistics/worker.v1", "logistics/.github"]);
const starter = parseFactoryYaml(fresh);
assert.equal(starter.name, "Checkout: one");
assert.equal(starter.requestedMode, "observe");
assert.equal(starter.effectiveMode, "observe");
assert.equal(starter.scopeRef, "local/workspace/checkout-one");
assert.deepEqual(starter.repositories, ["Org/orders", "logistics/worker.v1", "logistics/.github"]);
assert.deepEqual(starter.warnings, []);
assert.equal(starterFactoryYaml(starter.name, starter.repositories, starter.scopeRef), fresh);
assert.deepEqual(factoryAuthorSchema(), JSON.parse(readFileSync(new URL("../../../schemas/factory.schema.json", import.meta.url), "utf8")));

const checkout = `
schemaVersion: "0.2.0"
name: checkout
codeForges: [github]
repositories:
  - {owner: retail, name: orders}
  - {owner: retail, name: storefront}
  - {owner: logistics, name: fulfillment}
networkPolicy: {}
workerDefaults: {model: unbound, secrets: []}
blueprint:
  worker: coordinator
  start: {to: scope}
  stages:
    scope: {worker: coordinator, prompt: Identify affected consumers., to: verify}
    verify: {worker: checker, prompt: Check mixed versions., to: end}
x-autonomi:
  profile: 1
  scopeRef: demo/retail/checkout
  autonomy: {requestedMode: draft-pr, onUnknown: hold}
  services:
    orders: {repo: retail/orders, path: services/orders, provides: [orders-v1]}
    storefront: {repo: retail/storefront, branchMap: {integration: trunk, supported: []}, consumes: [orders-v1]}
    warehouse: {repo: logistics/fulfillment, branchMap: {integration: develop, supported: [release/2]}, consumes: [orders-v1]}
  contracts:
    orders-v1: {source: orders, path: orders/api.yaml, kind: asyncapi, compatibility: backward, coverageRef: inventory-1}
  branches: {integration: main, supported: [release/2.7], hotfixBase: deployed, forwardPort: required}
  versions: {serviceVersion: semver, releaseMode: independent}
  changes: {hotfix: {proofRefs: [cancel-once]}}
  verification:
    checkSource: protected-base
    checks:
      cancel-once: {repo: retail/orders, kind: outcome, script: checks/cancel.sh, assertion: Refund once.}
  delivery:
    inventoryRef: production-inventory
    rollout: [warehouse, storefront, orders]
    strategy: expand-migrate-contract
    recovery: verify-reverse-or-hold
    environments: {production: {targetRef: checkout-prod}}
  routing:
    adapters: [claude, opencode, pi]
    objective: cost-per-accepted-change
    qualificationRef: checkout-proof
    maxAttempts: 2
    maxUSDPerOutcome: 2
    unknownPrice: hold
  runtime: {poolRef: eu, checkpoint: durable}
  integrations: {ciRef: current}
  audit: {requireSignedReceipt: true}
`;
const selected = parseFactoryYaml(checkout);
assert.equal(selected.profile.services?.warehouse?.branchMap?.integration, "develop");
assert.equal(selected.profile.contracts?.["orders-v1"]?.coverageRef, "inventory-1");
assert.equal(selected.requestedMode, "draft-pr");
assert.equal(selected.effectiveMode, "observe");
assert.ok(selected.warnings.some(w => w.includes("Blueprint")));
assert.ok(parseFactoryYaml(checkout.replace(", coverageRef: inventory-1", "")).warnings.some(w => w.includes("coverage")));
assert.equal(parseFactoryYaml(checkout.replace("draft-pr", "production")).effectiveMode, "observe");

let refused = 0;
function reject(text: string) {
  assert.throws(() => parseFactoryYaml(text), /factory.yaml|YAML 1.2/, "case " + (refused + 1));
  refused++;
}
for (const [before, after] of [
  ["0.2.0", "0.1.0"], ["name: checkout", "name: checkout\nname: checkout"],
  ["orders, path", "absent, path"], ["name: storefront", "name: ORDERS"],
  ["name: orders", "name: .."], ["owner: retail", "owner: org/account"],
  ["source: orders", "source: storefront"], ["consumes: [orders-v1]", "consumes: [missing]"],
  ["orders/api.yaml", "../api.yaml"], ["checks/cancel.sh", "checks/../unsafe.sh"],
  ["proofRefs: [cancel-once]", "proofRefs: [missing]"], ["protected-base", "pr-head"],
  ["supported: [release/2]", "supported: [develop]"], ["supported: [release/2]", "supported: [a..b]"],
  ["onUnknown: hold", "grant: production"], ["draft-pr", "observe"], ["to: verify", "to: scope"],
  ["to: verify", "to: missing"], ["to: verify", "to: end"],
  ["[warehouse, storefront, orders]", "[warehouse, storefront, warehouse]"],
  ["[warehouse, storefront, orders]", "[warehouse, storefront]"], ["secrets: []", "secrets: [token]"],
  ["networkPolicy: {}", "networkPolicy: {allow: true}"], ["maxAttempts: 2", "maxAttempts: .inf"],
  ["maxUSDPerOutcome: 2", "maxUSDPerOutcome: -1"], ["opencode, pi", "opencode, other"],
  ["audit: {requireSignedReceipt: true}", "audit: {requireSignedReceipt: false}"],
  ["model: unbound", "model: !!str unbound"], ["name: checkout", "name: &alias checkout"],
  ["name: checkout", "name: *alias"], ["scopeRef:", "constructor:"],
] as const) {
  assert.ok(checkout.includes(before));
  reject(checkout.replace(before, after));
}
reject(fresh + "\n---\n" + fresh);
reject("%YAML 1.1\n---\n" + fresh);
reject(fresh + "\nx-unknown-gate: true");
reject(fresh + "\n<<: {}");
reject(fresh + "\n#" + "x".repeat(MAX_FACTORY_BYTES));
reject(fresh + "\nextra: " + "[".repeat(100) + "]".repeat(100));
assert.throws(() => starterFactoryYaml("app", ["org/repo/subdir"]));
assert.throws(() => starterFactoryYaml("app", ["org/x", "Org/X"]));
assert.throws(() => starterFactoryYaml("app", []));
assert.throws(() => parseFactoryYaml(fresh + "\napi: NEVER-PRINT-THIS"), error => !String(error).includes("NEVER-PRINT-THIS"));
console.log(`factory profile: observe and multi-repo roots passed, ${refused} invalid documents rejected`);
