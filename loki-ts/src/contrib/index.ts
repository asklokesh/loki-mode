// Contrib bootstrap (D91 / CTO RG-06): the one place that fills core's hook slots (engine10/hooks.ts) and lazy module
// registry. Called once from the CLI entry (src/cli.ts) and from tests/preload.ts. Core never imports contrib/;
// each module is optional, and core falls back to its pre-feature behavior for an empty slot.
import { hooks } from "../engine10/hooks.ts";
import { registerModule } from "../engine10/registry.ts";
import { writeAiBom } from "./ai_bom.ts";
import { briefFacts } from "./brief_facts.ts";
import { buildRecords, resumeVerdicts } from "./cost_records.ts";
import { fixEffort, resolveEffort, sessionCaps } from "./effort_policy.ts";
import { extractRuntimeEvidence } from "./runtime_evidence.ts";
import { buildTime, firstEventMs, reconciledTotalS } from "./receipt_time.ts";
import { stageCapability } from "./stage_capability.ts";
import { repairRewrites, restoreRewrites, sysEditEnabled } from "../e10ext/systematic_edit.ts";
import { changedFiles } from "../util/check_result.ts";
import { observeStandards } from "../util/skill_checks.ts";
import { fragmentWriterOn, scaffoldRecord, writeReleaseNoteFragment } from "../project_model/conventions.ts";
import { changedSinceBase, MANIFESTS, snapshotTree } from "./wall_snapshot.ts";

export function registerContrib(): void {
  hooks.time = { build: buildTime, firstEventMs, reconciled: reconciledTotalS };
  hooks.costRecords = { resumeVerdicts, build: buildRecords };
  hooks.effort = { resolve: (stage, eff) => resolveEffort(stage, eff), fix: (round, codeOwned, info) => fixEffort(round, codeOwned, process.env, info), caps: (stage, model) => sessionCaps(stage, model) };
  hooks.wall = { snapshotTree: (d, s) => snapshotTree(d, s), changedSinceBase, manifests: MANIFESTS };
  hooks.briefFacts = briefFacts;
  hooks.stageCapability = (stage, env, argv) => stageCapability(stage, env, argv);
  hooks.sealed = writeAiBom;
  hooks.runtimeEvidence = (task) => extractRuntimeEvidence(task) as unknown as Record<string, unknown> | null;
  hooks.sysEdit = (repoDir, baseSha) => { if (!sysEditEnabled()) return null; const rep = repairRewrites(repoDir, baseSha); return rep.rewrites.length ? { rewrites: rep.rewrites as unknown as Record<string, unknown>[], undo: () => { restoreRewrites(repoDir, rep); } } : null; };
  hooks.scaffold = (repoDir, baseSha, task, summary) => { if (!fragmentWriterOn()) return null; const r = writeReleaseNoteFragment(repoDir, changedFiles(repoDir, baseSha), task, summary, { base: baseSha }); return scaffoldRecord(r); }; // TR: a skip reason comes back as { skipped }
  hooks.standards = (p) => observeStandards(p); // D1: organisation standards packs, observed after the build and reported only
  registerModule("./status.ts", () => import("./status.ts"));
  registerModule("./plan_cmd.ts", () => import("./plan_cmd.ts"));
  registerModule("./eta.ts", () => import("./eta.ts"));
  registerModule("./forecast.ts", () => import("./forecast.ts"));
}
