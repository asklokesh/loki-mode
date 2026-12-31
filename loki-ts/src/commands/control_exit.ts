// loki control upgrade-preview and loki control leave: what an upgrade would change, and what is left to do before a Hub is gone. Both only read; they
// delete, migrate and uninstall nothing. New file: no command file owns upgrading or leaving.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isPgUrl, openReadOnly, postgresRefusal, previewMigrations, storeLabel, storeRefusal, tableNames, type MigrationPreview } from "../../../packages/control-plane/src/db/migrate.ts";
import { instancePath, isLoopbackHttp } from "../../../packages/control-plane/src/shipper/discover.ts";
import { lokiHome } from "../ship/secret_stores.ts";
import { verifyFiles } from "./export_verify.ts";
import { redactSecrets } from "../util/redact.ts";
import { defaultPort, storeAt, unattendedFiles } from "./control.ts";

const PREVIEW_USAGE = "Usage: loki control upgrade-preview [--db STORE] [--json]\n";
const LEAVE_USAGE = `Usage: loki control leave [export | verify | delete | uninstall] [--export FILE] [--db STORE] [--json]
  Checks each step of leaving and deletes nothing. --export names the copy you made with loki control backup.
  Exit 0: every check is done. 1: something is not done. 3: nothing is known to be left, but a check could not be made.
`;

const STEPS = ["export", "verify", "delete", "uninstall"] as const;
type Step = (typeof STEPS)[number];
export interface Check { step: Step; state: "done" | "not done" | "unknown"; what: string; say: string }
const check = (step: Step) => (what: string, state: Check["state"], say: string): Check => ({ step, what, state, say });

interface Args { db: string | undefined; export: string | undefined; json: boolean; words: string[] }
function parse(rest: readonly string[], valued: readonly string[]): Args | null {
  const a: Args = { db: undefined, export: undefined, json: false, words: [] };
  for (let i = 0; i < rest.length; i++) {
    const x = rest[i]!;
    if (x === "--json") a.json = true;
    else if (valued.includes(x)) {
      const v = rest[++i];
      if (!v || v.startsWith("--")) return null;
      a[x === "--db" ? "db" : "export"] = v;
    } else if (x.startsWith("-")) return null;
    else a.words.push(x);
  }
  return a;
}

const why = (e: unknown): string => redactSecrets((e as Error).message).split("\n")[0]!.slice(0, 200);

function backupStep(store: string): string {
  return isPgUrl(store)
    ? "Before upgrading, dump this database with your database server's own tool (pg_dump). After loading such a dump, run loki control restore --loaded before any Hub starts."
    : "Before upgrading, run loki control backup <file> while the current Hub runs. With the Hub already stopped, copy the store file and any -wal file beside it.";
}

function previewText(p: MigrationPreview, step: string): string {
  const head: Record<MigrationPreview["state"], string> = {
    current: "Nothing is pending: this version changes nothing in the store's layout.",
    pending: `${p.pending?.length} migration(s) are pending. A Hub or command of this version applies them when it first opens the store.`,
    empty: "The store has no tables yet: a first start creates them.",
    absent: "There is no store file at this path: a first start would create one. Check the path if you expected a store.",
    newer: "A newer version of Loki changed this store. This version will refuse to open it: start that version or a later one, or restore a copy made before the upgrade.",
    unknown: `Unknown: ${p.why}`,
  };
  const lines = [`Store: ${p.store}`, `Migrations applied: ${p.applied ?? "unknown"}`, head[p.state]];
  if (p.state === "pending") for (const m of p.pending!) lines.push(`  ${m.tag}`, ...m.statements.map((s) => `    ${s}`));
  if (p.state !== "absent" && p.state !== "empty") lines.push(step, p.lastCopy ? `Last copy this Hub recorded: ${p.lastCopy.file} at ${p.lastCopy.at}.` : "Last copy this Hub recorded: none known.");
  lines.push("Nothing was migrated.");
  return `${lines.join("\n")}\n`;
}

/** True, false, or null when the file cannot be read. */
function isSqlite(file: string): boolean | null {
  try {
    const head = Buffer.alloc(16), fd = openSync(file, "r");
    try { readSync(fd, head, 0, 16, 0); } finally { closeSync(fd); }
    return head.toString("latin1") === "SQLite format 3\0";
  } catch { return null; }
}

