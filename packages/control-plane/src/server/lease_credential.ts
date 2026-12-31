// What the Hub issues for one lease (loki-ts/src/runner/lease_identity.ts) and takes back when the lease ends. New file: db/tenancy.ts holds the tokens a
// person or a queue worker's own run makes; nothing there knows the lease epoch or the code host.
//
// Hub token: the run token's own shape (lkr_<item>.<expiry>.<mac>), so every reader of a run token takes it, with the lease epoch inside the mac. It is good
// only while that very lease is live: the queue row is read at each use, so a heartbeat keeps it and a loss, an ending or a later lease ends it. Nothing is stored.
//
// Code host token: off unless LOKI_LEASE_GITHUB_APP_ID and LOKI_LEASE_GITHUB_APP_KEY_FILE are set on the Hub. It is a GitHub App installation token for one
// repository and the named rights only. It is kept in memory, just long enough to revoke it, and is never written to the store or a log.
import type { Database } from "bun:sqlite";
import { createHash, createHmac, createSign, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { codeHostApi } from "../../../../loki-ts/src/runner/github_token.ts";
import { leaseCredentialName, leaseEnded, type LeaseIdentity, type LeaseRow } from "../../../../loki-ts/src/runner/lease_identity.ts";
import { ghHost, GITHUB } from "../../../../loki-ts/src/util/code_host.ts";
import type { ScopedActor } from "../db/tenancy.ts";

/** The outer bound written into the token, the same as a queue worker's run token without a time limit (commands/queue.ts RUN_TOKEN_LIFE_MS). The lease ends it first. */
const HUB_TOKEN_LIFE_S = 7 * 24 * 3600;
const HUB_TOKEN_RE = /^lkr_([A-Za-z0-9-]{1,64})\.(\d{10})\.([A-Za-z0-9_-]{43})$/;
const hubMac = (ownerSha256: string, item: string, epoch: number, exp: string): Buffer => createHmac("sha256", ownerSha256).update(`lkl1|${item}|${epoch}|${exp}`).digest();

/** The Hub token of one lease; null when the Hub has no owner token to key it with, or the item id cannot be carried. */
export function mintLeaseHubToken(ownerToken: string | undefined, id: Pick<LeaseIdentity, "item" | "epoch">, now: Date = new Date()): string | null {
  if (!ownerToken || !/^[A-Za-z0-9-]{1,64}$/.test(id.item)) return null;
  const exp = String(Math.floor(now.getTime() / 1000) + HUB_TOKEN_LIFE_S);
  const key = createHash("sha256").update(ownerToken).digest("hex");
  return `lkr_${id.item}.${exp}.${hubMac(key, id.item, id.epoch, exp).toString("base64url")}`;
}

function leaseRow(sqlite: Database, item: string): (LeaseRow & { lease_epoch: number }) | null {
  try { return sqlite.query("select state, lease_epoch, lease_expires_at from queue_items where id = ?").get(item) as (LeaseRow & { lease_epoch: number }) | null; }
  catch { return null; } // a store with no lease epochs issues and accepts none
}

/** The text of the lease token of an item's present lease with this expiry; an agent's claim is signed with its hash (agent_actor.ts). */
export function leaseHubTokenText(ownerSha256: string, item: string, exp: string, sqlite: Database, at: Date = new Date()): string | null {
  const row = leaseRow(sqlite, item);
  return row && leaseEnded({ epoch: row.lease_epoch }, row, at) === null ? `lkr_${item}.${exp}.${hubMac(ownerSha256, item, row.lease_epoch, exp).toString("base64url")}` : null;
}

/** The actor a lease's Hub token stands for: the run token's (scope runs:ingest, held to its item). Null for anything else, and once the lease is over. */
export function leaseRunActor(bearer: string, ownerSha256: string | undefined, at: Date, sqlite: Database): ScopedActor | null {
  const m = HUB_TOKEN_RE.exec(bearer);
  if (!m || !ownerSha256 || !(Number(m[2]) * 1000 > at.getTime())) return null;
  const item = m[1]!, row = leaseRow(sqlite, item);
  if (!row) return null;
  const got = Buffer.from(m[3]!, "base64url"), want = hubMac(ownerSha256, item, row.lease_epoch, m[2]!);
  if (got.length !== want.length || !timingSafeEqual(got, want) || leaseEnded({ epoch: row.lease_epoch }, row, at) !== null) return null;
  return { kind: "service", label: `run:${item}`, orgId: "", tokenId: "", userId: null, role: "viewer", scopes: ["runs:ingest"], item, repos: null, company: null };
}

type Rights = Readonly<Record<string, "read" | "write">>;
/** The rights each kind of item needs on its repository. A kind that is not listed gets to read the files and nothing more. */
const KIND_RIGHTS: Readonly<Record<string, Rights>> = {
  start: { contents: "write", pull_requests: "write", issues: "write", statuses: "write", metadata: "read" },
  task: { contents: "write", pull_requests: "write", issues: "write", statuses: "write", metadata: "read" },
  answer: { contents: "write", pull_requests: "write", issues: "write", statuses: "write", metadata: "read" },
  part: { contents: "write", metadata: "read" },
  "trigger.job": { contents: "write", pull_requests: "write", issues: "write", statuses: "write", metadata: "read" },
  proof: { contents: "read", pull_requests: "read", metadata: "read" },
  look: { contents: "read", pull_requests: "read", metadata: "read" },
};
const rightsFor = (kind: string): Rights => KIND_RIGHTS[kind] ?? { contents: "read", metadata: "read" };

export type CodeHostCredential =
  | { status: "not_configured" }
  | { status: "unavailable"; reason: string }
  | { status: "issued"; host: string; token: string; expires_at: string; repo: string; permissions: Record<string, string> };

type Env = Record<string, string | undefined>;
type Fetch = typeof fetch;

export async function revokeCodeHostToken(host: string, token: string, fetchImpl: Fetch = fetch): Promise<boolean> {
  try {
    const r = await fetchImpl(`${codeHostApi(host)}/installation/token`, { method: "DELETE", redirect: "error", headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } });
    return r.status === 204;
  } catch { return false; }
}

