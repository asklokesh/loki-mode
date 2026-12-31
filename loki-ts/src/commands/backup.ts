// loki control backup and loki control restore: the whole Hub in one file with its receipts, logs, pictures and proof pages in a folder beside it, and back.
// New file: no command file owns a copy of the Hub's store.
import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { dbOf, hashOf, isPgUrl, openCurrentReadOnly, openDb, openReadOnly } from "../../../packages/control-plane/src/db/migrate.ts";
import { carryWork, endWork, WORK_MISSING, WORK_NOT_CARRIED, WORK_SELECTION, WORK_TRIGGERS } from "../../../packages/control-plane/src/db/org_work.ts";
import { auditContinuity } from "../../../packages/control-plane/src/server/audit_export.ts";
import { endSignIns, RESTORED_BY } from "../../../packages/control-plane/src/server/auth.ts";
import { orgRowCounts, ownerOrg, pinOf, pinRefusal, REGION_KIND, regionsOutside } from "../../../packages/control-plane/src/db/tenancy.ts";
import { audit } from "../../../packages/control-plane/src/server/audit.ts";
import { seenHome } from "../../../packages/control-plane/src/server/routes/artifacts.ts";
import { collectFiles, KEYS_FOLDER, keptValues, NEVER_COPIED, ORG_SETTINGS, writeCopy, type BackupFiles } from "../../../packages/control-plane/src/server/routes/backup.ts";
import { setQueueSettings } from "../../../packages/control-plane/src/server/routes/queue.ts";
import { secretStore } from "../ship/secret_stores.ts";
import { traceOfAct } from "../trace/ids.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { redactSecrets } from "../util/redact.ts";
import { readPlain, sha256Of, verifyFiles } from "./export_verify.ts";
import { hubAnswers, storeAt } from "./control.ts";

const BACKUP_USAGE = "Usage: loki control backup <file> [--with-keys | --org ID] [--files-only]\n       loki control backup <file> --check   (offline: the copy and its files against their checksums, and its receipts against the keys in it)\n";
const RESTORE_USAGE = "Usage: loki control restore <file> [--org ID --into COPY [--dry-run]]\n       loki control restore --loaded    (after loading a database server dump, before the Hub starts)\n";
/** What the whole-Hub copy does not carry (routes/backup.ts takes the database, the files and doors/keys.key). */
const NOT_COPIED = `${NEVER_COPIED} Keep those yourself.`;
/** The document the Hub keeps the handed-over keys in. */
const KEPT = "doors/keys.key";
const NOT_AGENT = "a person does this; an agent's session cannot";
const out = (s: string): void => { process.stdout.write(`${s}\n`); };
const fail = (what: string, s: string): number => { process.stderr.write(`loki control ${what}: ${s}\n`); return 1; };

// Offline recovery of an organisation's directory, run history, work and the limits its admins set. Never carry sessions,
// tokens, local paths or automation settings into the receiving copy; queue work comes back held and grants ended (db/org_work.ts).
const byRun = "(source_id, run_id) in (select source_id, run_id from runs where org_id = ?)";
const scoped = "org_id = ?";
const selection = {
  orgs: "id = ? and owner = 0 and company_id is null",
  users: "id in (select user_id from memberships where org_id = ?1 union select user_id from identities where org_id = ?1)",
  // Who the organisation knows, and who it removed (active 0): a person it does not know is new at the next sign-in, so a copy without these lets a removed one back in.
  identities: scoped,
  memberships: scoped, teams: scoped, team_members: scoped, member_scopes: scoped,
  projects: scoped, project_repos: scoped, team_repos: scoped,
  sources: "id in (select source_id from runs where org_id = ?)",
  runs: scoped, changes: scoped, events: byRun, run_decisions: byRun, run_ready: byRun,
  actions: scoped, audit: scoped,
  // Restrictions, not permissions: a copy without them would let a run spend or send code where the organisation forbade it, start stopped work or keep
  // records past the time its admin set.
  spend_caps: scoped, model_endpoints: scoped, budget_reservations: scoped, team_pools: scoped, stops: scoped, retention: scoped,
  // What people told runs: without it a team that takes over cannot see why a run did what it did.
  run_notes: scoped, run_answers: scoped,
  ...WORK_SELECTION,
};
/** Tables an earlier version did not carry: an archive without one still restores, and names what it lacks. */
const LIMITS = ["identities", "spend_caps", "model_endpoints", "team_pools", "stops", "retention", "run_notes", "run_answers", ...Object.keys(WORK_SELECTION)];
type Rows = Record<string, Record<string, string | number | null>[]>;
/** A store an earlier version made, not yet opened by this one, lacks the newest tables: each reads as empty. */
const NEWEST = ["identities", "budget_reservations", ...Object.keys(WORK_SELECTION)];
const lacks = (db: Database, table: string): boolean => NEWEST.includes(table) && !db.query("select 1 from sqlite_master where type='table' and name=?").get(table);

