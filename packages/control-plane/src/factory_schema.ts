// Hub and CLI share this bounded OFS root reader. The Hub package owns yaml and zod.
// No worker, import, hook, tool server or script is loaded from a customer document.
import { isAlias, isMap, isNode, isScalar, parseDocument, stringify, visit } from "yaml";
import { z } from "zod";

export const MAX_FACTORY_BYTES = 256 * 1024;
const label = z.string().min(1).max(128).regex(/^\S(.*\S)?$/).regex(/^[^\x00-\x1f\x7f]+$/);
const ref = z.string().regex(/^[a-z][a-z0-9-]{0,79}$/);
const repoPart = z.string().regex(/^(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,128}$/);
const repo = z.string().regex(/^(?!\.{1,2}\/)[a-zA-Z0-9_.-]{1,128}\/(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,128}$/);
const path = z.string().max(512).regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/);
const branch = z.string().max(255).regex(/^(?!-)(?!.*\.\.)(?!.*\.lock(?:\/|$))(?!.*\.(?:\/|$))[a-zA-Z0-9_+-][a-zA-Z0-9_+.-]*(\/[a-zA-Z0-9_+-][a-zA-Z0-9_+.-]*)*$/);
const version = z.enum(["semver", "calver", "customer"]);
const positive = z.int().positive();
const object = z.strictObject;
const many = <T extends z.ZodType>(item: T) => z.array(item).min(1).max(1000);
const table = <T extends z.ZodType>(item: T) => z.record(ref, item);
const service = object({
  repo, path: path.optional(), ownerRef: ref.optional(), provides: many(ref).optional(), consumes: many(ref).optional(),
  branchMap: object({ integration: branch, supported: z.array(branch).max(1000) }).optional(),
  versionScheme: version.optional(),
});
const contract = object({
  kind: z.enum(["openapi", "asyncapi", "protobuf", "graphql", "database", "library"]), source: ref, path,
  compatibility: z.enum(["backward", "forward", "full", "explicit"]),
  replayEvidenceRef: ref.optional(), coverageRef: ref.optional(),
});
const check = object({
  kind: z.enum(["outcome", "compatibility", "regression", "contract", "integration", "migration", "recovery"]),
  repo, script: path, assertion: z.string().max(2048).regex(/\S/),
});
const profile = object({
  profile: z.literal(1),
  scopeRef: z.string().regex(/^[a-z0-9-]{1,128}\/[a-z0-9-]{1,128}\/[a-z0-9-]{1,128}$/),
  autonomy: object({
    requestedMode: z.enum(["observe", "propose", "draft-pr", "merge", "preview", "staging", "production"]),
    approvalRef: ref.optional(), protectedChanges: many(ref).optional(), onUnknown: z.literal("hold").optional(),
  }),
  services: table(service).optional(),
  contracts: table(contract).optional(),
  changes: table(object({ proofRefs: many(ref), requireReproduction: z.boolean().optional(), approvalRef: ref.optional() })).optional(),
  branches: object({
    integration: branch, supported: z.array(branch).max(1000).optional(), hotfixBase: z.literal("deployed").optional(),
    forwardPort: z.enum(["required", "review"]).optional(), backport: z.enum(["affected-only", "review", "disabled"]).optional(),
  }).optional(),
  versions: object({
    serviceVersion: version, releaseMode: z.enum(["independent", "coordinated"]),
    breakingChange: z.enum(["require-approval", "hold"]).optional(), artifactIdentity: z.literal("digest").optional(),
  }).optional(),
  verification: object({
    checks: table(check), checkSource: z.literal("protected-base"), requireIndependentProof: z.literal(true).optional(),
    missingRequiredCheck: z.literal("hold").optional(), evidenceTTLSeconds: positive.optional(),
  }).optional(),
  delivery: object({
    inventoryRef: ref, rollout: many(ref), strategy: z.enum(["expand-migrate-contract", "rolling", "canary", "blue-green"]),
    recovery: z.literal("verify-reverse-or-hold"), environments: table(object({ targetRef: ref, approvalRef: ref.optional() })),
  }).optional(),
  routing: object({
    adapters: many(z.enum(["claude", "opencode", "pi"])), objective: z.literal("cost-per-accepted-change"),
    qualificationRef: ref, maxAttempts: positive, maxUSDPerOutcome: z.number().positive(),
    unknownPrice: z.enum(["hold", "require-approved-rate"]), escalationModels: many(label).optional(),
  }).optional(),
  runtime: object({
    poolRef: ref, isolation: z.enum(["ephemeral", "dedicated"]).optional(), maxParallel: positive.optional(),
    checkpoint: z.enum(["durable", "disabled"]).optional(),
  }).optional(),
  integrations: object({ issueTrackerRef: ref.optional(), ciRef: ref.optional(), notificationRef: ref.optional() }).optional(),
  audit: object({ requireSignedReceipt: z.literal(true), retentionPolicyRef: ref.optional() }).optional(),
});
export const factoryDocument = object({
  schemaVersion: z.literal("0.2.0"), name: label, description: z.string().max(4096).regex(/\S/).optional(),
  repositories: many(object({ owner: repoPart, name: repoPart, codeForge: z.literal("github").optional() })),
  codeForges: z.array(z.literal("github")).length(1).optional(),
  workerDefaults: object({ model: label, secrets: z.array(z.never()).max(0).optional() }),
  networkPolicy: object({}),
  blueprint: object({
    worker: ref, start: object({ to: ref }),
    stages: table(object({ worker: ref, prompt: z.string().max(8192).regex(/\S/), to: ref })),
  }).optional(),
  "x-autonomi": profile,
});
// The editor schema handles structure. parseFactoryYaml also validates references and uniqueness.
export function factoryAuthorSchema() {
  return {
    title: "Autonomi inventory and application planning (Open Factory Spec 0.2.0 subset)",
    description: "A read-only factory root. Permissions, worker execution and delivery require separate controls.",
    ...z.toJSONSchema(factoryDocument, { target: "draft-2020-12", reused: "ref" }),
  };
}

