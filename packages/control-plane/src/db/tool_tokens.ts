// Sealed tokens of the connections to outside tools, and the sign-ins that wait for one. New file: no module owns sealed tokens. Each value is sealed with
// a key of its own organisation, derived from the Hub's secrets key, and bound to its name, so a row moved to another organisation or name does not open.
// No value is ever put into an error, a log or an audit row. The secrets key is a file (LOKI_SECRET_HOME): Hubs that share a database must share it.
import type { Database } from "bun:sqlite";
import { createHash, hkdfSync } from "node:crypto";
import { seal, storeKey, unseal } from "../../../../loki-ts/src/ship/secrets.ts";

type Doc = Record<string, unknown>;
/** How long a sign-in may wait for its answer: as long as the Hub's own sign-in state (REQUEST_MS, server/routes/sso.ts). */
const SIGN_IN_MS = 600_000;

const keyFor = (org: string): Buffer => Buffer.from(hkdfSync("sha256", storeKey(process.env), "", org, 32));
export const sealFor = (org: string, name: string, value: string): string => seal(value, name, keyFor(org));
export function openFor(org: string, name: string, sealed: string): string {
  const key = keyFor(org);
  try { return unseal(sealed, name, key); }
  catch { throw new Error("This stored value cannot be opened for this organisation and name."); }
}
/** The document of a sealed cell, or null when the cell cannot be read. A damaged secrets key still throws. */
function docOf(org: string, name: string, sealed: string): Doc | null {
  const key = keyFor(org);
  try {
    const doc: unknown = JSON.parse(unseal(sealed, name, key));
    return doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as Doc) : null;
  } catch { return null; }
}

const tokenName = (serverId: string): string => `tool_tokens/${serverId}`;
export function readToken(sqlite: Database, org: string, serverId: string): { doc: Doc; version: number; expiresAt: string | null } | null {
  const row = sqlite.query("select sealed, version, expires_at from tool_tokens where org_id = ? and server_id = ?").get(org, serverId) as { sealed: string; version: number; expires_at: string | null } | null;
  if (!row || !row.sealed) return null;
  const doc = docOf(org, tokenName(serverId), row.sealed);
  // A stored token this Hub cannot open is not an absent one: a caller that took it for none would replace it.
  if (!doc) throw new Error("A stored token cannot be opened with this Hub's secrets key. Hubs that share a database must share the key.");
  return { doc, version: Number(row.version), expiresAt: row.expires_at };
}
/** With ifVersion it writes only while the stored version equals it; false: another server wrote first, or the token was dropped. */
export function writeToken(sqlite: Database, org: string, serverId: string, doc: Doc, expiresAt: string | null, ifVersion?: number): boolean {
  const sealed = sealFor(org, tokenName(serverId), JSON.stringify(doc)), now = new Date().toISOString();
  if (ifVersion !== undefined) {
    return !!sqlite.query("update tool_tokens set sealed = ?, expires_at = ?, version = version + 1, updated_at = ? where org_id = ? and server_id = ? and version = ? returning 1 x")
      .get(sealed, expiresAt, now, org, serverId, ifVersion);
  }
  sqlite.query("insert into tool_tokens (org_id, server_id, sealed, expires_at, version, updated_at) values (?, ?, ?, ?, 0, ?) on conflict (org_id, server_id) do update set sealed = excluded.sealed, expires_at = excluded.expires_at, version = tool_tokens.version + 1, updated_at = excluded.updated_at")
    .run(org, serverId, sealed, expiresAt, now);
  return true;
}
/** The value goes; the row and its version stay (a row is made when there was none), so a refresh that read the dropped token cannot match the next one. */
export function dropToken(sqlite: Database, org: string, serverId: string): void {
  sqlite.query("insert into tool_tokens (org_id, server_id, sealed, expires_at, version, updated_at) values (?, ?, '', null, 0, ?) on conflict (org_id, server_id) do update set sealed = '', expires_at = null, version = tool_tokens.version + 1, updated_at = excluded.updated_at")
    .run(org, serverId, new Date().toISOString());
}
/** Moves with every write and every drop; -1 when nothing was ever kept or dropped. A sign-in that waited for its vendor compares it. */
export function tokenVersion(sqlite: Database, org: string, serverId: string): number {
  const row = sqlite.query("select version from tool_tokens where org_id = ? and server_id = ?").get(org, serverId) as { version: number } | null;
  return row ? Number(row.version) : -1;
}

const stateHash = (state: string): string => createHash("sha256").update(state).digest("hex");
const signInName = (hash: string): string => `tool_sign_ins/${hash}`;
export function keepSignIn(sqlite: Database, s: { state: string; org: string; serverId: string; by: string; doc: Doc }): void {
  const hash = stateHash(s.state), now = Date.now();
  sqlite.query("delete from tool_sign_ins where at < ?").run(new Date(now - SIGN_IN_MS).toISOString());
  sqlite.query('insert into tool_sign_ins (state_hash, org_id, server_id, "by", sealed, at) values (?, ?, ?, ?, ?, ?)')
    .run(hash, s.org, s.serverId, s.by, sealFor(s.org, signInName(hash), JSON.stringify(s.doc)), new Date(now).toISOString());
}
/** Answers once: the row is deleted as it is read. Null when there is none, it is too old, or it cannot be read. */
export function takeSignIn(sqlite: Database, state: string): { org: string; serverId: string; by: string; doc: Doc } | null {
  const hash = stateHash(state);
  const row = sqlite.query('delete from tool_sign_ins where state_hash = ? returning org_id, server_id, "by", sealed, at').get(hash) as { org_id: string; server_id: string; by: string; sealed: string; at: string } | null;
  if (!row || !(Date.now() - Date.parse(row.at) < SIGN_IN_MS)) return null;
  const doc = docOf(row.org_id, signInName(hash), row.sealed);
  return doc ? { org: row.org_id, serverId: row.server_id, by: row.by, doc } : null;
}
