// A local comparison of deployment observations, separate from historical replay and from the privileged delivery writer.
// The operator supplies every observation. This never makes an approval or a VERIFIED receipt.
import { createHash } from "node:crypto";
import { parseFactoryYaml } from "../factory.ts";
import { duplicateKey } from "../util/knowledge.ts";
import { readStableEvidence } from "./replay.ts";

type Heads = readonly (readonly (string | null)[])[];
type Fields = Record<string, unknown>;
type Report = {
  basis: "operator-supplied"; advisoryOnly: true; passed: boolean; reasons: string[]; evidenceSha256?: string;
  environment?: string; changed: string[]; contracts: number; steps: number; replays: number;
};
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const hex = (v: unknown): v is string => typeof v === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v) && !/^0+$/.test(v);
const artifact = (v: unknown): v is string => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v) && hex(v.slice(7));
function exact(v: unknown, keys: string[]): v is Fields {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
}
function list(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(item => typeof item === "string") && v.length === new Set(v).size;
}
function instant(v: unknown) {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(v)) return NaN;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString() === v.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z") ? t : NaN;
}
function compare(out: Report, raw: string, config: string, revisions: Heads, now: number): string | null {
  const doc: unknown = JSON.parse(raw);
  if (duplicateKey(raw) !== null) return "Duplicate JSON key in delivery evidence.";
  if (!exact(doc, ["schema", "configSha256", "inventoryRef", "environment", "observedAt", "recheckedAt",
    "deployed", "candidate", "current", "coverage", "steps"]) || doc.schema !== "autonomi.delivery/1")
    return "Expected an autonomi.delivery/1 report.";
  if (doc.configSha256 !== sha(config)) return "Configuration changed. Rehearse against the current factory.yaml.";
  const { repositories, profile } = parseFactoryYaml(config);
  const { delivery, verification, services = {}, contracts = {} } = profile;
  if (!delivery || !verification?.evidenceTTLSeconds || !Object.keys(services).length)
    return "Declare services, delivery and verification.evidenceTTLSeconds.";
  if (doc.inventoryRef !== delivery.inventoryRef || typeof doc.environment !== "string" || !Object.hasOwn(delivery.environments, doc.environment))
    return "Inventory or environment does not match this application.";
  out.environment = doc.environment;
  const observed = instant(doc.observedAt), rechecked = instant(doc.recheckedAt);
  if (!(observed <= rechecked && rechecked <= now && now - observed < verification.evidenceTTLSeconds * 1000))
    return "Inventory evidence is expired, out of order or dated in the future.";
  const checks = Object.keys(verification.checks);
  for (const kind of ["outcome", "recovery"])
    if (!Object.values(verification.checks).some(check => check.kind === kind)) return `Declare a protected ${kind} check.`;
  const heads = new Map<string, string>();
  for (const [repo, head, ...extra] of revisions) {
    if (!repo || extra.length || !hex(head) || heads.has(repo)) return "Use unique local repository revisions from --root.";
    heads.set(repo, head);
  }
  const enrolled = new Set(Object.values(services).map(s => s.repo));
  if (heads.size !== repositories.length || repositories.some(r => !heads.has(r) || !enrolled.has(r)))
    return "A local checkout and a declared service are required for every repository.";
  const { rollout } = delivery;
  const { deployed, candidate, current, coverage } = doc;
  if (!exact(deployed, rollout) || !exact(candidate, rollout) || !exact(current, rollout)) return "Missing or extra service in inventory.";
  const state = new Map<string, string>(), target = new Map<string, string>();
  for (const id of rollout) {
    const old = deployed[id], next = candidate[id], latest = current[id];
    const keys = ["revision", "artifact"];
    if (!exact(old, keys) || !exact(next, keys) || !exact(latest, keys) ||
        !hex(old.revision) || !hex(next.revision) || old.revision.length !== next.revision.length ||
        !artifact(old.artifact) || !artifact(next.artifact)) return `Invalid revision or artifact for ${id}.`;
    if (latest.artifact !== old.artifact || latest.revision !== old.revision) return `Deployment drift for ${id}. Replan.`;
    if (next.revision !== heads.get(services[id]!.repo)) return `Stale checkout for ${id}. Replan.`;
    // A sibling service can advance the same repository without changing this artifact.
    state.set(id, old.artifact);
    target.set(id, next.artifact);
    if (old.artifact !== next.artifact) out.changed.push(id);
  }
  if (!out.changed.length) return "No artifact changed.";
  if (repositories.length > 1 && !Object.keys(contracts).length) return "Declare cross-repository contracts and owner coverage.";
  if (!exact(coverage, Object.keys(contracts))) return "Include owner coverage for every contract.";
  const replayPairs = new Set<string>();
  for (const [id, contract] of Object.entries(contracts)) {
    const c = coverage[id], owner = services[contract.source]!.ownerRef;
    if (!owner || !contract.coverageRef || !exact(c, ["ownerRef", "coverageRef", "confirmedAt", "expiresAt", "active", "dormant", "observed", "retained", "replayEvidenceRef"]) ||
        c.ownerRef !== owner || c.coverageRef !== contract.coverageRef) return `Missing or mismatched owner confirmation for ${id}.`;
    if (!(instant(c.confirmedAt) <= observed && instant(c.expiresAt) > now)) return `Expired or invalid owner confirmation for ${id}.`;
    const { active, dormant, observed: seen, retained } = c;
    if (!list(active) || !list(dormant) || !list(seen) || !list(retained)) return `Invalid consumer list for ${id}.`;
    const declared = new Set(rollout.filter(s => services[s]!.consumes?.includes(id)));
    const all = [...active, ...dormant];
    if (all.length !== declared.size || new Set(all).size !== all.length || all.some(s => !declared.has(s)) ||
        seen.some(s => !active.includes(s)) || retained.some(s => !declared.has(s)))
      return `Consumer coverage differs from the declaration or observations for ${id}.`;
    if (c.replayEvidenceRef !== (contract.replayEvidenceRef ?? null) || ((contract.kind === "asyncapi" || retained.length > 0) && !contract.replayEvidenceRef))
      return `Missing or mismatched replay evidence reference for ${id}.`;
    for (const consumer of retained) replayPairs.add(JSON.stringify([id, consumer]));
    out.contracts++;
  }
  if (!Array.isArray(doc.steps) || doc.steps.length !== 2 * out.changed.length) return "Supply every forward and reverse step.";
  const pinned = new Map<string, string>();
  let last = observed;
  for (const [index, step] of doc.steps.entries()) {
    const forward = index < out.changed.length;
    const id = out.changed[forward ? index : 2 * out.changed.length - index - 1]!;
    if (!exact(step, ["direction", "service", "at", "artifacts", "checks", "replays"]) ||
        step.direction !== (forward ? "forward" : "reverse") || step.service !== id) return `Unexpected transition at step ${index + 1}.`;
    const at = instant(step.at);
    if (!(last <= at && at <= rechecked)) return `Invalid step time for ${id}.`;
    last = at;
    state.set(id, forward ? target.get(id)! : (deployed[id] as { artifact: string }).artifact);
    const artifacts = step.artifacts;
    if (!exact(artifacts, rollout) || rollout.some(s => state.get(s) !== artifacts[s])) return `Wrong mixed artifact set at step ${index + 1}.`;
    if (!Array.isArray(step.checks) || step.checks.length !== checks.length) return `Incomplete checks at step ${index + 1}.`;
    const outstanding = new Set(checks);
    for (const row of step.checks) {
      if (!exact(row, ["id", "sha256", "status"]) || typeof row.id !== "string" || !outstanding.delete(row.id) ||
          !hex(row.sha256) || row.sha256.length !== 64 || row.status !== "pass" ||
          (pinned.has(row.id) && pinned.get(row.id) !== row.sha256)) return `Failed, changed or invalid check at step ${index + 1}.`;
      pinned.set(row.id, row.sha256);
    }
    const missing = new Set(replayPairs);
    if (!Array.isArray(step.replays) || step.replays.length !== missing.size) return `Incomplete replay at step ${index + 1}.`;
    for (const row of step.replays) {
      if (!exact(row, ["contract", "consumer", "status"]) || row.status !== "pass" ||
          !missing.delete(JSON.stringify([row.contract, row.consumer]))) return `Failed or invalid replay at step ${index + 1}.`;
      out.replays++;
    }
    out.steps++;
  }
  return null;
}

export function evaluateDelivery(file: string, config: string, revisions: Heads): Report {
  const result: Report = { basis: "operator-supplied", advisoryOnly: true, passed: false, reasons: [], changed: [], contracts: 0, steps: 0, replays: 0 };
  try {
    const raw = readStableEvidence(file);
    result.evidenceSha256 = sha(raw);
    const reason = compare(result, raw, config, revisions, Date.now());
    if (reason) result.reasons.push(reason);
    else result.passed = true;
  } catch { result.reasons.push("Expected a stable regular UTF-8 JSON file up to 1 MiB and a valid application profile."); }
  return result;
}