function snapshot(db: Database, org: string) {
  const rows: Rows = {};
  for (const [table, where] of Object.entries(selection)) {
    rows[table] = lacks(db, table) ? [] : db.query(`select * from ${table} where ${where} order by ${table === "sources" || table === "users" ? "id" : "rowid"}`).all(org) as Rows[string];
  }
  if (rows.orgs!.length !== 1) throw new Error("expected one standalone, non-owner organisation");
  carryWork(db, rows);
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
  ];
  for (const from of [...missing, ...WORK_MISSING]) if (db.query(`select 1 from ${from} limit 1`).get()) throw new Error(`broken reference in ${from.split(" ")[0]}`);
}

type Snapshot = ReturnType<typeof snapshot>;
function insertSnapshot(db: Database, copy: Snapshot): void {
  for (const table of Object.keys(selection)) {
    const triggers = db.query("select name from sqlite_master where type='trigger' and tbl_name=?").all(table) as { name: string }[];
    if (triggers.some(t => !WORK_TRIGGERS.includes(t.name))) throw new Error(`unexpected trigger on ${table}`);
    if (lacks(db, table)) {
      if (copy.rows[table]!.length) throw new Error(`the store lacks ${table}: start this version's Hub on it once, then restore`);
      continue;
    }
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

/** Where this Hub keeps the start logs beside its store; a Hub on a database server keeps none. */
const requestsOf = (store: string): string | null => (isPgUrl(store) ? null : join(dirname(resolve(store)), "requests"));

function said(f: BackupFiles): void {
  out(`${f.count} files are in ${f.folder}. ${f.left_out.length} were left out; manifest.json there names each one and why.`);
}

/** The files of one organisation, beside its records. What could not be attributed is named here, to the person running this, and only counted in the copy. */
function orgFiles(sqlite: Database, store: string, file: string, org: string, records: string | null, env: NodeJS.ProcessEnv): void {
  const requestsDir = requestsOf(store);
  const f = collectFiles({ sqlite, folder: resolve(`${file}.files`), org, home: seenHome(requestsDir), requestsDir, kept: keptValues(secretStore(env).read(KEPT)), records_sha256: records });
  said(f);
  if (f.unattributed.length) out(`Left out because their organisation could not be established (${f.unattributed.length}):\n${f.unattributed.map((u) => `  ${u.path}: ${u.why}`).join("\n")}`);
}

/** The files of an organisation alone, which also works when the store is a database server. */
function orgFilesOnly(file: string, org: string, env: NodeJS.ProcessEnv): number {
  const store = storeAt(env);
  let sqlite: Database;
  // nothing is copied out of a store a newer Loki changed; the sentence is not cut, it names the way back
  try { sqlite = openCurrentReadOnly(store); } catch (e) { return fail("backup", redactSecrets((e as Error).message.split("\n")[0]!)); }
  try {
    try {
      if (!sqlite.query("select 1 x from orgs where id = ? and owner = 0 and company_id is null").get(org)) throw new Error("expected one standalone, non-owner organisation");
      orgFiles(sqlite, store, file, org, null, env);
    } finally { sqlite.close(); }
    return 0;
  } catch (e) { return fail("backup", redactSecrets((e as Error).message).slice(0, 200)); }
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
        if (existsSync(`${file}.files`)) throw new Error(`${file}.files exists already; a copy is never written over a file`);
        writeFileSync(file, data, { flag: "wx", mode: 0o600 });
        writeFileSync(`${file}.sha256`, createHash("sha256").update(data).digest("hex"), { flag: "wx", mode: 0o600 });
        out(JSON.stringify(copy.counts));
        orgFiles(db, store, file, org, sha256Of(data), env);
        const behind = orgRowCounts(db, org).filter((t) => t.rows !== 0 && !(t.table in selection));
        const written = ORG_SETTINGS.filter((t) => existsSync(`${file}.files/settings/${t}.json`));
        if (behind.length) out(`Not carried in the records of this copy, so a restore does not bring them: ${behind.map((t) => `${t.table} (${t.rows ?? "not counted"})`).join(", ")}.${written.length ? ` Of these, ${written.join(", ")} are written to ${file}.files/settings to read.` : ""} A copy of the whole Hub (loki control backup <file>) has all of them.`);
        process.stderr.write("This organisation copy carries its queue items with their requests and results, its grants and its knowledge. It does not carry campaigns: a copy of the whole Hub (loki control backup <file>) does.\n");
      } else {
        const data = readFileSync(file);
        if (createHash("sha256").update(data).digest("hex") !== readFileSync(`${file}.sha256`, "utf8").trim()) throw new Error("wrong archive checksum");
        const copy = JSON.parse(data.toString("utf8")) as Snapshot;
        if (copy.org !== org || copy.version !== 1) throw new Error("wrong organisation or archive version");
        const pin = (copy.rows.actions ?? []).filter((a) => a.kind === REGION_KIND).sort((a, b) => Number(b.id) - Number(a.id))[0];
        const outside = pin ? pinRefusal(org, pinOf(pin.detail), env) : null;
        if (outside) { process.stderr.write(`loki control restore: ${outside}. Restore it into a Hub in its region.\n`); return 1; }
        const absent = Object.keys(selection).filter((t) => !copy.rows[t]);
        // an archive made before the limits were carried still restores, and says that it brought none
        if (absent.some((t) => !LIMITS.includes(t) && t !== "budget_reservations")) throw new Error("the archive lacks a table");
        for (const t of absent) { copy.rows[t] = []; copy.counts[t] = 0; }
        if (Object.keys(copy.rows).some((t) => !(t in selection))) throw new Error("the archive holds a table this version does not know");
        // the round trip compares text, so the tables filled in above take this version's order
        copy.rows = Object.fromEntries(Object.keys(selection).map((t) => [t, copy.rows[t]!]));
        copy.counts = Object.fromEntries(Object.keys(selection).map((t) => [t, copy.counts[t]!]));
        endWork(copy.rows, new Date().toISOString());
        const limits = absent.filter((t) => t !== "budget_reservations" && t !== "identities");
        if (limits.length) out(`This archive carries no ${limits.join(" or ")}: check limits, notes and work in the copy against the Hub before work starts.`);
        if (absent.includes("identities")) out("This archive does not say who was removed from the organisation: a removed person who can still sign in at your identity provider is let in as new. Remove them again before you set up sign-in.");
        if (absent.includes("budget_reservations")) out("This archive carries no budget_reservations: nothing is set aside for runs that were still going when it was made.");
        validate(copy);
        // a checksum written beside the copy before stays a true one; one that no longer matched is left to fail
        const stampThere = !!lstatSync(`${path}.sha256`, { throwIfNoEntry: false }), stamp = readPlain(`${path}.sha256`)?.toString("utf8").trim();
        const stamped = stampThere ? stamp !== undefined && stamp === hashOf(path) : true;
        db.exec("pragma foreign_keys=on");
        db.exec("begin immediate");
        try {
          insertSnapshot(db, copy);
          db.exec(dry ? "rollback" : "commit");
        } catch (e) { db.exec("rollback"); throw e; }
        out(`${dry ? "Dry run" : "Restored"} ${org} ${JSON.stringify(copy.counts)}`);
        out(WORK_NOT_CARRIED);
        const folder = resolve(`${file}.files`);
        if (!dry && existsSync(folder)) {
          const files = verifyFiles(folder);
          if (files.ok && files.manifest?.records_sha256 === sha256Of(data)) restoreFiles(folder, seenHome(requestsOf(store)), files.manifest.files.map((f) => f.path));
          else out(`The files in ${folder} were not put back: ${files.problems[0] ?? "they were written for another copy"}.`);
        }
        // with another reader on the copy the file does not hold everything yet, and no checksum may say it does
        if (!dry && stamped && (db.query("pragma wal_checkpoint(truncate)").get() as { busy: number }).busy === 0) {
          writeFileSync(`${path}.sha256`, hashOf(path), { mode: 0o600 });
          out(`To make this copy the store of a Hub: stop that Hub, then loki control restore ${path}`);
        }
      }
    } finally { db.close(); }
    return 0;
  } catch (e) { return fail(what, redactSecrets((e as Error).message).slice(0, 200)); }
}

