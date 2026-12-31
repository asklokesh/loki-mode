// The open and finished work of one organisation in its offline copy (loki control backup and restore --org): queue items, grants and knowledge,
// and what a copy may never bring back. Campaigns belong to the Hub's owner, never to a copied organisation, so their open items are ended. New file: no control-plane module owns the organisation copy; loki-ts commands/backup.ts holds the copy
// itself and takes these tables and rules from here.
// Never carried: leases, tokens, sign-ins, saved request values, the folder fields of a queue request (task path, part and handed-over origin) and who may
// read a knowledge source (a source is refused until it is read again). Other text a person or run wrote can still name a folder.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";
import { RESTORED_BY } from "../server/auth.ts";
import { GOAL_REVIEW, RETAINED_GOAL } from "./tenancy.ts";

/** Table to the rows of one organisation, its id bound once. Appended after the copy's other tables, in this order. */
export const WORK_SELECTION = {
  queue_items: "org_id = ?",
  queue_operation_keys: "digest = ?", // matches nothing: carryWork reads the fences of the items above (SQLite has no sha256)
  grants: "org_id = ?",
  knowledge_sources: "tenant = ?",
  knowledge_items: "tenant = ?",
};
/** The search index of knowledge_items follows it by these, so a copy may insert beside them. */
export const WORK_TRIGGERS: readonly string[] = ["knowledge_items_ai", "knowledge_items_ad", "knowledge_items_au"];
/** Each finds a row whose parent the copy lacks. */
export const WORK_MISSING: readonly string[] = [
  "knowledge_items i left join knowledge_sources s on s.tenant=i.tenant and s.id=i.source_id where s.id is null",
];

/** What a restore says it did not bring. */
export const WORK_NOT_CARRIED = "Campaigns are not in an organisation's copy: their open items are ended, so ask for that work again. A start that a lost reply left unconfirmed, with no queue item, is not remembered here: check before sending that request again.";

