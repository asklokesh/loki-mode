// New: keeps a checkpoint (a bundle) on this machine first, scans it, and only then lets it leave the machine.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fullFlush } from "../../util/full_flush.ts";
import { scanCommit, UNREAD } from "./bundle.ts";
import { checkpointDir, checkpointName, checkpointsFile, readCheckpoints, type CheckpointRow, type CheckpointStore } from "./types.ts";
export { checkpointLine, checkpointsFile, readCheckpoints, type CheckpointRow } from "./types.ts"; // the record and its line are plain reads: the Hub uses them without the scanner

export async function saveCheckpoint(o: { run: string; attempt: string; runDir: string; bareDir: string; commit: string; base: string | null; bytes: Uint8Array; store: CheckpointStore | null; now?: () => Date }): Promise<CheckpointRow> {
  const now = o.now ?? ((): Date => new Date());
  let n = readCheckpoints(o.runDir).filter((r) => r.attempt === o.attempt).reduce((m, r) => Math.max(m, r.n), 0) + 1;
  const dir = checkpointDir(o.runDir, o.attempt);
  mkdirSync(dir, { recursive: true });
  let local = "";
  for (;; n++) { // two sessions of one run may save at once: a number belongs to the one that made its file
    local = join(dir, `${n}.bundle`);
    try {
      writeFileSync(local, o.bytes, { mode: 0o600, flag: "wx" });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  { const fd = openSync(local, "r"); try { fullFlush(fd); } finally { closeSync(fd); } }
  const row: CheckpointRow = { v: 1, run: o.run, attempt: o.attempt, n, commit: o.commit, bytes: o.bytes.length, at: now().toISOString(), local, store: o.store ? o.store.where : null, stored_at: null, held: null };
  const scan = await scanCommit(o.bareDir, o.commit, o.base);
  if (!scan.clean) {
    const files = [...new Set(scan.hits.map((h) => h.file))].slice(0, 5).join(", ");
    const unread = scan.hits.find((h) => h.file === UNREAD);
    row.held = unread ? `${unread.rule}, so the checkpoint stays on this machine` : `a secret was found in ${files}; the checkpoint stays on this machine`;
  } else if (o.store) {
    try { await o.store.put(checkpointName(o.run, o.attempt, n), o.bytes); row.stored_at = now().toISOString(); } catch { /* tried again with the next checkpoint */ }
  }
  const f = checkpointsFile(o.runDir);
  if (!existsSync(f)) writeFileSync(f, "", { mode: 0o600 });
  appendFileSync(f, `${JSON.stringify(row)}\n`);
  { const fd = openSync(f, "r"); try { fullFlush(fd); } finally { closeSync(fd); } }
  return row;
}

/** Not called by anything yet: resume on another machine from the store is not joined in 13.6.0. */
export async function latestCheckpoint(store: CheckpointStore, run: string): Promise<{ name: string; bytes: Uint8Array } | null> {
  const all = await store.list(`runs/${run}/`);
  if (!all.length) return null;
  const top = [...all].sort((a, b) => (a.at === b.at ? (a.name < b.name ? -1 : 1) : a.at < b.at ? -1 : 1))[all.length - 1]!;
  const bytes = await store.get(top.name);
  return bytes ? { name: top.name, bytes } : null;
}
