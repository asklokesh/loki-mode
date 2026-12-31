import "./home-guard.ts";
// GET /v1/runs/:source/:run/receipt/key (routes/verify.ts): the public key that sealed a run's receipt, found by the file's own kid, given only when the signature holds.
// Prints ok/bad lines, exits 1 on any bad. Throwaway HOME. Usage: bun --no-env-file hub-receipt-key.ts
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "hub-receipt-key-")));
process.env["HOME"] = join(root, "home");
process.env["LOKI_WORKSPACE_FILE"] = join(root, "workspace.json");
for (const k of ["LOKI_CP_RECEIPT_PUBKEYS", "LOKI_RECEIPT_RETIRED_PUBKEYS"]) delete process.env[k];
mkdirSync(process.env["HOME"], { recursive: true });
const mine = generateKeyPairSync("ed25519");
process.env["LOKI_RECEIPT_SIGNING_KEY_FILE"] = join(root, "signer.pem");
writeFileSync(process.env["LOKI_RECEIPT_SIGNING_KEY_FILE"], mine.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
let bad = 0;
const check = (name: string, ok: boolean, why = ""): void => { console.log(`${ok ? "ok" : "bad"} ${name}${ok || !why ? "" : `: ${why}`}`); if (!ok) bad++; };
try {
  const cp = join(import.meta.dirname, "../../../packages/control-plane/src");
  const { createApp } = await import(join(cp, "server/app.ts"));
  const { kidOf } = await import(join(import.meta.dirname, "../../../loki-ts/src/engine10/stages/seal.ts"));
  const ten = await import(join(cp, "db/tenancy.ts"));
  const repo = join(root, "api");
  spawnSync("git", ["init", "-q", repo]);
  const owner = "hub-receipt-key-owner";
  const hub = createApp({ dbPath: join(root, "control.db"), repoDir: root, answerDir: join(root, "answers"), loopbackOnly: true, token: owner, tenancy: true, owner: "owner" });
  const sql = hub.db.$client, now = new Date().toISOString();
  ten.createOrg(hub.db, { id: "acme" }); ten.addProjectRepos(hub.db, { orgId: "acme", repos: ["acme/api"] });
  ten.createUser(hub.db, { id: "vi" }); ten.setMembership(hub.db, { orgId: "acme", userId: "vi", role: "viewer" });
  const viewer = ten.createToken(hub.db, { orgId: "acme", name: "t-vi", userId: "vi" }).token as string;
  sql.query("insert into local_repos (source_id, realpath, name, discovered_at) values (?, ?, ?, ?)").run("s", repo, "api", now);
  const { rebuildRun } = await import(join(cp, "server/runs.ts"));
  const { computeReceiptHash } = await import(join(import.meta.dirname, "../../../loki-ts/src/engine10/verify_cmd.ts"));

  type Signer = { key: KeyObject; kid: string };
  const signer = (pair = generateKeyPairSync("ed25519")): Signer => ({ key: pair.privateKey, kid: kidOf(pair.publicKey) as string });
  const own = signer(mine), stranger = signer();

  /** A run whose file on this computer is signed by `by` (null: unsigned). `shown` edits verification.kid, `named` the token's header kid, `sealed` what the Hub was told. */
  const run = (id: string, by: Signer | null, o: { shown?: string; named?: string; sealed?: string } = {}): void => {
    const body = { run_id: id }, hash = computeReceiptHash(body) as string, sealed = o.sealed ?? hash;
    const put = (seq: number, type: string, data: object): void => { sql.query("insert into events (source_id, run_id, seq, ts, type, stage, data, line_sha256, received_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("s", id, seq, now, type, null, JSON.stringify(data), `${id}-${seq}`, now); };
    put(1, "run.started", {}); put(2, "receipt.sealed", { verdict: "VERIFIED", receipt_sha256: sealed });
    rebuildRun(hub.db, "s", id);
    sql.query("update runs set org_id = 'acme', origin_repo = 'acme/api' where source_id = 's' and run_id = ?").run(id);
    mkdirSync(join(repo, ".loki/runs", id), { recursive: true });
    const b64 = (v: object): string => Buffer.from(JSON.stringify(v)).toString("base64url");
    let jwt: string | null = null;
    if (by) { const input = `${b64({ alg: "EdDSA", typ: "JWT", kid: o.named ?? by.kid })}.${b64({ receipt_sha256: hash })}`; jwt = `${input}.${sign(null, Buffer.from(input), by.key).toString("base64url")}`; }
    writeFileSync(join(repo, ".loki/runs", id, "receipt.json"), JSON.stringify({ ...body, receipt_sha256: hash, verification: { jwt, kid: o.shown ?? by?.kid } }));
  };
  /** A runner that reported a key, in the state the owner left it. */
  const runner = (id: string, state: string): Signer & { x: string } => {
    const pair = generateKeyPairSync("ed25519"), { kty, crv, x } = pair.publicKey.export({ format: "jwk" }), s = signer(pair);
    sql.query("insert into runners (org_id, id, name, kind, key_kid, key_jwk, key_state, first_seen, last_heard_at) values ('', ?, ?, 'worker', ?, ?, ?, ?, ?)").run(id, id, s.kid, JSON.stringify({ kty, crv, x }), state, now, now);
    return { ...s, x: x! };
  };
  const get = async (id: string, token = owner, peer = "127.0.0.1"): Promise<{ status: number; json: any; cache: string | null }> => {
    const r = await hub.app.fetch(new Request(`http://127.0.0.1/v1/runs/s/${id}/receipt/key`, { headers: { host: "127.0.0.1", authorization: `Bearer ${token}` } }), { requestIP: () => ({ address: peer }) });
    return { status: r.status, json: await r.json(), cache: r.headers.get("cache-control") };
  };

  for (const state of ["trusted", "claimed", "revoked"]) {
    const k = runner(`box-${state}`, state);
    run(`r-${state}`, k);
    const a = await get(`r-${state}`, viewer, "10.0.0.9");
    check(`a ${state} runner key comes with its state`, a.status === 200 && a.json.x === k.x && a.json.kid === k.kid && a.json.state === state && typeof a.json.say === "string" && a.json.alg === "EdDSA" && a.cache === "no-store", JSON.stringify(a));
    if (state === "claimed") check("a claimed key says it is not confirmed", a.json.say === "The owner of this Hub has not confirmed this key.", a.json.say);
    if (state === "revoked") check("a revoked key says so", /revoked/.test(a.json.say), a.json.say);
  }

  run("r-unknown", stranger);
  const unknown = await get("r-unknown");
  check("r-unknown: 404 key_not_here, never the Hub's key", unknown.status === 404 && unknown.json.code === "key_not_here" && !("x" in unknown.json), JSON.stringify(unknown));

  const trusted = runner("box-forged", "trusted");
  run("r-forged-own", stranger, { shown: own.kid });
  run("r-forged-runner", stranger, { shown: trusted.kid });
  run("r-forged-header", stranger, { shown: trusted.kid, named: trusted.kid });
  run("r-unsigned", null, { shown: own.kid });
  for (const [id, code] of [["r-forged-own", "receipt_does_not_check"], ["r-forged-runner", "receipt_does_not_check"], ["r-forged-header", "receipt_does_not_check"], ["r-unsigned", "receipt_unsigned"]] as const) {
    const a = await get(id);
    check(`${id}: 404 ${code}, no key and no say`, a.status === 404 && a.json.code === code && !("x" in a.json) && !("say" in a.json) && !("state" in a.json), JSON.stringify(a));
  }

  run("r-own", own);
  const near = await get("r-own"), far = await get("r-own", viewer, "10.0.0.9");
  check("the own key to a loopback peer", near.status === 200 && near.json.x === mine.publicKey.export({ format: "jwk" }).x, JSON.stringify(near));
  check("the own key to a non-loopback peer is 403", far.status === 403 && !("x" in far.json) && String(far.json.error).includes("loki receipt key"), JSON.stringify(far));

  /** A key the owner listed by file; `asRunner` also stores it as a runner's key in that state. */
  const listedFiles: string[] = [];
  const listed = (id: string, asRunner?: string): Signer & { x: string } => {
    const pair = generateKeyPairSync("ed25519"), { kty, crv, x } = pair.publicKey.export({ format: "jwk" }), s = signer(pair);
    const file = join(root, `${id}.pem`);
    writeFileSync(file, pair.publicKey.export({ type: "spki", format: "pem" }));
    listedFiles.push(file);
    process.env["LOKI_CP_RECEIPT_PUBKEYS"] = listedFiles.join(":");
    if (asRunner) sql.query("insert into runners (org_id, id, name, kind, key_kid, key_jwk, key_state, first_seen, last_heard_at) values ('', ?, ?, 'worker', ?, ?, ?, ?, ?)").run(id, id, s.kid, JSON.stringify({ kty, crv, x }), asRunner, now, now);
    return { ...s, x: x! };
  };
  const byFile = listed("listed");
  run("r-listed", byFile);
  const listedNear = await get("r-listed"), listedFar = await get("r-listed", viewer, "10.0.0.9");
  check("a listed key to a loopback peer", listedNear.status === 200 && listedNear.json.x === byFile.x && listedNear.json.say === "The owner of this Hub listed this key.", JSON.stringify(listedNear));
  check("a listed key to a non-loopback peer is 403", listedFar.status === 403 && !("x" in listedFar.json) && listedFar.json.error === "Ask the owner of this Hub for this key.", JSON.stringify(listedFar));
  run("r-listed-revoked", listed("listed-revoked", "revoked"));
  const gone = await get("r-listed-revoked");
  check("a listed key that was revoked still says revoked", gone.status === 200 && gone.json.state === "revoked", JSON.stringify(gone));

  delete process.env["LOKI_CP_RECEIPT_PUBKEYS"]; // a listed set makes unknown keys count as tampered; the legs below run without one
  run("r-differs", runner("box-differs", "trusted"), { sealed: "hash-sealed" });
  const held = await get("r-differs", viewer);
  check("a receipt that is not the sealed one is refused for a member", held.status === 404 && held.json.code === "receipt_differs", JSON.stringify(held));

  const rows = sql.query("select count(*) as n from actions where kind = 'receipt.key'").get() as { n: number };
  check("one audit row for each request", rows.n === 14, String(rows.n));
  hub.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