export type FactoryDocument = z.infer<typeof factoryDocument>;

export function readFactory(text: string): FactoryDocument {
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_FACTORY_BYTES) throw new Error("factory.yaml exceeds 256 KiB.");
  let raw: unknown;
  try {
    // Check duplicate keys in linear time before constructing a JS object.
    const doc = parseDocument(text, { version: "1.2", schema: "core", uniqueKeys: false, prettyErrors: false, logLevel: "error" });
    if (doc.errors.length || doc.warnings.length || doc.directives?.yaml.version !== "1.2") throw new Error();
    let count = 0;
    visit(doc, (_, node, parents) => {
      if (++count > 24000 || parents.length > 28 || isAlias(node) || (isNode(node) && (node.anchor || node.tag))) throw new Error();
      if (!isMap(node)) return;
      const keys = new Set<string>();
      for (const { key } of node.items) {
        if (!isScalar(key) || typeof key.value !== "string" || keys.has(key.value) ||
            ["<<", "__proto__", "constructor", "prototype"].includes(key.value)) throw new Error();
        keys.add(key.value);
      }
    });
    raw = doc.toJS({ maxAliasCount: 0 });
  } catch {
    // Never echo an invalid document or its scalar values to the Hub.
    throw new Error("Expected one bounded YAML 1.2 document with unique string keys, no tags, anchors, aliases or merge keys.");
  }
  const result = factoryDocument.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0]!;
    const at = first.path.map(String).filter(k => /^[a-zA-Z0-9-]{1,80}$/.test(k)).join(".") || "root";
    throw new Error(`Invalid factory.yaml at ${at} (${first.code}). Check the Autonomi profile 1 schema.`);
  }
  return result.data;
}

export function writeFactory(doc: FactoryDocument): string {
  return stringify(doc, { version: "1.2", lineWidth: 0 });
}