/** Offline: the copy against its checksum, the folder of files against its list, and its receipts against its keys. Needs no Hub. */
async function checkCopy(path: string): Promise<number> {
  const problems: string[] = [];
  const data = readPlain(path);
  let records: string | null = null;
  if (data) {
    records = sha256Of(data);
    if (records !== (readPlain(`${path}.sha256`)?.toString("utf8").trim() ?? "")) problems.push(`${path} does not match ${path}.sha256`);
  }
  const files = verifyFiles(`${path}.files`);
  problems.push(...files.problems);
  const of = files.manifest?.records_sha256;
  if (of && of !== records) problems.push("the files were written for another copy than this one");
  if (!data && of) problems.push(`there is no file ${path}`);
  const receipts = !problems.length && files.manifest ? await (await import("../engine10/verify_cmd.ts")).checkReceipts(`${path}.files`, KEYS_FOLDER, files.manifest.files.map((f) => f.path), files.manifest.left_out.map((l) => l.path)) : null;
  problems.push(...(receipts?.tampered ?? []));
  if (problems.length) return fail("backup", problems.join("\n"));
  out(`${data ? "The copy matches its checksum. " : ""}${files.files} files match the list. The list is not signed, so this does not show who made the copy.`);
  if (receipts) out(receipts.said);
  return receipts?.unchecked ? 3 : 0;
}

