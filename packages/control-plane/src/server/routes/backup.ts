// A copy of the Hub's own store in one file. New file: no route owns a copy of the Hub's store.
//
//   GET  /v1/backup                      when the last copy was made
//   POST /v1/backup { to, with_keys? }   writes the copy (the owner, at this computer, a person)
//
// The kept keys live in the key store, never in the database. Beside the copy, <file>.keys names them, and holds their values only with with_keys.
// <file>.files holds the receipts, logs, pictures and proof pages as plain files (collectFiles; loki-ts commands/export_verify.ts checks them).
// files_only writes that folder alone, also when the store is a database server.
import type { Database } from "bun:sqlite";
import { createHash, createPublicKey, randomBytes } from "node:crypto";
import { kidOf, ownPublicKeys } from "../../../../../loki-ts/src/util/receipt_signer.ts";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { Context } from "hono";
import { FILES_SCHEMA, MANIFEST, readPlain, safeRel, sha256Of, SUMS, type LeftOut, type Listed, type Manifest } from "../../../../../loki-ts/src/commands/export_verify.ts";
import { secretStore } from "../../../../../loki-ts/src/ship/secret_stores.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { hashOf, hasColumn, tableNames, type Db } from "../../db/migrate.ts";
import { PgDatabase } from "../../db/pg.ts";
import * as schema from "../../db/schema.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { runDirsOf, runFolderOf, setSentHome } from "../repos.ts";
import { NAME, safeId, seenHome } from "./artifacts.ts";
import { onlyNear } from "./door.ts";
import type { RouteCtx } from "./index.ts";
import { proofHtml } from "./proof_page.ts";

export interface BackupFiles { folder: string; count: number; left_out: LeftOut[] }
export interface BackupAnswer { last: { file: string; at: string; size_bytes: number | null; with_keys: boolean } | null; command: string; store: "file" | "database server"; say: string; can: { backup: boolean }; files?: BackupFiles }
interface Row { file: string; size_bytes: number | null; with_keys: number; at: string }

/** The document routes/tools.ts keeps the handed-over keys in. */
const KEPT = "doors/keys.key";
const DUMP = "This Hub keeps its data in a database server: copy it with that server's own dump tool";

const onServer = (s: unknown): boolean => s instanceof PgDatabase;

// ---- receipts, logs, pictures and proof pages ----
export const KEYS_FOLDER = "receipt-keys";
export const ORG_SETTINGS = ["org_switches", "org_ready", "standing_rules", "targets", "playbooks", "cost_limits"];
export const NEVER_COPIED = "Never in a copy of the files: kept keys, the keys of connections and of alert senders, the sealing key and every other kept secret, the knowledge index, and files that are only on other computers.";
const SENT_NAME = /^(?:receipt\.json|events\.jsonl|app-proof\.json|seen\.json|[0-9a-f]{64}\.png|line-[0-9]{1,6}\.(?:local|base)\.sha)$/;
const RUN_PICTURE = /^(?:(?:before_after\/(?:before|after)\/)?evidence\/[0-9a-f]{12}\/[A-Za-z0-9._-]{1,100}\.png|app-proof\/line-[0-9]{1,6}\.(?:local|base)\.png|before_after\/seen\.json)$/;
/** The folders of a run that hold its record. Others hold copies of the code and working state, and are not entered. */
const RUN_FOLDER = /^(?:app-proof|output|proof|evidence(?:\/[0-9a-f]{12})?|before_after(?:\/(?:before|after)(?:\/evidence(?:\/[0-9a-f]{12})?)?)?)$/;
/** Beyond the names this Hub serves (artifacts.ts NAME): the run's logs, what its commands printed, and its proof page. */
const RUN_LOG = /^(?:[A-Za-z0-9._-]+\.(?:log|jsonl)|output\/[A-Za-z0-9._-]+\.(?:log|txt)|proof\/[A-Za-z0-9._-]+\.(?:md|png|webm))$/;
const PAGE_FILE = /^(?:page\.json|line-\d{1,4}-(?:here|live)\.webm)$/;
const TEXT = /\.(?:json|jsonl|md|patch|log|mjs|html|txt)$/;

interface PageDoc { key?: unknown; source?: unknown; proof?: { run_id?: unknown } }
interface RunKey { s: string; r: string; o: string | null; repo: string | null; bad: number }
/** Kept values shorter than this would match ordinary text. */
const SECRET_MIN = 8;

