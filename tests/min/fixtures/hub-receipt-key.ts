import "./home-guard.ts";
// GET /v1/runs/:source/:run/receipt/key (routes/verify.ts): the public key that sealed a run's receipt, found by the file's own kid and never another.
// Prints ok/bad lines, exits 1 on any bad. Throwaway HOME. Usage: bun --no-env-file hub-receipt-key.ts
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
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

  /** A run sealed with `sealed`, whose file on this computer says `inFile` and `kid`. */
  const run = (id: string, kid: string | undefined, sealed = `hash-${id}`, inFile = sealed): void => {
    const put = (seq: number, type: string, data: object): void => { sql.query("insert into events (source_id, run_id, seq, ts, type, stage, data, line_sha256, received_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("s", id, seq, now, type, null, JSON.stringify(data), `${id}-${seq}`, now); };
    put(1, "run.started", {}); put(2, "receipt.sealed", { verdict: "VERIFIED", receipt_sha256: sealed });
    rebuildRun(hub.db, "s", id);
    sql.query("update runs set org_id = 'acme', origin_repo = 'acme/api' where source_id = 's' and run_id = ?").run(id);
    mkdirSync(join(repo, ".loki/runs", id), { recursive: true });
    writeFileSync(join(repo, ".loki/runs", id, "receipt.json"), JSON.stringify({ receipt_sha256: inFile, verification: { kid } }));
  };
  /** A runner that reported a key, in the state the owner left it. */
  const runner = (id: string, state: string): { kid: string; x: string } => {
    const pub = generateKeyPairSync("ed25519").publicKey, { kty, crv, x } = pub.export({ format: "jwk" }), kid = kidOf(pub) as string;
    sql.query("insert into runners (org_id, id, name, kind, key_kid, key_jwk, key_state, first_seen, last_heard_at) values ('', ?, ?, 'worker', ?, ?, ?, ?, ?)").run(id, id, kid, JSON.stringify({ kty, crv, x }), state, now, now);
    return { kid, x: x! };
  };
  const get = async (id: string, token = owner, peer = "127.0.0.1"): Promise<{ status: number; json: any; cache: string | null }> => {
    const r = await hub.app.fetch(new Request(`http://127.0.0.1/v1/runs/s/${id}/receipt/key`, { headers: { host: "127.0.0.1", authorization: `Bearer ${token}` } }), { requestIP: () => ({ address: peer }) });
    return { status: r.status, json: await r.json(), cache: r.headers.get("cache-control") };
  };

  for (const state of ["trusted", "claimed", "revoked"]) {
    const k = runner(`box-${state}`, state);
    run(`r-${state}`, k.kid);
    const a = await get(`r-${state}`, viewer, "10.0.0.9");
    check(`a ${state} runner key comes with its state`, a.status === 200 && a.json.x === k.x && a.json.kid === k.kid && a.json.state === state && typeof a.json.say === "string" && a.json.alg === "EdDSA" && a.cache === "no-store", JSON.stringify(a));
    if (state === "claimed") check("a claimed key says it is not confirmed", a.json.say === "The owner of this Hub has not confirmed this key.", a.json.say);
    if (state === "revoked") check("a revoked key says so", /revoked/.test(a.json.say), a.json.say);
  }

  for (const [id, kid] of [["r-unknown", "0000000000000000"], ["r-nokid", undefined]] as const) {
    run(id, kid);
    const a = await get(id);
    check(`${id}: 404 key_not_here, never the Hub's key`, a.status === 404 && a.json.code === "key_not_here" && !("x" in a.json), JSON.stringify(a));
  }

  run("r-own", kidOf(mine.publicKey));
  const near = await get("r-own"), far = await get("r-own", viewer, "10.0.0.9");
  check("the own key to a loopback peer", near.status === 200 && near.json.x === mine.publicKey.export({ format: "jwk" }).x, JSON.stringify(near));
  check("the own key to a non-loopback peer is 403", far.status === 403 && !("x" in far.json) && String(far.json.error).includes("loki receipt key"), JSON.stringify(far));

  run("r-differs", runner("box-differs", "trusted").kid, "hash-sealed", "hash-other");
  const held = await get("r-differs", viewer);
  check("a receipt that is not the sealed one is refused for a member", held.status === 404 && held.json.code === "receipt_differs", JSON.stringify(held));

  const rows = sql.query("select count(*) as n from actions where kind = 'receipt.key'").get() as { n: number };
  check("one audit row for each request", rows.n === 8, String(rows.n));
  hub.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
