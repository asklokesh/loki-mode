// What became of the problem of one incident of GET /v1/proposals, step by step: reported, cause, fix, catching test, reviewer, release, recovery.
// Reads only. A step is done only when the record shows it; what cannot be read is unknown with the reason, never done.
import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { computeReceiptHash } from "../../../../loki-ts/src/engine10/verify_cmd.ts";
import { liveSince, type Cause } from "../../../../loki-ts/src/ship/after_ship.ts";
import { readRecords, type DeliveryRecord } from "../../../../loki-ts/src/ship/deliver.ts";
import { readShipJournal, shipRecordDir, standings } from "../../../../loki-ts/src/ship/ledger.ts";
import { safeGitSpawn } from "../../../../loki-ts/src/util/safe_git.ts";
import { dbOf } from "../db/migrate.ts";
import { tenantOf } from "../db/tenancy.ts";
import { runFileOf } from "./repos.ts";
import { runDetail } from "./runs.ts";
import type { WorkEnd } from "./routes/start.ts";

export interface Step { id: "reported" | "cause" | "fix" | "case" | "review" | "live" | "recovered"; state: "done" | "waiting" | "failed" | "unknown"; say: string; at: string | null; by: string | null; link: string | null }
export interface Well { state: "well" | "not yet" | "not measured"; say: string }
/** What recovery may be counted from: `at` is when the merged fix went live. */
export interface Fix { merged: boolean; live: { state: "yes"; at: string } | { state: "no" | "unknown" } }

interface RunRow { source_id: string; run_id: string; ended_at: string | null; pr_url: string | null; tampered: number; conflict: number }
type Rest = Omit<Step, "id">;
const rest = (state: Step["state"], say: string, more: Partial<Rest> = {}): Rest => ({ state, say, at: null, by: null, link: null, ...more });
/** A receipt larger than this is not read (routes/signals.ts holds the same limit for a feedback regression). */
const RECEIPT_MAX = 4 * 1024 * 1024;

