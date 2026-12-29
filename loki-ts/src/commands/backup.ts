// loki control backup and loki control restore: the whole Hub in one file, and back. New file: no command file owns a copy of the Hub's store.
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isPgUrl, openDb, storeLabel } from "../../../packages/control-plane/src/db/migrate.ts";
import { auditContinuity } from "../../../packages/control-plane/src/server/audit_export.ts";
import { endSignIns, RESTORED_BY } from "../../../packages/control-plane/src/server/auth.ts";
import { setQueueSettings } from "../../../packages/control-plane/src/server/routes/queue.ts";
import { secretStore } from "../ship/secret_stores.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { redactSecrets } from "../util/redact.ts";
import { defaultPort, liveControlPlane, storeAt } from "./control.ts";

const BACKUP_USAGE = "Usage: loki control backup <file> [--with-keys | --org ID]\n";
const RESTORE_USAGE = "Usage: loki control restore <file> [--org ID --into COPY [--dry-run]]\n";
/** The document the Hub keeps the handed-over keys in. */
const KEPT = "doors/keys.key";
const NOT_AGENT = "a person does this; an agent's session cannot";
const out = (s: string): void => { process.stdout.write(`${s}\n`); };
const fail = (what: string, s: string): number => { process.stderr.write(`loki control ${what}: ${s}\n`); return 1; };

// Offline recovery of an organisation's directory and run history. Never carry sessions,
// tokens, local paths, queue work or automation settings into the receiving copy.
const byRun = "(source_id, run_id) in (select source_id, run_id from runs where org_id = ?)";
const scoped = "org_id = ?";
const selection = {
  orgs: "id = ? and owner = 0 and company_id is null",
  users: "id in (select user_id from memberships where org_id = ?)",
  memberships: scoped, teams: scoped, team_members: scoped, member_scopes: scoped,
  projects: scoped, project_repos: scoped, team_repos: scoped,
  sources: "id in (select source_id from runs where org_id = ?)",
  runs: scoped, changes: scoped, events: byRun, run_decisions: byRun, run_ready: byRun,
  actions: scoped, audit: scoped,
};
type Rows = Record<string, Record<string, string | number | null>[]>;

function snapshot(db: Database, org: string) {
  const rows: Rows = {};
  for (const [table, where] of Object.entries(selection)) {
    rows[table] = db.query(`select * from ${table} where ${where} order by ${table === "sources" || table === "users" ? "id" : "rowid"}`).all(org) as Rows[string];
  }
  if (rows.orgs!.length !== 1) throw new Error("expected one standalone, non-owner organisation");
  const counts = Object.fromEntries(Object.entries(rows).map(([table, data]) => [table, data.length]));
  return { version: 1, org, counts, audit: auditContinuity(db, org), rows };
}

// Check in an empty Hub first. A record already in the destination must never
// satisfy a missing reference in the archive, even when its id happens to match.
function checkReferences(db: Database): void {
  const missing = [
    "runs r left join sources s on s.id=r.source_id where s.id is null",
    "runs r left join changes c using(change_id) where r.change_id is not null and c.change_id is null",
    "changes c left join runs r on r.source_id=c.last_source_id and r.run_id=c.last_run_id and r.change_id=c.change_id where (c.last_source_id is not null or c.last_run_id is not null) and r.run_id is null",
    "team_members m left join teams t on t.id=m.team_id left join memberships u using(user_id) where t.id is null or u.user_id is null",
    "project_repos p left join projects j on j.id=p.project_id where j.id is null",
    "team_repos r left join teams t on t.id=r.team_id left join project_repos p on lower(p.repo)=lower(r.repo) where t.id is null or p.repo is null",
    "member_scopes m left join memberships u using(user_id) left join teams t on t.id=m.subject left join project_repos p on lower(p.repo)=lower(m.subject) where u.user_id is null or case m.scope when 'team' then t.id is null when 'repository' then p.repo is null else 1 end",
    "actions a left join runs r on a.target=r.source_id||'/'||r.run_id where a.kind like 'run.%' and a.kind!='run.remove' and a.result='ok' and a.target like '%/%' and r.run_id is null",
  ];
  for (const from of missing) if (db.query(`select 1 from ${from} limit 1`).get()) throw new Error(`broken reference in ${from.split(" ")[0]}`);
}

