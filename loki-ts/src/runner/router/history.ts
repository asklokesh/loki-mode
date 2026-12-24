// R1-16 (H4): the shape key of a repository, recorded with each finished run.
// The shape is read from the Project Model (workspaceKind and each package's runner label), never
// from file names or regexes (Engine Law L0). Missing or corrupt inputs degrade to null,
// never a throw.
import { type ProjectModel } from "../../project_model/schema.ts";
import { loadCached, loadCommitted } from "../../project_model/discover.ts";
import { computeKey, shallowDirs } from "../../project_model/gather.ts";

export { HISTORY_FILE, WALL_KIND, appendRunOutcome, readRunHistory, receiptSealIntact, sealedOutcomesByTier, tierOfModel, type SealedTierRecord, type ShapedReceipt, type TierOutcomeCount, type RunExecutor, type RunOutcome, type RunOwner, type RunVerdict } from "./history_store.ts";

/** `<workspaceKind>:<runner>+<runner>`; runners lowercased, de-duplicated, sorted; no runner = "none". Null when unknown. */
export function shapeKey(model: ProjectModel | null): string | null {
  if (!model || model.status !== "ok") return null;
  const runners = new Set(model.packages.map((p) => (p.runner ?? "").trim().toLowerCase() || "none"));
  return `${model.workspaceKind}:${[...runners].sort().join("+")}`;
}

/**
 * Shape key of a repo from its Project Model (.loki/project.json); null when none is usable or the
 * cached model is stale. Freshness is the discover.ts cache-hit check: the key recomputed from the
 * fingerprint files must equal the stored key. A committed model is always recomputed (as discovery does).
 */
export function shapeKeyForRepo(repoDir: string): string | null {
  try {
    const dirs = shallowDirs(repoDir);
    const committed = loadCommitted(repoDir);
    if (committed) return shapeKey({ ...committed.model, key: computeKey(repoDir, committed.model.fingerprintFiles, dirs, committed.hash) });
    const cached = loadCached(repoDir);
    if (!cached || computeKey(repoDir, cached.fingerprintFiles, dirs) !== cached.key) return null;
    return shapeKey(cached);
  } catch {
    return null;
  }
}