function sha256(file: string): string {
  const hash = createHash("sha256"), chunk = Buffer.alloc(1 << 20), fd = openSync(file, "r");
  try {
    for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk)) hash.update(chunk.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

const isFile = (file: string): boolean => statSync(file, { throwIfNoEntry: false })?.isFile() === true;
const runCount = (db: Database): number => Number((db.query("select count(*) n from runs").get() as { n: number }).n);

const isStore = (file: string, store: string): boolean => !isPgUrl(store) && existsSync(store) && realpathSync(file) === realpathSync(store);
function holdsHub(file: string): boolean {
  if (isSqlite(file) !== true) return false;
  let db: Database | null = null;
  try {
    db = new Database(file, { readonly: true });
    return tableNames(db).includes("__drizzle_migrations");
  } catch { return false; } finally { db?.close(); }
}

function exportChecks(file: string | undefined, store: string): Check[] {
  const one = check("export"), what = "a copy of the Hub exists";
  if (!file) {
    const last = previewMigrations(store).lastCopy;
    return [one(what, "unknown", `no file was named: make one with loki control backup <file> (a database server: its own dump tool), then pass --export <file>.${last ? ` The last copy this Hub recorded is ${last.file} at ${last.at}.` : ""}`)];
  }
  const s = statSync(file, { throwIfNoEntry: false });
  if (!s?.isFile() || s.size === 0) return [one(what, "not done", `there is no file with content at ${resolve(file)}`)];
  if (isStore(file, store)) return [one(what, "not done", `${resolve(file)} is the store itself, not a copy of it`)];
  return [holdsHub(file) ? one(what, "done", `${resolve(file)}, ${s.size} bytes`) : one(what, "unknown", `${resolve(file)} cannot be read as a SQLite Hub store, so this cannot tell whether it is a copy of the Hub`)];
}

function verifyChecks(file: string | undefined, store: string): Check[] {
  const one = check("verify");
  if (!file || !isFile(file)) return [one("the copy is whole and can be read", "unknown", "there is no copy to read: name it with --export <file>")];
  if (isStore(file, store)) return [one("the copy is whole and can be read", "not done", `${resolve(file)} is the store itself, not a copy of it`)];
  const out: Check[] = [];
  const sum = "the copy matches its checksum";
  try {
    if (!existsSync(`${file}.sha256`)) out.push(one(sum, "unknown", `${file}.sha256 is not there`));
    else out.push(sha256(file) === readFileSync(`${file}.sha256`, "utf8").trim()
      ? one(sum, "done", "it is unchanged since the checksum was written")
      : one(sum, "not done", "the file does not match its .sha256 file: it was changed or is not whole"));
  } catch (e) { out.push(one(sum, "unknown", why(e))); }

  // restore refuses a copy whose folder of receipts, logs and pictures was changed or names another copy, so this reads it the same way
  const beside = "the files beside the copy are whole", folder = `${file}.files`;
  try {
    if (!existsSync(folder)) out.push(one(beside, "unknown", `${folder} is not there: the copy holds no receipts, logs or pictures`));
    else {
      const f = verifyFiles(folder), of = f.manifest?.records_sha256;
      if (f.ok && !of) out.push(one(beside, "unknown", `${f.files} files match the list, which names no database copy (backup --files-only)`));
      else {
        const own = f.ok && of === sha256(file);
        out.push(one(beside, own ? "done" : "not done", own ? `${f.files} files match the list` : (f.problems[0] ?? "they were written for another copy")));
      }
    }
  } catch (e) { out.push(one(beside, "unknown", why(e))); }

  const opens = "the copy opens as a Hub store", holds = "the copy holds as many runs as the store";
  if (isSqlite(file) !== true) {
    out.push(one(opens, "unknown", "this is not a SQLite copy: check it with the tool that made it (an organisation copy: loki control restore <file> --org ID --into COPY --dry-run)"));
    return out;
  }
  let copy: Database | null = null, live: Database | null = null, what = opens;
  try {
    copy = new Database(file, { readonly: true });
    const sound = (copy.query("pragma quick_check").get() as { quick_check?: string } | null)?.quick_check === "ok";
    if (!sound || !tableNames(copy).includes("__drizzle_migrations")) return [...out, one(opens, "not done", sound ? "it holds no record of a Hub store" : "SQLite reports it is damaged")];
    out.push(one(opens, "done", "SQLite reports it sound"));
    what = holds;
    const inCopy = runCount(copy);
    if (!isPgUrl(store) && !existsSync(store)) out.push(one(holds, "unknown", `the copy holds ${inCopy} runs; there is no store left at ${store} to compare with`));
    else {
      live = openReadOnly(store);
      const inStore = runCount(live);
      out.push(one(holds, inCopy >= inStore ? "done" : "not done", `the copy holds ${inCopy} runs, the store ${inStore}${inCopy >= inStore ? "" : ": make a new copy"}`));
    }
  } catch (e) {
    out.push(one(what, "unknown", why(e)));
  } finally { copy?.close(); live?.close(); }
  return out;
}

function deleteChecks(store: string, env: NodeJS.ProcessEnv): Check[] {
  const one = check("delete");
  const out: Check[] = [], data = "the Hub's store is gone";
  if (isPgUrl(store)) {
    let db: Database | null = null;
    try {
      db = openReadOnly(store);
      const n = tableNames(db).length;
      out.push(one(data, n ? "not done" : "done", n ? `${storeLabel(store)} still has ${n} tables: remove them with your database server's own tool` : `${storeLabel(store)} shows no table in this user's current schema`));
    } catch (e) { out.push(one(data, "unknown", `${why(e)}. A database that does not open may be deleted or only unreachable`)); }
    finally { db?.close(); }
  } else {
    const left = ["", "-wal", "-shm", "-journal"].map((t) => store + t).filter((f) => existsSync(f));
    try { // the copies an upgrade (db/migrate.ts) and a restore (backup.ts) keep beside the store hold what it held
      const name = basename(store), folder = dirname(store);
      if (existsSync(folder)) left.push(...readdirSync(folder).filter((n) => n.startsWith(`${name}.before-upgrade-`) || n.startsWith(`.${name}.upgrade-temp-`) || n.startsWith(`${name}.before-restore-`) || n === `${name}.restoring`).map((n) => join(folder, n)));
      out.push(one(data, left.length ? "not done" : "done", left.length ? `still there: ${left.join(", ")}` : `nothing at ${store}`));
    } catch (e) { out.push(one(data, left.length ? "not done" : "unknown", left.length ? `still there: ${left.join(", ")}` : why(e))); }
  }

  const dir = dirname(instancePath(env)), kept = "the Hub's own folder is empty or gone";
  try {
    const n = existsSync(dir) ? readdirSync(dir).length : 0;
    out.push(one(kept, n ? "not done" : "done", n ? `${dir} still holds ${n} entries` : `nothing in ${dir}`));
  } catch (e) { out.push(one(kept, "unknown", why(e))); }

  const secrets = "kept secrets are gone", named = env["LOKI_SECRET_STORE"];
  if (named && named !== "file") out.push(one(secrets, "unknown", "secrets are kept in another store (LOKI_SECRET_STORE), which this command does not read"));
  else {
    const at = join(lokiHome(env), "secrets"), there = existsSync(at);
    out.push(one(secrets, there ? "not done" : "done", there ? `${at} is still there` : `nothing at ${at}`));
  }
  out.push(one("access given to the Hub elsewhere is ended", "unknown", "apps, webhooks and keys registered at your code host, model provider, chat and trackers cannot be read from here: revoke them there"));
  return out;
}

async function hubAt(url: string, f: typeof fetch): Promise<"hub" | "none" | "unknown"> {
  try {
    const h = (await (await f(`${url}/health`, { signal: AbortSignal.timeout(1000) })).json()) as { service?: string };
    return h.service === "loki-control" ? "hub" : "none";
  } catch (e) {
    // only a refused connection shows that nothing listens; a slow or unreadable answer does not
    return /ConnectionRefused|ECONNREFUSED/.test(String((e as { code?: unknown }).code)) ? "none" : "unknown";
  }
}

async function uninstallChecks(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, f: typeof fetch): Promise<Check[]> {
  const one = check("uninstall");
  const out: Check[] = [], running = "no Hub is running here";
  const urls = new Set<string>();
  try {
    const r = JSON.parse(readFileSync(instancePath(env), "utf8")) as { url?: unknown };
    if (typeof r.url === "string" && isLoopbackHttp(r.url)) urls.add(r.url.replace(/\/+$/, ""));
  } catch { /* no record: the configured port is still asked */ }
  urls.add(`http://127.0.0.1:${env.LOKI_CONTROL_PORT || defaultPort(env)}`);
  const asked = await Promise.all([...urls].map(async (u) => ({ u, is: await hubAt(u, f) })));
  const up = asked.find((x) => x.is === "hub"), unsure = asked.find((x) => x.is === "unknown");
  out.push(up ? one(running, "not done", `a Hub answers at ${up.u}: loki control stop`)
    : unsure ? one(running, "unknown", `${unsure.u} gave no answer that could be read`)
    : one(running, "done", `no Hub at ${[...urls].join(" or ")}; other ports and computers were not asked`));

  for (const [kind, what, remove] of [["hub", "the Hub service file is gone", "loki dashboard service uninstall"], ["unattended", "the unattended helper file is gone", "loki control unattended uninstall"]] as const) {
    const files = unattendedFiles(env, platform, kind);
    if (!files) { out.push(one(what, "unknown", `services on ${platform} are not read by this command`)); continue; }
    const have = files.filter((x) => existsSync(x));
    out.push(one(what, have.length ? "not done" : "done", have.length ? `${have.join(", ")}: ${remove}` : `no file at ${files.join(", ")}`));
  }
  out.push(one("the program is removed", "unknown",
    "this command is part of the program, so it cannot see its own removal. Remove it the way you installed it (npm uninstall -g loki-mode, bun remove -g loki-mode, brew uninstall loki-mode, or your container or chart), then check that command -v loki prints nothing"));
  return out;
}

export interface ExitDeps { platform?: NodeJS.Platform; fetchImpl?: typeof fetch; out?: (s: string) => void; err?: (s: string) => void }

export async function controlExitCmd(sub: "upgrade-preview" | "leave", rest: readonly string[], env: NodeJS.ProcessEnv, d: ExitDeps = {}): Promise<number> {
  const out = d.out ?? ((s: string) => void process.stdout.write(s)), err = d.err ?? ((s: string) => void process.stderr.write(s));
  const usage = sub === "leave" ? LEAVE_USAGE : PREVIEW_USAGE;
  if (rest.includes("-h") || rest.includes("--help")) { out(usage); return 0; }
  const a = parse(rest, sub === "leave" ? ["--db", "--export"] : ["--db"]);
  const step = a?.words[0] as Step | undefined;
  if (!a || a.words.length > (sub === "leave" ? 1 : 0) || (step && !STEPS.includes(step))) { err(usage); return 2; }
  const store = storeAt(env, a.db);
  const refused = postgresRefusal(store, env.LOKI_CONTROL_REQUIRE_POSTGRES) ?? storeRefusal(store);
  if (refused) { err(`loki control ${sub}: ${refused}\n`); return 2; }

  if (sub === "upgrade-preview") {
    const p = previewMigrations(store);
    out(a.json ? `${JSON.stringify({ ...p, backup: backupStep(store) })}\n` : previewText(p, backupStep(store)));
    return p.state === "unknown" || p.state === "newer" ? 1 : 0;
  }

  const wanted = step ? [step] : [...STEPS];
  const checks: Check[] = [];
  for (const s of wanted) {
    if (s === "export") checks.push(...exportChecks(a.export, store));
    if (s === "verify") checks.push(...verifyChecks(a.export, store));
    if (s === "delete") checks.push(...deleteChecks(store, env));
    if (s === "uninstall") checks.push(...(await uninstallChecks(env, d.platform ?? process.platform, d.fetchImpl ?? fetch)));
  }
  if (a.json) out(`${JSON.stringify({ checks })}\n`);
  else {
    for (const s of wanted) out(`${s}\n${checks.filter((c) => c.step === s).map((c) => `  ${c.state}: ${c.what}. ${c.say}\n`).join("")}`);
    if (wanted.includes("export") || wanted.includes("verify")) out("Receipts, logs, pictures and proof pages the Hub holds are copied to <file>.files, with a list of what was left out. Kept secrets and files that are only on runner machines are not copied: keep those yourself.\n");
    out("Nothing was deleted.\n");
  }
  return checks.some((c) => c.state === "not done") ? 1 : checks.some((c) => c.state === "unknown") ? 3 : 0;
}