type Row = Record<string, string | number | null>;
/** The action kinds that make queue.ts refuse to let an item go on (RETAINED_GOAL), and those after which a goal counts as dispatched (dispatchedGoal). */
const RETAINED_KINDS = new Set(RETAINED_GOAL.match(/[a-z_]+\.[a-z_]+(?=')/g));
const DRIVEN = new Set(["goal.drive", "goal.output"]);

const WAS_RUNNING = "It was running when this organisation was copied, so what it already did is not known.";
const WAS_WAITING = "This organisation was restored from a copy.";
const ENDED = {
  campaign: "It belonged to a campaign, which an organisation's copy does not carry.",
  folder: "It named a folder on the other computer, which a copy does not carry.",
  dispatched: "A worker had started this goal, and this copy cannot review what it did.",
};
/** A folder that can never exist, so a read of a restored local source fails and never reads whatever folder the Hub was started in. */
const NO_FOLDER = "/dev/null/restored-from-a-copy";

const json = (text: unknown): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(String(text));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch { return {}; }
};
const redacted = (row: Row, column: string): void => { const v = row[column]; if (typeof v === "string") row[column] = redactSecrets(v); };
/** A result is JSON text: if redacting it breaks the JSON, keep the redacted text as one JSON string. */
function redactedResult(row: Row): void {
  if (typeof row.result !== "string") return;
  const clean = redactSecrets(row.result);
  if (clean === row.result) return;
  try { JSON.parse(clean); row.result = clean; } catch { row.result = JSON.stringify(clean); }
}
/** Removes every folder of the other computer from a queue request. True when the item cannot run without it (a part or handed-over run's origin). */
function dropFolders(item: Row): boolean {
  const request = json(item.request), resume = request.resume as Record<string, unknown> | undefined;
  let needed = false, changed = false;
  if (item.kind === "task" && typeof request.path === "string") { delete request.path; changed = true; }
  for (const holder of [request, resume]) {
    if (typeof holder?.origin !== "string" || !holder.origin.startsWith("/")) continue;
    delete holder.origin;
    needed = changed = true;
  }
  if (changed) item.request = JSON.stringify(request);
  return needed;
}

/** Ends, in place, everything in these rows that could start work or allow an act. Running it again changes nothing, so the copy and the Hub it is restored
 *  into read the same. `at` stamps what was still live. */
export function endWork(rows: Record<string, Row[]>, at: string): void {
  for (const item of rows.queue_items ?? []) {
    item.lease_token_sha256 = null;
    item.lease_expires_at = null;
    redacted(item, "last_error");
    redacted(item, "held_reason");
    redactedResult(item);
    const lostFolder = dropFolders(item);
    const ran = item.state === "leased";
    if (!ran && item.state !== "queued") continue;
    const mine = (rows.actions ?? []).filter((a) => a.org_id === item.org_id && a.target === item.id);
    const dispatched = (item.kind === "goal" || item.kind === "start") && mine.some((a) => DRIVEN.has(String(a.kind)));
    // what queue.ts closeReview asks of a goal before a person may close it without replay
    const closable = item.kind === "goal" && Number(item.lease_epoch) > 0 && item.result === null && item.finished_at === null &&
      mine.some((a) => String(a.kind).startsWith("goal.") && a.kind !== "goal.owner_attribution" &&
        /^[a-f0-9]{64}$/.test(String(json(a.detail).assignment_sha256)));
    const why = item.kind === "task" || typeof json(item.request).campaign === "string" ? ENDED.campaign
      : lostFolder ? ENDED.folder : dispatched && !closable ? ENDED.dispatched : null;
    if (why) {
      // never run again, and nothing is claimed about what it did: with no exit in the receiving Hub it would otherwise be held for ever
      const unknown = ran || dispatched || item.held_cause === "unknown_act" || Number(item.lease_epoch) > 0;
      item.state = "cancelled";
      item.result = JSON.stringify({ by: RESTORED_BY, from: "hub", ...(unknown ? { effect: "unknown" } : {}) });
      item.last_error = `${why}${unknown ? " What it already did is not known: check that before asking again." : " Ask for it again."}`;
      item.held_reason = item.held_cause = item.held_at = null;
      item.finished_at = item.updated_at = at;
      continue;
    }
    if (dispatched) { // a goal a person can close without replay, under the reason its readers ask for
      if (!ran && item.held_reason === GOAL_REVIEW && item.held_cause === "unknown_act" && item.held_at !== null) continue;
      item.held_reason = GOAL_REVIEW;
      item.held_cause = "unknown_act";
    } else {
      if (!ran && item.held_reason !== null) continue; // already held with its own reason and cause
      // the advice must name an act the Hub accepts for this item: queue.ts refuses to let a goal or a provider operation go on
      const operation = String(item.dedupe_key ?? "").startsWith("provider-op:");
      const retained = item.kind === "goal" || mine.some((a) => RETAINED_KINDS.has(String(a.kind)));
      item.held_reason = `${ran ? WAS_RUNNING : WAS_WAITING} ${
        operation && ran ? "Review the provider receipt for this operation before closing it."
          : operation || retained ? "It cannot be let go on: cancel it and ask again."
          : ran ? "Check that before letting it go on." : "It does not start until a person lets it go on."}`;
      if (ran) item.held_cause = "unknown_act";
    }
    item.state = "queued";
    item.held_at = at;
  }
  for (const grant of rows.grants ?? []) {
    if (grant.taken_back_at !== null) continue;
    grant.taken_back_at = at;
    grant.taken_back_by = RESTORED_BY;
  }
  for (const source of rows.knowledge_sources ?? []) {
    const location = String(source.location);
    if (location !== NO_FOLDER && (location.startsWith("/") || location.startsWith("file:"))) {
      source.location = NO_FOLDER;
      source.note = "Restored from a copy without its folder: remove this source and add it again to read it.";
    } else source.location = redactSecrets(location.replace(/^(https?:\/\/)[^/@\s]*@/i, "$1"));
    // who it was shared with is a permission, and the index and trace files are paths of the other machine
    const config = json(source.config);
    source.config = JSON.stringify(Object.fromEntries(Object.entries(config).filter(([key]) => ["kept", "branch", "ttl_s"].includes(key))));
    redacted(source, "note");
  }
  for (const item of rows.knowledge_items ?? []) {
    item.n = null; // the receiving store numbers its own
    if (item.check_cmd === null) continue;
    // a rule's check is a command a later read runs: the text is kept to read, the command is not kept to run
    item.state = "retired";
    item.state_note = redactSecrets(`Restored from a copy, so its check does not run here. Add the rule again to use it. The check was: ${item.check_cmd}`);
    item.check_cmd = null;
  }
}

/** Completes a snapshot of one organisation: adds the replay fences of its queue items (never their saved values) and ends what a copy may not bring back. */
export function carryWork(db: Database, rows: Record<string, Row[]>, at = new Date().toISOString()): void {
  const keys = (rows.queue_items ?? []).flatMap((i) => (typeof i.dedupe_key === "string" ? [createHash("sha256").update(i.dedupe_key).digest("hex")] : []));
  // a store an earlier version made may lack the table or its receipt column; the saved value is never carried anyway
  rows.queue_operation_keys = keys.length === 0 || !db.query("select 1 from sqlite_master where type='table' and name='queue_operation_keys'").get() ? []
    : db.query("select digest, null as start_receipt from queue_operation_keys where digest in (select value from json_each(?)) order by rowid")
      .all(JSON.stringify(keys)) as Row[];
  endWork(rows, at);
}