/** What a kept-keys document holds, as the strings no copied file may contain. */
export function keptValues(doc: string | null): string[] {
  const kept = doc ? (JSON.parse(doc) as Record<string, unknown>) : {};
  return Object.values(kept).filter((v): v is string => typeof v === "string" && v.length >= SECRET_MIN).flatMap((v) => [v, JSON.stringify(v).slice(1, -1)]);
}

/** Every file below `root`, never through a link. A link or another kind of entry is told to `no`. */
function walk(root: string, no: (rel: string, why: string) => void, enter: (rel: string) => boolean = () => true, under = ""): string[] {
  const out: string[] = [];
  let entries: import("node:fs").Dirent[];
  try { entries = readdirSync(join(root, under), { withFileTypes: true }); } catch { no(under, "the folder cannot be read"); return out; }
  for (const e of entries) {
    const rel = under ? `${under}/${e.name}` : e.name;
    if (!safeRel(rel)) no(rel.replace(/[\u0000-\u001f]/g, "?"), "its name is not a plain name");
    else if (e.isSymbolicLink()) no(rel, "it is a link, and links are not followed");
    else if (e.isDirectory()) { if (enter(rel)) out.push(...walk(root, no, enter, rel)); else no(rel, "it is a folder that is not part of the record"); }
    else if (e.isFile()) out.push(rel);
    else no(rel, "it is not a regular file");
  }
  return out;
}

export interface Collect {
  sqlite: Database;
  /** The new folder; it must not exist. */
  folder: string;
  /** One organisation's files only, or null for the whole Hub. */
  org: string | null;
  /** The folder that holds seen/ and proof-pages/. */
  home: string;
  requestsDir: string | null;
  kept: readonly string[];
  records_sha256: string | null;
}
export interface Collected extends BackupFiles { unattributed: LeftOut[] }

/** Writes the files of the Hub, or of one organisation, into a new folder with their list. A file whose organisation cannot be established never goes
 *  into an organisation's copy; the files of another organisation are passed over without a word, so their names do not travel either. */
export function collectFiles(o: Collect): Collected {
  mkdirSync(o.folder, { mode: 0o700 });
  try { return fill(o); } catch (e) { rmSync(o.folder, { recursive: true, force: true }); throw e; }
}