type Snapshot = ReturnType<typeof snapshot>;
function insertSnapshot(db: Database, copy: Snapshot): void {
  for (const table of Object.keys(selection)) {
    if (db.query("select 1 from sqlite_master where type='trigger' and tbl_name=?").get(table)) throw new Error(`unexpected trigger on ${table}`);
    const columns = (db.query(`pragma table_info(${table})`).all() as { name: string }[]).map(c => c.name);
    const insert = db.query(`insert into ${table} values (${columns.map(() => "?")})`);
    for (const row of copy.rows[table]!) {
      // Shared ids can only be reused unchanged. The round trip below checks every field.
      if ((table === "users" || table === "sources") && db.query(`select 1 from ${table} where id=?`).get(row.id!)) continue;
      if (table === "project_repos" && db.query("select 1 from project_repos where lower(repo)=lower(?) and org_id<>?").get(row.repo!, copy.org)) throw new Error("repository already assigned");
      insert.run(...columns.map(c => row[c]!));
    }
  }
  if (JSON.stringify(snapshot(db, copy.org)) !== JSON.stringify(copy)) throw new Error("scope, references, counts or audit links differ");
}

function validate(copy: Snapshot): void {
  const { sqlite } = openDb(":memory:");
  try {
    sqlite.exec("pragma foreign_keys=on");
    insertSnapshot(sqlite, copy);
    checkReferences(sqlite);
  } finally { sqlite.close(); }
}

function orgCopy(what: "backup" | "restore", args: readonly string[], env: NodeJS.ProcessEnv): number {
  const [file, flag, org, into, target, mode] = args, backup = what === "backup", dry = mode === "--dry-run";
  if (!file || file.startsWith("--") || flag !== "--org" || !org || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(org) ||
      (backup ? args.length !== 3 : into !== "--into" || !target || target.startsWith("--") || args.length !== (dry ? 6 : 5))) {
    process.stderr.write(backup ? BACKUP_USAGE : RESTORE_USAGE);
    return 2;
  }
  if (agentSeated(env)) return fail(what, NOT_AGENT);
  const store = storeAt(env), path = backup ? store : resolve(target!);
  try {
    if (args.some(a => a.includes("://")) || store.includes("://") || (env.LOKI_CONTROL_REQUIRE_POSTGRES ?? "0") !== "0" || !lstatSync(path).isFile()) throw new Error("requires a local SQLite file");
    const live = statSync(store, { throwIfNoEntry: false }), dest = statSync(path);
    if (!backup && live && live.dev === dest.dev && live.ino === dest.ino) throw new Error("restore into a separate offline copy");
    const why = refusalOf(path);
    if (why) throw new Error(why);
    const db = new Database(path, backup ? { readonly: true } : { readwrite: true, create: false });
    try {
      if (backup) {
        const copy = db.transaction(() => snapshot(db, org))();
        validate(copy);
        const data = JSON.stringify(copy);
        writeFileSync(file, data, { flag: "wx", mode: 0o600 });
        writeFileSync(`${file}.sha256`, createHash("sha256").update(data).digest("hex"), { flag: "wx", mode: 0o600 });
        out(JSON.stringify(copy.counts));
      } else {
        const data = readFileSync(file);
        if (createHash("sha256").update(data).digest("hex") !== readFileSync(`${file}.sha256`, "utf8").trim()) throw new Error("wrong archive checksum");
        const copy = JSON.parse(data.toString("utf8")) as Snapshot;
        if (copy.org !== org || copy.version !== 1) throw new Error("wrong organisation or archive version");
        validate(copy);
        db.exec("pragma foreign_keys=on");
        db.exec("begin immediate");
        try {
          insertSnapshot(db, copy);
          db.exec(dry ? "rollback" : "commit");
        } catch (e) { db.exec("rollback"); throw e; }
        out(`${dry ? "Dry run" : "Restored"} ${org} ${JSON.stringify(copy.counts)}`);
      }
    } finally { db.close(); }
    return 0;
  } catch (e) { return fail(what, redactSecrets((e as Error).message).slice(0, 200)); }
}