export function incidentSteps(a: {
  sqlite: Database; org: string; folderOf: (repo: string) => string | null;
  proposal: { state: string; repo: string | null; item_id: string | null; decided_by: string | null };
  headline: string; first_at: string; cause: Cause; end: WorkEnd | null;
}): { steps: Step[]; fix: Fix } {
  const p = a.proposal, db = dbOf(a.sqlite);
  const step = (id: Step["id"], what: string, read: () => Rest): Step => {
    try {
      return { id, ...read() };
    } catch (e) {
      process.stderr.write(`loki-control: the ${id} step of an incident not read: ${e instanceof Error ? e.message : String(e)}\n`);
      return { id, ...rest("unknown", `${what} could not be read.`) };
    }
  };
  const one = a.cause.named_by === "deployment" && a.cause.changes.length === 1 ? a.cause.changes[0]! : null;

  let run: RunRow | null | undefined; // undefined: the runs could not be read
  const fix = step("fix", "The repair", () => {
    run = p.state === "accepted" && p.item_id
      ? a.sqlite.query("select source_id, run_id, ended_at, pr_url, tampered, conflict from runs where started_by=? and coalesce(org_id,?)=? order by started_at desc limit 1")
        .get(`queue:${p.item_id}`, a.org, a.org) as RunRow | null
      : null;
    if (p.state !== "accepted") return rest("waiting", "No repair has been accepted.");
    if (!p.item_id) return rest("unknown", "The work of this repair is not in the record.");
    if (run?.tampered || run?.conflict) return rest("unknown", "The record of the repair run was changed after it was written.");
    if (!run?.ended_at && a.end?.merged) return rest("unknown", "The work is merged, and the repair run is not in the record.");
    if (!run?.ended_at) return a.end?.over ? rest("failed", a.end.say, { at: a.end.ended }) : rest("waiting", "The repair is still running or has not started.");
    if (run.pr_url) return rest("done", "The repair opened a pull request.", { at: run.ended_at, by: p.decided_by, link: run.pr_url });
    if (a.end?.asks) return rest("waiting", a.end.say, { at: run.ended_at });
    return rest("failed", a.end?.say ?? "The repair ended without a pull request.", { at: run.ended_at });
  });

  const caught = step("case", "The receipt of the repair", () => {
    if (!run) return rest("unknown", "There is no repair run to read.");
    const receipt = runDetail(db, run.source_id, run.run_id)?.receipt, file = runFileOf(db, run.source_id, run.run_id, "receipt.json");
    if (run.tampered || run.conflict || !file || !receipt?.signed || !receipt.sha256) return rest("unknown", "The repair run has no signed receipt that can be read here.");
    if (statSync(file).size > RECEIPT_MAX) return rest("unknown", "The receipt of the repair is too large to read.");
    const read = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (read["run_id"] !== run.run_id || computeReceiptHash(read) !== receipt.sha256) return rest("unknown", "The receipt here is not the one the repair run sealed.");
    // the receipt carries the list only when something was measured, so its absence says nothing about the fix
    const list = Array.isArray(read["fail_before"]) ? read["fail_before"] as ({ counted?: unknown; class?: unknown } | null)[] : [];
    if (!list.length) return rest("unknown", "The receipt does not record whether a test fails without the fix.", { at: run.ended_at });
    const tests = list.filter((t) => t?.counted === true && t.class === "assertion").length;
    return tests ? rest("done", `The fix has ${tests} ${tests === 1 ? "test that fails" : "tests that fail"} on the code before the fix.`, { at: run.ended_at })
      : rest("failed", "The fix has no test that fails on the code before the fix.", { at: run.ended_at });
  });

  /** The folder of the repository and the delivery record of the repair run, or why they cannot be told. */
  type Delivery = { dir: string; records: string; rec: DeliveryRecord | undefined } | string;
  let delivery: Delivery | undefined;
  const delivered = (): Delivery => delivery ??= ((): Delivery => {
    if (!p.repo || tenantOf(db, p.repo) !== a.org) return "This repository is not connected to this organisation.";
    const dir = a.folderOf(p.repo);
    if (!dir) return "This Hub has no folder of this repository.";
    if (run === undefined) return "The repair run could not be read.";
    const records = shipRecordDir(dir, process.env);
    if (!readShipJournal(records).complete) return "The deployment history of this repository is incomplete.";
    const all = readRecords(records), rec = run ? all.findLast((r) => r.run_id === run!.run_id) : undefined;
    if (!rec && all.unreadable) return "A delivery record of this repository cannot be read.";
    return { dir, records, rec };
  })();

  let merged = false;
  const review = step("review", "The delivery record", () => {
    const d = delivered();
    if (typeof d === "string") return rest("unknown", d);
    const r = d.rec;
    // merged by hand, or with delivery off: the work is merged and no delivery record shows it
    if (!r?.merged_at) return a.end?.merged ? rest("unknown", "The fix is merged, and who merged it is not in the record.", { link: r?.pr_url ?? null }) : rest("waiting", "The fix is not merged.", { link: r?.pr_url ?? null });
    merged = true;
    return r.merged_by ? rest("done", `${r.merged_by} merged the fix.`, { at: r.merged_at, by: r.merged_by, link: r.pr_url })
      : rest("unknown", "Who merged it is not in the record.", { at: r.merged_at, link: r.pr_url });
  });

  let live: Fix["live"] = { state: "unknown" };
  const released = step("live", "The deployment history", () => {
    const d = delivered();
    if (typeof d === "string") return rest("unknown", d);
    const r = d.rec;
    if (!r?.merged_at) {
      if (a.end?.merged) return rest("unknown", "The fix is merged, and whether it is on production is not in the record.");
      live = { state: "no" };
      return rest("waiting", "The fix is not on production.");
    }
    if (r.state === "taken_back") { live = { state: "no" }; return rest("failed", "The fix was taken back off production.", { at: r.ended_at }); }
    if (!r.merge_commit) return rest("unknown", "The merged commit is not in the record.");
    if (!a.cause.target) return rest("unknown", "The place the problem was live on is not in the record.");
    if (safeGitSpawn(d.dir, ["cat-file", "-e", `${r.merge_commit}^{commit}`]).status !== 0) return rest("unknown", "The merged commit is not in this copy of the repository.");
    const found = liveSince(d.dir, d.records, { merge_sha: r.merge_commit, final_head: null, delivered_head: null }, a.cause.target);
    if (!found) { live = { state: "no" }; return rest("waiting", "The fix is not on production."); }
    // it went live once; a later rollback or deploy may have taken it off again
    const now = standings(readShipJournal(d.records).lines.filter((l) => l.trusted && l.data["rehearsal"] !== true)).find((s) => s.target === a.cause.target && s.environment === "production");
    const holds = now?.state === "live" && now.commit ? safeGitSpawn(d.dir, ["merge-base", "--is-ancestor", r.merge_commit, now.commit]).status : null;
    if (holds === 1) { live = { state: "no" }; return rest("failed", `The fix went to ${a.cause.target} and is not there now.`, { at: found.at, by: found.by }); }
    if (holds !== 0) return rest("unknown", `The fix went to ${a.cause.target}, and whether it is still there is not known.`, { at: found.at });
    live = { state: "yes", at: found.at };
    return found.by ? rest("done", `The fix is on ${a.cause.target}.`, { at: found.at, by: found.by })
      : rest("unknown", "The fix is on production, and who put it there is not in the record.", { at: found.at });
  });

  return {
    steps: [
      { id: "reported", ...rest("done", a.headline, { at: a.first_at }) },
      // a change matched to the build is named and linked; it is not a recorded cause
      { id: "cause", ...rest("unknown", a.cause.say, { link: one?.pr_url ?? null }) },
      fix, caught, review, released,
    ],
    fix: { merged, live },
  };
}

export const recoveredStep = (well: Well): Step => ({ id: "recovered", ...rest(well.state === "well" ? "done" : well.state === "not yet" ? "failed" : "unknown", well.say) });