function fill(o: Collect): Collected {
  const { sqlite, folder, org } = o;
  const db = drizzle(sqlite, { schema }) as unknown as Db;
  setSentHome(o.home);
  const files: Listed[] = [], left: LeftOut[] = [], unattributed: LeftOut[] = [], counts: Record<string, number> = {}, taken = new Set<string>();

  const unknown = (kind: string, path: string, why: string): void => {
    counts[kind] = (counts[kind] ?? 0) + 1;
    unattributed.push({ path, why });
  };
  const write = (rel: string, body: Buffer, owner: string | null): void => {
    const to = join(folder, rel);
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    writeFileSync(to, body, { mode: 0o600, flag: "wx" });
    taken.add(rel);
    files.push({ path: rel, sha256: sha256Of(body), size: body.length, org: owner });
  };
  /** Writes a body that holds no kept secret and nothing shaped like a credential; says why otherwise. */
  const clean = (body: Buffer, rel: string, owner: string | null): boolean => {
      if (o.kept.some((v) => body.includes(v))) { left.push({ path: rel, why: "it holds a kept secret" }); return false; }
      // text is also held to the shapes of credentials; a receipt's own signature is not one
      if (TEXT.test(rel)) {
        const text = body.toString("utf8").replace(/("jwt"\s*:\s*)"eyJ[A-Za-z0-9_.-]*"/g, '$1""');
        if (redactSecrets(text) !== text) { left.push({ path: rel, why: "it holds text that looks like a credential" }); return false; }
      }
      write(rel, body, owner);
      return true;
  };
  const add = (from: string, rel: string, owner: string | null): boolean => {
    if (taken.has(rel)) return false;
    try {
      if (lstatSync(from).nlink > 1) { left.push({ path: rel, why: "the file has another name elsewhere (a hard link)" }); return false; }
      const body = readPlain(from);
      if (!body) { left.push({ path: rel, why: "it is a link or not a regular file" }); return false; }
      return clean(body, rel, owner);
    } catch (e) {
      left.push({ path: rel, why: `it could not be copied (${(e as NodeJS.ErrnoException).code ?? "error"})` });
      return false;
    }
  };
  /** A folder of the Hub's own, only when no link stands in for it. */
  const rootOf = (base: string, name: string): string | null => {
    try {
      const at = join(base, name), st = lstatSync(at);
      if (st.isDirectory()) return at;
      left.push({ path: name, why: "it is a link or not a folder" });
    } catch { /* this Hub has none */ }
    return null;
  };

  const rows = sqlite.query("select source_id s, run_id r, org_id o, origin_repo repo, conflict bad from runs").all() as RunKey[];
  const byKey = new Map<string, RunKey[]>(), byRun = new Map<string, RunKey[]>();
  for (const k of rows) {
    const key = `${k.s}/${k.r}`.toLowerCase();
    byKey.set(key, [...(byKey.get(key) ?? []), k]);
    byRun.set(k.r, [...(byRun.get(k.r) ?? []), k]);
  }
  const holds = sqlite.query("select 1 x from project_repos where org_id = ? and lower(repo) = lower(?)");
  /** The one organisation of a run, or why it cannot be said. */
  const ownerOf = (source: string, run: string): { org: string; row: RunKey } | { why: string } => {
    const all = byKey.get(`${source}/${run}`.toLowerCase()) ?? [];
    const row = all.find((k) => k.s === source && k.r === run);
    if (!row) return { why: "this Hub has no record of the run" };
    if (!row.o || all.some((k) => k.o !== row.o)) return { why: "the run's record names no single organisation" };
    if (row.bad) return { why: "two different logs were sent for this run" };
    // in an organisation's copy the run must also name a repository that organisation holds now
    if (org !== null && row.o === org && !(row.repo && holds.get(org, row.repo))) return { why: "the run names no repository of the organisation" };
    return { org: row.o, row };
  };

  // the public keys receipts are checked with: this computer's, and those the owner trusted for runners; never a private key, a claimed or a revoked one
  const publicKeys = ownPublicKeys();
  // the owner's trust is kept on the Hub's own runner rows (org_id ''), so an organisation's copy needs those too; a kid revoked anywhere stays out
  const trusted = !hasColumn(sqlite, "runners", "key_state") ? [] : sqlite.query(`select key_jwk k from runners where key_state = 'trusted' and key_jwk is not null and key_kid not in (select key_kid from runners where key_state = 'revoked' and key_kid is not null)${org === null ? "" : " and org_id in ('', ?)"}`).all(...(org === null ? [] : [org])) as { k: string }[];
  for (const r of trusted) {
    try { publicKeys.push(createPublicKey({ key: JSON.parse(r.k), format: "jwk" })); } catch { left.push({ path: `${KEYS_FOLDER}/runner`, why: "a trusted runner key cannot be read" }); }
  }
  for (const key of publicKeys) {
    const rel = `${KEYS_FOLDER}/${kidOf(key)}.pem`;
    if (!taken.has(rel)) write(rel, Buffer.from(key.export({ type: "spki", format: "pem" })), org);
  }
  // the settings of one organisation that a restore does not put back, as JSON to read; a copy of the whole Hub has them in its database
  if (org !== null) {
    const present = tableNames(sqlite);
    for (const table of ORG_SETTINGS) {
      if (!present.includes(table)) continue;
      const found = sqlite.query(`select * from "${table}" where org_id = ?`).all(org);
      if (found.length) clean(Buffer.from(`${JSON.stringify(found, null, 1)}\n`), `settings/${table}.json`, org);
    }
  }

  // what runners sent
  const seen = rootOf(o.home, "seen");
  if (seen) {
    for (const rel of walk(seen, (p, why) => (org === null ? left.push({ path: `seen/${p}`, why }) : unknown("sent", `seen/${p}`, why)))) {
      const [source, run, name, more] = rel.split("/");
      if (!source || !run || !name || more !== undefined || !safeId(source) || !safeId(run) || !SENT_NAME.test(name)) {
        if (org === null) left.push({ path: `seen/${rel}`, why: "it is not a file this Hub keeps for a run" });
        continue;
      }
      const who = ownerOf(source, run);
      if (org === null) add(join(seen, rel), `seen/${rel}`, "org" in who ? who.org : null);
      else if ("why" in who) unknown("sent", `seen/${rel}`, who.why);
      else if (who.org === org) add(join(seen, rel), `seen/${rel}`, org);
    }
  }

  // run folders of this computer, and the copies a repository's record keeps once a folder is gone
  const inside = (dir: string, base: string): boolean => { try { return dir.startsWith(realpathSync(base) + sep); } catch { return false; } };
  const records = join(process.env.HOME || homedir(), ".loki", "repos");
  for (const row of rows) {
    if (!safeId(row.s) || !safeId(row.r)) continue;
    const who = ownerOf(row.s, row.r);
    if (org !== null && "org" in who && who.org !== org) continue;
    const at = `runs/${row.s}/${row.r}`;
    const found = runDirsOf(db, row.s, row.r).filter((d) => !inside(d.dir, join(o.home, "seen")));
    if (!found.length) continue;
    if (org !== null && "why" in who) { unknown("run folder", at, who.why); continue; }
    const owner = "org" in who ? who.org : null;
    let folderOfRun: string | null = null;
    try { const f = runFolderOf(db, row.s, row.r); folderOfRun = f ? join(realpathSync(f), ".loki", "runs", row.r) : null; } catch { /* no folder */ }
    for (const d of found) {
      if (d.dir !== folderOfRun && !inside(d.dir, records)) { left.push({ path: at, why: "the run folder is reached through a link" }); continue; }
      // the source of a run is named by whoever sends it: the folder must be of the same repository as the record
      if (org !== null && d.repo !== row.repo!.toLowerCase()) { unknown("run folder", at, "the folder is of another repository than the record"); continue; }
      for (const rel of walk(d.dir, (p, why) => left.push({ path: `${at}/${p}`, why }), (p) => RUN_FOLDER.test(p))) {
        if (NAME.test(rel) || RUN_LOG.test(rel) || RUN_PICTURE.test(rel)) add(join(d.dir, rel), `${at}/${rel}`, owner);
        else if (!taken.has(`${at}/${rel}`)) left.push({ path: `${at}/${rel}`, why: "it is not a receipt, log, picture or record of the run" });
      }
    }
  }

  // proof pages
  const pages = rootOf(o.home, "proof-pages");
  if (pages) {
    const byPage = new Map<string, string[]>();
    for (const rel of walk(pages, (p, why) => (org === null ? left.push({ path: `proof-pages/${p}`, why }) : unknown("proof page", `proof-pages/${p}`, why)))) {
      const [id, name, more] = rel.split("/");
      if (!id || !name || more !== undefined || !/^[0-9a-f]{32}$/.test(id) || !PAGE_FILE.test(name)) continue;
      byPage.set(id, [...(byPage.get(id) ?? []), name]);
    }
    for (const [id, names] of byPage) {
      let page: PageDoc | null = null;
      try { page = JSON.parse(readPlain(join(pages, id, "page.json"))?.toString("utf8") ?? "null") as PageDoc | null; } catch { /* unread */ }
      const source = page?.source, run = page?.proof?.run_id;
      const who = typeof source === "string" && typeof run === "string" ? ownerOf(source, run) : { why: "the page names no run" };
      let owner = "org" in who ? who.org : null;
      if (org !== null) {
        if ("why" in who) { unknown("proof page", `proof-pages/${id}`, who.why); continue; }
        if (who.org !== org) continue;
        // the address of a page is made from its repository (routes/proof_page.ts)
        if (page!.key !== createHash("sha256").update(`repository ${who.row.repo!.toLowerCase()}`).digest("hex")) { unknown("proof page", `proof-pages/${id}`, "the page is of another repository than the record"); continue; }
        owner = org;
      }
      const copied = names.filter((n) => add(join(pages, id, n), `proof-pages/${id}/${n}`, owner));
      if (!copied.includes("page.json")) continue;
      try {
        const html = proofHtml((page as unknown as { proof: Parameters<typeof proofHtml>[0] }).proof, (v) => (copied.includes(v) ? v : null));
        write(`proof-pages/${id}/index.html`, Buffer.from(html), owner);
      } catch { left.push({ path: `proof-pages/${id}/index.html`, why: "the page could not be drawn from its record; page.json holds it" }); }
    }
  }

  // what a start or a scan printed, and the options a start was given
  const requests = o.requestsDir ? rootOf(dirname(o.requestsDir), basename(o.requestsDir)) : null;
  if (requests) {
    const all = walk(requests, (p, why) => (org === null ? left.push({ path: `logs/${p}`, why }) : unknown("log", `logs/${p}`, why)));
    const scans = new Map<string, string>();
    try { for (const s of sqlite.query("select id, org_id o from org_scans").all() as { id: string; o: string | null }[]) if (s.o) scans.set(s.id, s.o); } catch { /* an older store has no scans */ }
    const local = new Set((sqlite.query("select source_id s from local_repos").all() as { s: string }[]).map((x) => x.s));
    const started = new Map<string, Set<string | null>>(), optionsOf = new Map<string, string | null>();
    for (const rel of all) {
      const run = /^runs\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.json$/.exec(rel)?.[1];
      if (!run) continue;
      const orgs = new Set((byRun.get(run) ?? []).map((k) => {
        const who = ownerOf(k.s, k.r);
        // only a run of a checkout this computer knows was started here
        return "org" in who && local.has(k.s) ? who.org : null;
      }));
      const one = orgs.size === 1 ? [...orgs][0]! : null;
      optionsOf.set(rel, one);
      try {
        const id = (JSON.parse(readPlain(join(requests, rel))?.toString("utf8") ?? "{}") as { request_id?: unknown }).request_id;
        if (typeof id === "string") started.set(`${id}.log`, (started.get(`${id}.log`) ?? new Set()).add(one));
      } catch { /* an unread note names no request */ }
    }
    for (const rel of all) {
      const known = optionsOf.has(rel);
      if (!known && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.log$/.test(rel)) {
        if (org === null) left.push({ path: `logs/${rel}`, why: "it is not a log this Hub writes" });
        continue;
      }
      const of = started.get(rel);
      const owner = known ? optionsOf.get(rel)! : scans.get(rel.slice(0, -4)) ?? (of?.size === 1 ? [...of][0]! : null);
      if (org === null) add(join(requests, rel), `logs/${rel}`, owner);
      else if (owner === null) unknown("log", `logs/${rel}`, "its organisation cannot be established");
      else if (owner === org) add(join(requests, rel), `logs/${rel}`, org);
    }
  }

  const manifest: Manifest = { schema: FILES_SCHEMA, org, made_at: new Date().toISOString(), records_sha256: o.records_sha256, files, left_out: left, unattributed: org === null ? {} : counts, never: NEVER_COPIED };
  const listed = Buffer.from(`${JSON.stringify(manifest, null, 1)}\n`);
  writeFileSync(join(folder, MANIFEST), listed, { mode: 0o600, flag: "wx" });
  writeFileSync(join(folder, SUMS), [...files.map((f) => `${f.sha256}  ${f.path}`), `${sha256Of(listed)}  ${MANIFEST}`, ""].join("\n"), { mode: 0o600, flag: "wx" });
  writeFileSync(join(folder, "README.txt"), `${[
    org === null ? "Files of a Loki Hub." : `Files of the organisation ${org}.`,
    "seen/ and runs/ hold receipts, logs (events.jsonl) and pictures by run. proof-pages/<id>/index.html opens in a browser. logs/ holds what starts and scans printed.",
    `${MANIFEST} lists every file and what was left out. To check offline, in this folder: sha256sum -c ${SUMS}`,
    "The list is not signed: a match shows the files are as listed, not who made the copy. Pictures and recordings are not searched for secrets.",
    NEVER_COPIED,
  ].join("\n")}\n`, { mode: 0o600, flag: "wx" });
  return { folder, count: files.length, left_out: left, unattributed };
}