export async function backupCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const filesOnly = rest.includes("--files-only"), args = rest.filter((a) => a !== "--files-only");
  if (args.includes("--check")) {
    const at = args.filter((a) => a !== "--check");
    if (at.length !== 1 || at[0]!.startsWith("--")) { process.stderr.write(BACKUP_USAGE); return 2; }
    return checkCopy(resolve(at[0]!));
  }
  if (args.includes("--org")) {
    if (!filesOnly) return orgCopy("backup", args, env);
    const [file, flag, org] = args;
    if (args.length !== 3 || !file || file.startsWith("--") || flag !== "--org" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(org ?? "")) { process.stderr.write(BACKUP_USAGE); return 2; }
    if (agentSeated(env)) return fail("backup", NOT_AGENT);
    return orgFilesOnly(file, org!, env);
  }
  const files = args.filter((a) => !a.startsWith("--")), flags = args.filter((a) => a.startsWith("--"));
  if (files.length !== 1 || flags.some((f) => f !== "--with-keys") || (filesOnly && flags.length)) { process.stderr.write(BACKUP_USAGE); return 2; }
  if (agentSeated(env)) return fail("backup", NOT_AGENT);
  const to = resolve(files[0]!);
  let res: Response;
  try {
    res = await fetch(`${o.url}/v1/backup`, { method: "POST", headers: { ...hubHeaders(env, o.url), "content-type": "application/json" }, body: JSON.stringify({ to, with_keys: flags.length > 0, files_only: filesOnly }) });
  } catch (e) { return fail("backup", `the Hub did not answer (${(e as Error).message})`); }
  if (res.status === 404 && ((await res.clone().json().catch(() => null)) as { code?: string } | null)?.code === "route_not_served") {
    const made = await copyHere(to, flags.length > 0, filesOnly, o.url, env);
    if (made !== null) return made;
  }
  const a = (await res.json().catch(() => ({}))) as { error?: string; files?: BackupFiles; last?: { file: string; size_bytes: number | null; with_keys: boolean } | null };
  if (!res.ok || (!filesOnly && !a.last)) return fail("backup", a.error ?? `the Hub answered HTTP ${res.status}`);
  if (filesOnly) {
    // an older Hub ignores files_only and writes its usual copy
    if (!a.files) return fail("backup", "this Hub did not say it wrote the files; upgrade it first");
    out("The database is not in this copy.");
  } else {
    out(`Copied this Hub to ${a.last!.file} (${a.last!.size_bytes ?? 0} bytes).`);
    out(a.last!.with_keys ? `The kept keys are in ${a.last!.file}.keys: keep it as safe as the keys themselves.` : `No key is in this copy; ${a.last!.file}.keys names the ones handed over in Settings, to paste again.`);
  }
  if (a.files) said(a.files);
  else out("This Hub put no receipts, logs, pictures or proof pages beside the copy.");
  out(NOT_COPIED);
  return 0;
}

/** Whether the process with this number on this computer has the file open (Linux /proc). The same path names another store in another container. */
function holdsOpen(pid: unknown, file: string): boolean {
  if (!Number.isInteger(pid)) return false;
  try {
    const want = realpathSync(file);
    return readdirSync(`/proc/${pid}/fd`).some((f) => { try { return readlinkSync(`/proc/${pid}/fd/${f}`) === want; } catch { return false; } });
  } catch { return false; }
}

