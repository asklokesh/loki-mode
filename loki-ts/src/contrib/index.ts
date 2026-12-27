// Contrib bootstrap (D91 / CTO RG-06): the one place that fills core's hook slots (engine10/hooks.ts) and lazy module
// registry. Called once from the CLI entry (src/cli.ts) and from tests/preload.ts. Core never imports contrib/;
// each module is optional, and core falls back to its pre-feature behavior for an empty slot.
import { join } from "node:path";
import { hooks, outer } from "../engine10/hooks.ts";
import { seatEnv } from "../util/agent_identity.ts";
import { recordSession } from "../util/outside_log.ts";
import { watchSession } from "../util/drift_watch.ts";
import { TRACE_OUTER_ONLY } from "../trace/ids.ts";
import { traceSeatEnv } from "../trace/record.ts";
import { flushTrace, onAppended, sendPending } from "../trace/send.ts";
import { registerModule } from "../engine10/registry.ts";
import { writeAiBom } from "./ai_bom.ts";
import { buildRecords, resumeVerdicts } from "./cost_records.ts";
import { fixEffort, resolveEffort, sessionCaps } from "./effort_policy.ts";
import { extractRuntimeEvidence } from "./runtime_evidence.ts";
import { buildTime, firstEventMs, reconciledTotalS } from "./receipt_time.ts";
import { changedFiles } from "../util/check_result.ts";
import { standardsHook } from "../util/skill_checks.ts";
import { fragmentWriterOn, scaffoldRecord, writeReleaseNoteFragment } from "../project_model/conventions.ts";
import { taskTests } from "./verify_pr_f2p.ts";
import { changedSinceBase, MANIFESTS, snapshotTree } from "./wall_snapshot.ts";

export function registerContrib(): void {
  if (outer.sessionEnv.length === 0) { // a second call adds nothing
    outer.sessionEnv.push(seatEnv);
    outer.sessionEnv.push(traceSeatEnv); // LOKI_TRACE_ID, LOKI_TRACEPARENT and TRACEPARENT for the box
    outer.outerOnlyEnv.push(...TRACE_OUTER_ONLY);
    outer.sessionEnded.push(recordSession, watchSession); // this order: the outside record is written before the watch reads it
    outer.appended.push(onAppended); outer.runEnded.push(flushTrace);
    void sendPending(join(process.cwd(), ".loki")).catch(() => undefined); // what an earlier run kept goes out now; not awaited, and nothing happens with no collector set
  }
  hooks.time = { build: buildTime, firstEventMs, reconciled: reconciledTotalS };
  hooks.costRecords = { resumeVerdicts, build: buildRecords };
  hooks.effort = { resolve: (stage, eff) => resolveEffort(stage, eff), fix: (info) => fixEffort(info), caps: (stage, model) => sessionCaps(stage, model) };
  hooks.wall = { snapshotTree: (d, s) => snapshotTree(d, s), changedSinceBase, manifests: MANIFESTS };
  // C1: LOKI_ATTEST=1 adds the attestation after the AI-BOM it references. Unset, the slot is exactly writeAiBom (same throw, same seal message);
  // set, an AI-BOM failure still reaches seal's catch after the attestation was tried, and the attestation reports its own failure on one line.
  hooks.sealed = (runDir, r) => {
    if (process.env["LOKI_ATTEST"] !== "1") return writeAiBom(runDir, r);
    let bomErr: unknown = null;
    try { writeAiBom(runDir, r); } catch (e) { bomErr = e; }
    try { // loaded only with the switch on: unset, no new module loads at CLI start
      const { writeAttestation } = require("../features/receipt_dsse.ts") as typeof import("../features/receipt_dsse.ts");
      writeAttestation(runDir, (require("../version.ts") as typeof import("../version.ts")).getVersion());
    } catch (e) { process.stderr.write(`evidence bundle skipped: ${e instanceof Error ? e.message.split("\n")[0] : "error"}\n`); }
    if (bomErr) throw bomErr;
  };
  hooks.runtimeEvidence = (task) => extractRuntimeEvidence(task) as unknown as Record<string, unknown> | null;
  hooks.taskTests = taskTests;
  hooks.scaffold = (repoDir, baseSha, task, summary, reading) => { if (!fragmentWriterOn()) return null; const r = writeReleaseNoteFragment(repoDir, changedFiles(repoDir, baseSha), task, summary, { base: baseSha, reading }); return scaffoldRecord(r); }; // TR: a skip reason comes back as { skipped }
  hooks.standards = (p) => standardsHook(p); // D1: organisation standards packs, observed after the build and reported only
  registerModule("./status.ts", () => import("./status.ts"));
  registerModule("./plan_cmd.ts", () => import("./plan_cmd.ts"));
  registerModule("./forecast.ts", () => import("./forecast.ts"));
}
