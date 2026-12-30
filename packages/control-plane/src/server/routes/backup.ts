// A copy of the Hub's own store in one file. New file: no route owns a copy of the Hub's store.
//
//   GET  /v1/backup                      when the last copy was made
//   POST /v1/backup { to, with_keys? }   writes the copy (the owner, at this computer, a person)
//
// The kept keys live in the key store, never in the database. Beside the copy, <file>.keys names them, and holds their values only with with_keys.
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Context } from "hono";
import { secretStore } from "../../../../../loki-ts/src/ship/secret_stores.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { PgDatabase } from "../../db/pg.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { onlyNear } from "./door.ts";
import type { RouteCtx } from "./index.ts";

export interface BackupAnswer { last: { file: string; at: string; size_bytes: number | null; with_keys: boolean } | null; command: string; store: "file" | "database server"; say: string; can: { backup: boolean } }
interface Row { file: string; size_bytes: number | null; with_keys: number; at: string }

/** The document routes/tools.ts keeps the handed-over keys in. */
const KEPT = "doors/keys.key";
const DUMP = "This Hub keeps its data in a database server: copy it with that server's own dump tool";

const onServer = (s: unknown): boolean => s instanceof PgDatabase;
const hashOf = (file: string): string => {
  const hash = createHash("sha256"), chunk = Buffer.alloc(1 << 20), fd = openSync(file, "r");
  try {
    for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk)) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
};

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
    if (onServer(sqlite)) return bad(c, DUMP, "database_server", 409);
    let body: { to?: unknown; with_keys?: unknown } = {};
    try { body = JSON.parse(await c.req.text()) as typeof body; } catch { /* refused below */ }
    const to = typeof body?.to === "string" && isAbsolute(body.to) ? resolve(body.to) : "";
    if (!to) return bad(c, "to is the full path of the new file", "bad_body");
    const beside = [to, `${to}.sha256`, `${to}.keys`];
    const taken = beside.find((f) => existsSync(f));
    if (taken) return bad(c, `${taken} exists already; a copy is never written over a file`, "exists", 409);
    const withKeys = body.with_keys === true;
    const id = randomBytes(8).toString("hex"), trace_id = traceOfAct(null, id);
    const record = (result: "intent" | "ok" | "failed"): void => {
      audit(db, { kind: "backup.copy", target: to, result, detail: JSON.stringify({ by: actorLabel(), with_keys: withKeys, work: null, run: null, trace_id }), org: org || undefined });
    };
    record("intent");
    let temp = "";
    const written: string[] = [];
    try {
      const doc = secretStore(process.env).read(KEPT);
      const kept = doc ? (JSON.parse(doc) as Record<string, string>) : {};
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
      sqlite.query("insert into backups (id, org_id, file, size_bytes, with_keys, sha256, \"by\", at) values (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, org, to, size, withKeys ? 1 : 0, sha256, actorLabel(), new Date().toISOString());
    } catch (e) {
      for (const f of written) rmSync(f, { force: true });
      record("failed");
      const why = e instanceof SyntaxError ? "the file of kept keys cannot be read" : redactSecrets((e as Error).message).slice(0, 200);
      return bad(c, `The copy could not be made: ${why}`, "not_copied", 409);
    } finally {
      if (temp) rmSync(temp, { recursive: true, force: true });
    }
    record("ok");
    return c.json(answer(c, sqlite));
  });
}