const BY_HAND = "loki control backup on the Hub's computer";
/** A Hub open to other computers (every container install) serves no route that writes files on its machine. On that machine the same copy is taken from
 *  the store file, which whoever runs this must be able to read and write. The Hub at the loopback address has to name the same file as its store, and its
 *  process has to hold that file open here: a forwarded port to another Hub, or one that cannot be checked, gets no copy. The store is not migrated: a newer command leaves an older running Hub's tables as they are.
 *  null: not this computer's Hub, so its answer stands. */
async function copyHere(to: string, withKeys: boolean, filesOnly: boolean, url: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  const store = storeAt(env);
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?$/.test(url) || isPgUrl(store) || !existsSync(store)) return null;
  const health = await fetch(`${url.replace(/\/$/, "")}/health`, { headers: hubHeaders(env, url) }).then((r) => r.json()).catch(() => null) as { db?: unknown; pid?: unknown } | null;
  if (typeof health?.db !== "string" || resolve(health.db) !== resolve(store) || !holdsOpen(health.pid, store)) return null;
  const taken = [`${to}.files`, ...(filesOnly ? [] : [to, `${to}.sha256`, `${to}.keys`])].find((f) => existsSync(f));
  if (taken) return fail("backup", `${taken} exists already; a copy is never written over a file`);
  // nothing is copied out of, or written into, a store a newer Loki changed
  try { openCurrentReadOnly(store).close(); } catch (e) { return fail("backup", redactSecrets((e as Error).message.split("\n")[0]!)); }
  const sqlite = new Database(store, { readwrite: true, create: false }), id = randomBytes(8).toString("hex");
  try {
    sqlite.exec("pragma busy_timeout = 5000"); // the Hub is writing beside us
    const org = ownerOrg(dbOf(sqlite)) ?? "", trace_id = traceOfAct(null, id);
    const record = (result: "intent" | "ok" | "failed"): void => {
      audit(dbOf(sqlite), { kind: "backup.copy", target: to, result, detail: JSON.stringify({ by: BY_HAND, with_keys: withKeys, work: null, run: null, trace_id }), org: org || undefined });
    };
    record("intent");
    try {
      const files = writeCopy({ sqlite, to, withKeys, filesOnly, org, id, by: BY_HAND, requestsDir: requestsOf(store) });
      record("ok");
      if (filesOnly) out("The database is not in this copy.");
      else {
        out(`Copied this Hub to ${to} (${statSync(to).size} bytes).`);
        out(withKeys ? `The kept keys are in ${to}.keys: keep it as safe as the keys themselves.` : `No key is in this copy; ${to}.keys names the ones handed over in Settings, to paste again.`);
      }
      said(files);
      out(NOT_COPIED);
      return 0;
    } catch (e) {
      record("failed");
      // a parse error quotes the text it read, and that text is the kept keys
      const why = e instanceof SyntaxError ? "the file of kept keys cannot be read" : redactSecrets((e as Error).message).slice(0, 200);
      return fail("backup", `The copy could not be made: ${why}`);
    }
  } finally { sqlite.close(); }
}

/** Puts back what the Hub itself keeps beside its store. A file that is there already stays, and run folders stay in the copy: they belong to repositories. */
function restoreFiles(folder: string, home: string, paths: readonly string[]): void {
  let put = 0, kept = 0;
  const refused: string[] = [];
  for (const path of paths) {
    const [top, ...rest] = path.split("/");
    const under = top === "seen" || top === "proof-pages" ? top : top === "logs" ? "requests" : null;
    if (!under || (top === "proof-pages" && path.endsWith("/index.html"))) continue;
    let dir = home;
    try {
      // one folder at a time, so that a link in the way is never written through
      for (const part of [under, ...rest.slice(0, -1)]) {
        dir = join(dir, part);
        if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
        if (!lstatSync(dir).isDirectory()) throw new Error("not a folder");
      }
      const to = join(dir, rest[rest.length - 1]!);
      if (lstatSync(to, { throwIfNoEntry: false })) { kept++; continue; }
      copyFileSync(join(folder, path), to, constants.COPYFILE_EXCL);
      chmodSync(to, 0o600);
      put++;
    } catch { refused.push(path); }
  }
  out(`Put back ${put} files under ${home}${kept ? `; ${kept} were there already and were left as they are` : ""}. Run folders stay readable in ${join(folder, "runs")}.`);
  if (refused.length) out(`Could not put back:\n${refused.map((p) => `  ${p}`).join("\n")}`);
}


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