/** An installation token for the lease's one repository with the rights of its kind, or why there is none. Never a wider one. */
export async function issueCodeHostToken(id: Pick<LeaseIdentity, "repo">, kind: string, env: Env = process.env, fetchImpl: Fetch = fetch, now: Date = new Date()): Promise<CodeHostCredential> {
  const appId = env["LOKI_LEASE_GITHUB_APP_ID"]?.trim(), keyFile = env["LOKI_LEASE_GITHUB_APP_KEY_FILE"]?.trim();
  if (!appId && !keyFile) return { status: "not_configured" };
  const no = (reason: string): CodeHostCredential => ({ status: "unavailable", reason });
  if (!appId || !keyFile) return no("The Hub's GitHub App setting is incomplete: set both the app id and the key file.");
  const host = ghHost(env) ?? (env["GH_HOST"]?.trim() ? null : GITHUB);
  if (host === null) return no("GH_HOST on the Hub is not a host name.");
  const repo = id.repo;
  if (!repo || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/.test(repo) || repo.toLowerCase().startsWith("local/")) return no("This item names no repository on the code host.");
  let jwt: string;
  try {
    const part = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url"), at = Math.floor(now.getTime() / 1000);
    const head = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: at - 60, exp: at + 540, iss: appId })}`;
    jwt = `${head}.${createSign("RSA-SHA256").update(head).sign(readFileSync(keyFile, "utf8")).toString("base64url")}`;
  } catch { return no("The Hub could not sign with the GitHub App key file."); }
  const api = codeHostApi(host), headers = { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "content-type": "application/json" };
  const rights = rightsFor(kind);
  try {
    const found = await fetchImpl(`${api}/repos/${repo}/installation`, { headers, redirect: "error" });
    if (found.status !== 200) return no(`The GitHub App is not installed on ${repo}, or cannot be asked (HTTP ${found.status}).`);
    const installation = ((await found.json()) as { id?: unknown }).id;
    if (!Number.isSafeInteger(installation)) return no("The code host named no installation.");
    const made = await fetchImpl(`${api}/app/installations/${installation as number}/access_tokens`, { method: "POST", headers, redirect: "error", body: JSON.stringify({ repositories: [repo.split("/")[1]], permissions: rights }) });
    if (made.status !== 201) return no(`The code host issued no token for ${repo} with the rights this work needs (HTTP ${made.status}).`);
    const body = (await made.json()) as { token?: unknown; expires_at?: unknown; permissions?: Record<string, unknown>; repositories?: { full_name?: unknown }[] };
    if (typeof body.token !== "string" || typeof body.expires_at !== "string") return no("The code host's answer held no token.");
    // the answer is checked, not trusted: exactly this repository, and no right above what was asked
    const oneRepo = Array.isArray(body.repositories) && body.repositories.length === 1 && String(body.repositories[0]?.full_name).toLowerCase() === repo.toLowerCase();
    const within = !!body.permissions && Object.entries(body.permissions).every(([name, level]) => Object.hasOwn(rights, name) && (level === "read" || level === rights[name]));
    if (!oneRepo || !within) {
      await revokeCodeHostToken(host, body.token, fetchImpl);
      return no("The code host's token was wider than asked, so it was revoked.");
    }
    return { status: "issued", host, token: body.token, expires_at: body.expires_at, repo, permissions: body.permissions as Record<string, string> };
  } catch { return no("The code host did not answer."); }
}

/** Code host tokens this process issued and has not revoked yet, by lease. A restart forgets them; the worker revokes its own and the code host expires them. */
const issued = new Map<string, { item: string; epoch: number; host: string; token: string }>();

/** Revokes what was issued for every lease that is over. */
export async function revokeEndedLeases(sqlite: Database, now: Date = new Date(), fetchImpl: Fetch = fetch): Promise<void> {
  const over = [...issued].filter(([, c]) => leaseEnded(c, leaseRow(sqlite, c.item), now) !== null);
  for (const [name] of over) issued.delete(name);
  await Promise.all(over.map(([, c]) => revokeCodeHostToken(c.host, c.token, fetchImpl)));
}

/** POST /v1/queue/items/:id/credential, after the route has checked that the caller holds this lease. `record` is what the audit trail keeps: no secret. */
export async function leaseCredentials(o: { sqlite: Database; id: LeaseIdentity; kind: string; ownerToken?: string; /** the repository belongs to another organisation than the item */ foreignRepo?: boolean; env?: Env; fetchImpl?: Fetch; now?: () => Date }):
  Promise<{ status: 200 | 409; body: Record<string, unknown>; record?: Record<string, unknown> }> {
  const now = o.now ?? (() => new Date()), fetchImpl = o.fetchImpl ?? fetch;
  const over = { status: 409 as const, body: { error: "this lease is over; nothing is issued for it", code: "lease_lost" } };
  if (leaseEnded(o.id, leaseRow(o.sqlite, o.id.item), now()) !== null) return over;
  const host: CodeHostCredential = o.foreignRepo
    ? { status: "unavailable", reason: "The repository is assigned to another organisation than this item." }
    : await issueCodeHostToken(o.id, o.kind, o.env ?? process.env, fetchImpl, now());
  if (host.status === "issued") {
    // the lease may have ended while the code host answered
    if (leaseEnded(o.id, leaseRow(o.sqlite, o.id.item), now()) !== null) { await revokeCodeHostToken(host.host, host.token, fetchImpl); return over; }
    const name = leaseCredentialName(o.id), before = issued.get(name);
    issued.set(name, { item: o.id.item, epoch: o.id.epoch, host: host.host, token: host.token });
    if (before) await revokeCodeHostToken(before.host, before.token, fetchImpl);
  }
  const hub = mintLeaseHubToken(o.ownerToken, o.id, now());
  const said = host.status === "issued" ? { status: host.status, host: host.host, repo: host.repo, permissions: host.permissions, expires_at: host.expires_at } : host;
  return { status: 200, body: { hub_token: hub, code_host: host }, record: { lease_epoch: o.id.epoch, hub_token: hub !== null, code_host: said } };
}
