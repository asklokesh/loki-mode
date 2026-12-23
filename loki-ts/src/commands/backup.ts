// loki control backup and loki control restore: the whole Hub in one file, and back. New file: no command file owns a copy of the Hub's store.
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isPgUrl, openDb, storeLabel } from "../../../packages/control-plane/src/db/migrate.ts";
import { endSignIns, RESTORED_BY } from "../../../packages/control-plane/src/server/auth.ts";
import { setQueueSettings } from "../../../packages/control-plane/src/server/routes/queue.ts";
import { secretStore } from "../ship/secret_stores.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { redactSecrets } from "../util/redact.ts";
import { defaultPort, liveControlPlane, storeAt } from "./control.ts";

const BACKUP_USAGE = "Usage: loki control backup <file> [--with-keys]\n";
const RESTORE_USAGE = "Usage: loki control restore <file>\n";
/** The document the Hub keeps the handed-over keys in. */
const KEPT = "doors/keys.key";
const NOT_AGENT = "a person does this; an agent's session cannot";
const out = (s: string): void => { process.stdout.write(`${s}\n`); };
const fail = (what: string, s: string): number => { process.stderr.write(`loki control ${what}: ${s}\n`); return 1; };

export async function backupCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const files = rest.filter((a) => !a.startsWith("--")), flags = rest.filter((a) => a.startsWith("--"));
  if (files.length !== 1 || flags.some((f) => f !== "--with-keys")) { process.stderr.write(BACKUP_USAGE); return 2; }
  if (agentSeated(env)) return fail("backup", NOT_AGENT);
  const to = resolve(files[0]!);
  let res: Response;
  try {
    res = await fetch(`${o.url}/v1/backup`, { method: "POST", headers: { ...hubHeaders(env, o.url), "content-type": "application/json" }, body: JSON.stringify({ to, with_keys: flags.length > 0 }) });
  } catch (e) { return fail("backup", `the Hub did not answer (${(e as Error).message})`); }
  const a = (await res.json().catch(() => ({}))) as { error?: string; last?: { file: string; size_bytes: number | null; with_keys: boolean } | null };
  if (!res.ok || !a.last) return fail("backup", a.error ?? `the Hub answered HTTP ${res.status}`);
  out(`Copied this Hub to ${a.last.file} (${a.last.size_bytes ?? 0} bytes).`);
  out(a.last.with_keys ? `The kept keys are in ${a.last.file}.keys: keep it as safe as the keys themselves.` : `No key is in this copy; ${a.last.file}.keys names the ones to paste again.`);
  return 0;
}

/** True when a Hub that uses this store, or one that does not say which it uses, answers on this computer. */
async function hubAnswers(env: NodeJS.ProcessEnv, store: string): Promise<boolean> {
  if (!env["LOKI_CONTROL_URL"] && (await liveControlPlane(env, { replace: false }))) return true;
  const port = env["LOKI_CONTROL_PORT"] || String(defaultPort(env));
  try {
    const h = (await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })).json()) as { service?: string; db?: string | null };
    return h.service === "loki-control" && (!h.db || h.db === storeLabel(store));
  } catch { return false; }
}

const hashOf = (file: string): string => {
  const hash = createHash("sha256"), chunk = Buffer.alloc(1 << 20), fd = openSync(file, "r");
  try {
    for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk)) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
};

/** Why this version cannot take the copy, or null. */
function refusalOf(file: string): string | null {
  try {
    const journal = JSON.parse(readFileSync(join(REPO_ROOT, "packages/control-plane/drizzle/meta/_journal.json"), "utf8")) as { entries: { when: number }[] };
    const newest = Math.max(...journal.entries.map((e) => e.when));
    const copy = new Database(file, { readonly: true });
    try {
      const made = (copy.query("select max(created_at) m from __drizzle_migrations").get() as { m: number | null }).m;
      return Number(made ?? 0) > newest ? "this copy was made by a newer version of Loki; upgrade first" : null;
    } finally {
      copy.close();
    }
  } catch (e) { return `this is not a copy of a Hub that can be read (${(e as Error).message})`; }
}

/** The copy is of an earlier moment: its queue, its standing takes and its switches would start work a second time, and it still has sign-ins that were ended since.
 *  So it comes back stopped, with nobody signed in, and a person lifts the stop. */