/** The organisations of a store that a Hub in this environment may not hold (db/tenancy.ts region pin). */
function outsideRegions(store: string, env: NodeJS.ProcessEnv): string[] {
  const db = openReadOnly(store);
  try { return regionsOutside(db, env); } finally { db.close(); }
}

/** The copy is of an earlier moment: its queue, its standing takes and its switches would start work a second time, and it still has sign-ins that were ended since.
 *  So it comes back stopped, with nobody signed in, and a person lifts the stop. */
export function stopCopy(file: string): string {
  const { sqlite } = openDb(file), id = `stp_${randomBytes(8).toString("hex")}`, why = "This Hub was restored from a copy. Look at what is queued and what starts by itself, then lift this stop.";
  try {
    endSignIns(sqlite);
    sqlite.query("insert into stops (id, kind, target, org_id, reason, stopped_by, stopped_at, reached, lifted_at, lifted_by) values (?, 'all', '*', null, ?, ?, ?, ?, null, null)")
      .run(id, why, RESTORED_BY, new Date().toISOString(), JSON.stringify({ gates: 0, boxes: 0, items: 0, not_reached: [], still_alive: [], halt_set: true }));
    const r = setQueueSettings(sqlite, { halt: true, reason: why });
    if (r.status !== 200) throw new Error(String(r.body.error ?? r.status));
    if (!isPgUrl(file)) {
      const journal = sqlite.query("PRAGMA journal_mode = DELETE").get() as { journal_mode: string } | null;
      if (journal?.journal_mode !== "delete") throw new Error("could not finish the restored store's journal");
    }
  } finally { sqlite.close(); }
  return id;
}

export async function restoreCmd(rest: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  if (rest.includes("--org")) return orgCopy("restore", rest, env);
  const loaded = rest.length === 1 && rest[0] === "--loaded";
  if (rest.length !== 1 || (!loaded && rest[0]!.startsWith("--"))) { process.stderr.write(RESTORE_USAGE); return 2; }
  if (agentSeated(env)) return fail("restore", NOT_AGENT);
  const file = resolve(rest[0]!), store = storeAt(env);
  if (loaded) {
    // A dump loaded by a database tool brings back ended sign-ins and queued work, exactly as a copied file would.
    if (!isPgUrl(store)) return fail("restore", "--loaded is for a Hub on a database server; give a file instead");
    if (await hubAnswers(env, store)) return fail("restore", "Stop the Hub first: loki control stop");
    try {
      stoppedNote(stopCopy(store));
      for (const no of outsideRegions(store, env)) out(`${no}.`);
    } catch (e) { return fail("restore", `the loaded store could not be stopped; keep the Hub down (${redactSecrets((e as Error).message).slice(0, 200)})`); }
    return 0;
  }
  if (isPgUrl(store)) return fail("restore", "this Hub keeps its data in a database server: load it with that server's own tool, then run loki control restore --loaded before the Hub starts");
  if (await hubAnswers(env, store)) return fail("restore", "Stop the Hub first: loki control stop");
  if (!existsSync(file) || !statSync(file).isFile()) return fail("restore", `there is no file ${file}`);
  let want = "";
  try { want = readFileSync(`${file}.sha256`, "utf8").trim(); } catch { return fail("restore", `${file}.sha256 is missing, so the copy cannot be checked`); }
  if (hashOf(file) !== want) return fail("restore", "the copy does not match its sha256 file; it was changed or is not whole");
  const folder = `${file}.files`, files = lstatSync(folder, { throwIfNoEntry: false }) ? verifyFiles(folder) : null;
  if (files && (!files.ok || files.manifest?.records_sha256 !== want)) return fail("restore", `${folder} is not the files of this copy as they were written (${files.problems[0] ?? "it names another copy"}); move it aside to restore without them`);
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
    const outside = outsideRegions(next, env);
    if (outside.length) return fail("restore", `${outside.join(". ")}. Restore this copy on a Hub in that region`);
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
  if (files) restoreFiles(folder, dirname(resolve(store)), files.manifest!.files.map((f) => f.path));
  else out(`${folder} is missing, so no receipts, logs, pictures or proof pages were put back.`);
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
  stoppedNote(stop);
  return 0;
}

function stoppedNote(stop: string): void {
  out("Every sign-in, sign-in link and token of the copy is ended: people sign in again, and tokens of workers and other computers are made anew. This computer's own token still works.");
  out("Start it with: loki dashboard");
  out(`Nothing starts by itself until you lift the stop in the Hub, or with: loki control stop --fleet --lift ${stop}`);
}
