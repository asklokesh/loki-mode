// Shared semantic checks for Hub onboarding and local, read-only application planning.
// The returned profile describes intent. It cannot authorize any action.
import { readFactory, writeFactory, type FactoryDocument } from "../../packages/control-plane/src/factory_schema.ts";
export { MAX_FACTORY_BYTES } from "../../packages/control-plane/src/factory_schema.ts";

type Policy = FactoryDocument["x-autonomi"];
export interface FactoryProfile {
  name: string;
  repositories: string[];
  scopeRef: string;
  requestedMode: Policy["autonomy"]["requestedMode"];
  effectiveMode: "observe";
  warnings: string[];
  profile: Policy;
}

function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error("Invalid factory.yaml. " + why);
}

function checkCollections(item: unknown): void {
  if (Array.isArray(item)) {
    check(new Set(item).size === item.length, "Duplicate entries in a list.");
  } else if (item && typeof item === "object") {
    check(Object.keys(item).length > 0, "Empty profile section.");
    for (const value of Object.values(item)) checkCollections(value);
  }
}

export function parseFactoryYaml(text: string): FactoryProfile {
  const doc = readFactory(text);
  const repositories = doc.repositories.map(r => r.owner + "/" + r.name);
  check(new Set(repositories.map(r => r.toLowerCase())).size === repositories.length, "Duplicate repository.");
  const declared = new Set(repositories);
  const profile = doc["x-autonomi"];
  checkCollections(profile);
  const { services = {}, contracts = {}, changes = {}, branches, verification, delivery } = profile;
  const { requestedMode } = profile.autonomy;
  const warnings: string[] = [];
  if (requestedMode !== "observe") warnings.push(`Requested ${requestedMode}. Only observation is active. This file grants no permissions.`);
  if (doc.blueprint) {
    check(requestedMode !== "observe", "Remove the blueprint from an observation-only file.");
    const { start, stages } = doc.blueprint;
    const seen = new Set<string>();
    let step = start.to;
    while (step !== "end") {
      check(Object.hasOwn(stages, step) && !seen.has(step), "Missing stage or cycle in blueprint.");
      seen.add(step);
      step = stages[step]!.to;
    }
    check(seen.size > 0 && seen.size === Object.keys(stages).length, "Unreachable or missing blueprint stage.");
    warnings.push("Blueprint retained for review only. No worker is loaded or executed.");
  }
  if (branches) check(!branches.supported?.includes(branches.integration), "Integration branch is also a maintenance branch.");
  const coordinates = new Map<string, string>();
  for (const [id, svc] of Object.entries(services)) {
    check(declared.has(svc.repo), `The repository for service ${id} is absent from the inventory.`);
    const map = svc.branchMap ?? branches;
    if (map) check(!map.supported?.includes(map.integration), `Conflicting maintenance branch for ${id}.`);
    const lines = JSON.stringify([map?.integration, map?.supported?.slice().sort()]);
    check(!coordinates.has(svc.repo) || coordinates.get(svc.repo) === lines, "Conflicting branch maps for one repository.");
    coordinates.set(svc.repo, lines);
    for (const key of svc.consumes ?? []) check(Object.hasOwn(contracts, key), `Unknown contract consumed by ${id}.`);
    for (const key of svc.provides ?? []) {
      check(Object.hasOwn(contracts, key) && contracts[key]!.source === id, `Missing or inconsistent contract provider for ${id}.`);
    }
  }
  for (const [id, contract] of Object.entries(contracts)) {
    check(Object.hasOwn(services, contract.source) && services[contract.source]!.provides?.includes(id), `Missing source for contract ${id}.`);
  }
  if (Object.values(contracts).some(c => !c.coverageRef)) warnings.push("Consumer coverage is undeclared for one or more contracts.");
  const proofs = verification?.checks ?? {};
  for (const [id, proof] of Object.entries(proofs)) check(declared.has(proof.repo), `Unknown repository for check ${id}.`);
  for (const [id, change] of Object.entries(changes)) {
    check(change.proofRefs.every(k => Object.hasOwn(proofs, k)), `Unknown check for change ${id}.`);
  }
  if (delivery) {
    check(verification, "Delivery requires protected verification.");
    check(delivery.rollout.length === Object.keys(services).length && delivery.rollout.every(k => Object.hasOwn(services, k)),
      "Rollout must include every declared service exactly once.");
  }
  if (verification || delivery || profile.routing || profile.runtime || profile.integrations || profile.audit) {
    warnings.push("Check scripts, delivery, routing, runtime, integrations and audit settings are declarations only.");
  }
  return { name: doc.name, repositories, scopeRef: profile.scopeRef, requestedMode, effectiveMode: "observe", warnings, profile };
}

/** Generate a conservative inventory root. Model resolution and non-platform egress are disabled. */
export function starterFactoryYaml(name: string, repositories: string[], scopeRef?: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "application";
  const text = writeFactory({
    schemaVersion: "0.2.0", name,
    repositories: repositories.map(repo => {
      const [owner, project, extra] = repo.split("/");
      check(owner && project && extra === undefined, "Use owner/name repository identifiers.");
      return { owner, name: project };
    }),
    networkPolicy: {}, workerDefaults: { model: "unbound" },
    "x-autonomi": { profile: 1, scopeRef: scopeRef ?? "local/workspace/" + slug, autonomy: { requestedMode: "observe" } },
  });
  parseFactoryYaml(text);
  return text;
}