export function stopCopy(file: string): string {
  const { sqlite } = openDb(file), id = randomUUID(), why = "This Hub was restored from a copy. Look at what is queued and what starts by itself, then lift this stop.";
  try {
    endSignIns(sqlite);
    sqlite.query("insert into stops (id, kind, target, org_id, reason, stopped_by, stopped_at, reached, lifted_at, lifted_by) values (?, 'all', '*', null, ?, ?, ?, ?, null, null)")
      .run(id, why, RESTORED_BY, new Date().toISOString(), JSON.stringify({ gates: 0, boxes: 0, items: 0, not_reached: [], still_alive: [], halt_set: true }));
    const r = setQueueSettings(sqlite, { halt: true, reason: why });
    if (r.status !== 200) throw new Error(String(r.body.error ?? r.status));
    sqlite.exec("PRAGMA journal_mode = DELETE");
  } finally { sqlite.close(); }
  return id;
}

export async function restoreCmd(rest: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (rest.length !== 1 || rest[0]!.startsWith("--")) { process.stderr.write(RESTORE_USAGE); return 2; }
  if (agentSeated(env)) return fail("restore", NOT_AGENT);
  const file = resolve(rest[0]!), store = storeAt(env);
  if (isPgUrl(store)) return fail("restore", "this Hub keeps its data in a database server: load it with that server's own tool");
  if (await hubAnswers(env, store)) return fail("restore", "Stop the Hub first: loki control stop");
  if (!existsSync(file) || !statSync(file).isFile()) return fail("restore", `there is no file ${file}`);
  let want = "";
  try { want = readFileSync(`${file}.sha256`, "utf8").trim(); } catch { return fail("restore", `${file}.sha256 is missing, so the copy cannot be checked`); }
  if (hashOf(file) !== want) return fail("restore", "the copy does not match its sha256 file; it was changed or is not whole");
  const why = refusalOf(file);
  if (why) return fail("restore", why);
  mkdirSync(dirname(store), { recursive: true, mode: 0o700 });
  const next = `${store}.restoring-${process.pid}`;
  copyFileSync(file, next);
  chmodSync(next, 0o600);
  let stop: string;
  try { stop = stopCopy(next); } catch (e) {
    for (const tail of ["", "-wal", "-shm"]) rmSync(`${next}${tail}`, { force: true });
    return fail("restore", `the copy could not be brought to this version, so nothing was changed (${redactSecrets((e as Error).message).slice(0, 200)})`);
  }
  const aside = `${store}.before-restore-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  // the journal files move with their store: left behind, they would be replayed into the copy
  for (const tail of ["", "-wal", "-shm"]) {
    if (existsSync(`${store}${tail}`)) renameSync(`${store}${tail}`, `${aside}${tail}`);
  }
  renameSync(next, store);
  out(`Restored this Hub from ${file}.`);
  if (existsSync(aside)) out(`The store that was here is kept at ${aside}.`);
  try {
    if (existsSync(`${file}.keys`)) {
      const k = JSON.parse(readFileSync(`${file}.keys`, "utf8")) as { values?: Record<string, string>; names?: string[] };
      if (k.values) {
        const doc = secretStore(env).read(KEPT);
        secretStore(env).write(KEPT, `${JSON.stringify({ ...(doc ? (JSON.parse(doc) as Record<string, string>) : {}), ...k.values })}\n`);
        out(`Kept keys brought back: ${Object.keys(k.values).join(", ") || "none"}.`);
      } else if (k.names?.length) {
        out(`Paste these keys again in Settings: ${k.names.join(", ")}.`);
      }
    } else {
      out(`${file}.keys is missing, so paste any kept key again in Settings.`);
    }
  } catch (e) {
    out(`The keys could not be brought back (${e instanceof SyntaxError ? "a file of keys cannot be read" : redactSecrets((e as Error).message).slice(0, 200)}); paste them again in Settings.`);
  }
  out("Every sign-in, sign-in link and token of the copy is ended: people sign in again, and tokens of workers and other computers are made anew. This computer's own token still works.");
  out("Start it with: loki dashboard");
  out(`Nothing starts by itself until you lift the stop in the Hub, or with: loki control stop --fleet --lift ${stop}`);
  return 0;
}