export async function backupCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  if (rest.includes("--org")) return orgCopy("backup", rest, env);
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
  let port = env["LOKI_CONTROL_PORT"] || String(defaultPort(env));
  if (env.LOKI_CONTROL_URL) {
    try {
      const u = new URL(env.LOKI_CONTROL_URL);
      if (["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && u.port) port = u.port;
    } catch { /* the configured port still needs checking */ }
  }
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return true;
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
    const journal = sqlite.query("PRAGMA journal_mode = DELETE").get() as { journal_mode: string } | null;
    if (journal?.journal_mode !== "delete") throw new Error("could not finish the restored store's journal");
  } finally { sqlite.close(); }
  return id;
}

export async function restoreCmd(rest: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (rest.includes("--org")) return orgCopy("restore", rest, env);
  if (rest.length !== 1 || rest[0]!.startsWith("--")) { process.stderr.write(RESTORE_USAGE); return 2; }
  if (agentSeated(env)) return fail("restore", NOT_AGENT);
  const file = resolve(rest[0]!), store = storeAt(env);
  if (isPgUrl(store)) return fail("restore", "this Hub keeps its data in a database server: load it with that server's own tool");
  if (await hubAnswers(env, store)) return fail("restore", "Stop the Hub first: loki control stop");
  if (!existsSync(file) || !statSync(file).isFile()) return fail("restore", `there is no file ${file}`);
  let want = "";
  try { want = readFileSync(`${file}.sha256`, "utf8").trim(); } catch { return fail("restore", `${file}.sha256 is missing, so the copy cannot be checked`); }
  if (hashOf(file) !== want) return fail("restore", "the copy does not match its sha256 file; it was changed or is not whole");
  // One private directory owns the copy and any sidecars SQLite creates, and excludes concurrent restores. Never reuse a directory left by an interrupted restore.
  const stage = `${store}.restoring`, next = join(stage, "copy");
  try {
    mkdirSync(dirname(store), { recursive: true, mode: 0o700 });
    mkdirSync(stage, { mode: 0o700 });
  } catch (e) {
    return fail("restore", (e as NodeJS.ErrnoException).code === "EEXIST"
      ? `another restore is in progress or was interrupted. Inspect ${stage} and the existing store before retrying`
      : "could not create a private folder beside the store");
  }
  const aside = `${store}.before-restore-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
  const tails = ["", "-wal", "-shm", "-journal"], moved: string[] = [];
  let stop: string;
  let recovery = false;
  try {
    copyFileSync(file, next, constants.COPYFILE_EXCL);
    chmodSync(next, 0o600);
    if (hashOf(next) !== want) return fail("restore", "the copy changed while it was being read");
    const why = refusalOf(next);
    if (why) return fail("restore", why);
    stop = stopCopy(next);
    // The Hub could have restarted while the copy was being checked and migrated. Check again before touching the old store.
    if (await hubAnswers(env, store)) return fail("restore", "Stop the Hub first: loki control stop");
    const previous = tails.filter((tail) => {
      const entry = lstatSync(store + tail, { throwIfNoEntry: false });
      if (entry && !entry.isFile()) throw new Error("the store or one of its journal files is not a regular file");
      if (lstatSync(aside + tail, { throwIfNoEntry: false })) throw new Error("the destination for the previous store already exists");
      return !!entry;
    });
    // The old journals must never be replayed into the restored copy. Keep them alongside the old database for recovery.
    for (const tail of previous) {
      renameSync(store + tail, aside + tail);
      moved.push(tail);
    }
    renameSync(next, store);
  } catch (e) {
    for (const tail of moved.reverse()) {
      try {
        if (lstatSync(store + tail, { throwIfNoEntry: false })) { recovery = true; continue; }
        renameSync(aside + tail, store + tail);
      } catch { recovery = true; }
    }
    if (recovery) return fail("restore", `restore was interrupted. Keep the Hub stopped and inspect ${aside} and ${stage} before retrying`);
    return fail("restore", `the copy could not be restored (${redactSecrets((e as Error).message).slice(0, 200)})`);
  } finally {
    if (!recovery) {
      // SQLite can leave a shared-memory sidecar on macOS even after a successful change of journal mode.
      for (const tail of tails) rmSync(next + tail, { force: true });
      rmdirSync(stage);
    }
  }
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