/** The whole copy: the database, its checksum, the keys or their names, and the folder of files. Removes what it wrote when it fails. Shared by the route
 *  and by `loki control backup` on the Hub's own computer when the Hub does not serve the route. */
export function writeCopy(o: { sqlite: Database; to: string; withKeys: boolean; filesOnly: boolean; org: string; id: string; by: string; requestsDir: string | null }): Collected {
  const { sqlite, to, withKeys } = o, folder = `${to}.files`, written: string[] = [];
  let temp = "";
  try {
    const doc = secretStore(process.env).read(KEPT);
    const kept = doc ? (JSON.parse(doc) as Record<string, string>) : {};
    const collect = (records_sha256: string | null): Collected =>
      collectFiles({ sqlite, folder, org: null, home: seenHome(o.requestsDir), requestsDir: o.requestsDir, kept: keptValues(doc), records_sha256 });
    if (o.filesOnly) return collect(null);
    temp = mkdtempSync(join(dirname(to), ".loki-backup-"));
    const made = join(temp, "copy");
    sqlite.query("vacuum into ?").run(made);
    chmodSync(made, 0o600);
    const sha256 = hashOf(made), size = statSync(made).size;
    copyFileSync(made, to, constants.COPYFILE_EXCL);
    written.push(to);
    chmodSync(to, 0o600);
    writeFileSync(`${to}.sha256`, `${sha256}\n`, { mode: 0o600, flag: "wx" });
    written.push(`${to}.sha256`);
    writeFileSync(`${to}.keys`, `${JSON.stringify(withKeys ? { values: kept } : { names: Object.keys(kept) })}\n`, { mode: 0o600, flag: "wx" });
    written.push(`${to}.keys`);
    const files = collect(sha256);
    written.push(folder);
    sqlite.query("insert into backups (id, org_id, file, size_bytes, with_keys, sha256, \"by\", at) values (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(o.id, o.org, to, size, withKeys ? 1 : 0, sha256, o.by, new Date().toISOString());
    return files;
  } catch (e) {
    for (const f of written) rmSync(f, { recursive: f === folder, force: true });
    throw e;
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
}

export function mount(ctx: RouteCtx): void {
  const { app, act, db } = ctx;
  const orgOfCaller = (sqlite: Database): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const bad = (c: Context, error: string, code: string, status: 400 | 403 | 409 | 503 = 400) => c.json({ error, code }, status);
  const near = (c: Context): boolean => !ctx.far && ctx.peerIsLoopback(c) && onlyNear(c.req.url);
  const answer = (c: Context, sqlite: Database): BackupAnswer => {
    const org = orgOfCaller(sqlite);
    const r = sqlite.query("select file, size_bytes, with_keys, at from backups where org_id = ? order by at desc limit 1").get(org) as Row | null;
    const store = onServer(sqlite) ? "database server" : "file";
    const last = r ? { file: r.file, at: r.at, size_bytes: r.size_bytes, with_keys: r.with_keys === 1 } : null;
    const say = store === "database server" ? `${DUMP}.` : last ? "Latest recorded copy of this Hub. Restore readiness is unchecked." : "This Hub has not been copied yet.";
    return { last, command: "loki control backup <file>", store, say, can: { backup: store === "file" && near(c) && currentActor()?.kind !== "service" } };
  };

  app.get("/v1/backup", (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot be copied.", "no_store", 503);
    if (orgOfCaller(sqlite) !== (ownerOrg(db) ?? "")) return bad(c, "Only the organisation that runs this Hub sees its copies.", "owner_only", 403);
    return c.json(answer(c, sqlite));
  });

  act.post("/v1/backup", async (c) => {
    const sqlite = ctx.sqlite;
    if (!sqlite) return bad(c, "This Hub cannot be copied.", "no_store", 503);
    const org = orgOfCaller(sqlite);
    if (org !== (ownerOrg(db) ?? "")) return bad(c, "Only the organisation that runs this Hub copies it.", "owner_only", 403);
    if (!near(c)) return bad(c, "Copy this Hub at its own computer.", "home_only", 403);
    if (currentActor()?.kind === "service") return bad(c, "A person copies this Hub; an agent cannot.", "person_only", 403);
    let body: { to?: unknown; with_keys?: unknown; files_only?: unknown } = {};
    try { body = JSON.parse(await c.req.text()) as typeof body; } catch { /* refused below */ }
    const filesOnly = body?.files_only === true;
    if (onServer(sqlite) && !filesOnly) return bad(c, DUMP, "database_server", 409);
    const to = typeof body?.to === "string" && isAbsolute(body.to) ? resolve(body.to) : "";
    if (!to) return bad(c, "to is the full path of the new file", "bad_body");
    const beside = filesOnly ? [`${to}.files`] : [to, `${to}.sha256`, `${to}.keys`, `${to}.files`];
    const taken = beside.find((f) => existsSync(f));
    if (taken) return bad(c, `${taken} exists already; a copy is never written over a file`, "exists", 409);
    const withKeys = body.with_keys === true;
    const id = randomBytes(8).toString("hex"), trace_id = traceOfAct(null, id);
    const record = (result: "intent" | "ok" | "failed"): void => {
      audit(db, { kind: "backup.copy", target: to, result, detail: JSON.stringify({ by: actorLabel(), with_keys: withKeys, work: null, run: null, trace_id }), org: org || undefined });
    };
    record("intent");
    let files: Collected;
    try {
      files = writeCopy({ sqlite, to, withKeys, filesOnly, org, id, by: actorLabel(), requestsDir: ctx.requestsDir ?? null });
    } catch (e) {
      record("failed");
      const why = e instanceof SyntaxError ? "the file of kept keys cannot be read" : redactSecrets((e as Error).message).slice(0, 200);
      return bad(c, `The copy could not be made: ${why}`, "not_copied", 409);
    }
    record("ok");
    return c.json({ ...answer(c, sqlite), files: { folder: files.folder, count: files.count, left_out: files.left_out } });
  });
}
