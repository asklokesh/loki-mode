import "./home-guard.ts";
// The Hub's "this check was wrong" (GET /v1/runs/:source/:run/trust): guards and the answer where the record is not on this machine.
// New file: safe-trust.ts drives the local ledger; no fixture owns this route's added fields. Prints ok/bad lines, exits 1 on any bad. Throwaway HOME.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "hub-recall-")));
process.env["HOME"] = join(root, "home");
mkdirSync(process.env["HOME"], { recursive: true });
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "ok" : "bad"} ${name}`); if (!ok) bad++; };
try {
  const { createApp } = await import("../../../packages/control-plane/src/server/app.ts");
  const ten = await import("../../../packages/control-plane/src/db/tenancy.ts");
  const OWNER = "owner-test-token-hub-recall";
  const t = createApp({ dbPath: join(root, "control.db"), repoDir: join(root, "repo"), answerDir: join(root, "answers"), loopbackOnly: true, token: OWNER, tenancy: true });
  const call = async (path: string, tok: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    const headers: Record<string, string> = { host: "127.0.0.1", authorization: `Bearer ${tok}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) }), { requestIP: () => ({ address: "127.0.0.1" }) });
    const text = await r.text();
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
    return { status: r.status, json };
  };
  const started = { v: 1, seq: 0, ts: "2026-12-01T00:00:00.000Z", run: "ra1", type: "run.started", stage: null, data: { provider: "claude", model: "haiku", task_source: "text", origin_repo: "acme/api" } };
  check("seed", (await call("/v1/ingest", OWNER, { source: "srcA", run_id: "ra1", events: [started] })).status === 200);
  ten.createOrg(t.db, { id: "acme", name: "Acme" }); ten.createOrg(t.db, { id: "beta", name: "Beta" });
  ten.addProjectRepos(t.db, { orgId: "acme", repos: ["acme/api"] }); ten.addProjectRepos(t.db, { orgId: "beta", repos: ["beta/web"] });
  for (const [u, org] of [["alice", "acme"], ["bob", "beta"]] as const) { ten.createUser(t.db, { id: u }); ten.setMembership(t.db, { orgId: org, userId: u, role: "member" }); }
  const alice = ten.createToken(t.db, { orgId: "acme", name: "alice", userId: "alice" }).token, bob = ten.createToken(t.db, { orgId: "beta", name: "bob", userId: "bob" }).token;
  const path = "/v1/runs/srcA/ra1/trust";

  for (const [name, q] of [["empty", ""], ["blank", "%20%20"], ["301 characters", "a".repeat(301)]] as const) {
    const r = await call(`${path}?check=${q}`, alice);
    check(`a ${name} check is 400`, r.status === 400 && r.json["code"] === "bad_check");
  }
  const other = await call(`${path}?check=tests`, bob);
  check("another organisation's run is 404", other.status === 404 && other.json["code"] === "run_not_found");
  const plain = await call(path, alice);
  check("no folder: checks is null and no recall without ?check", plain.status === 200 && plain.json["checks"] === null && !("recall" in plain.json));
  check("the old fields are unchanged", JSON.stringify([plain.json["state"], plain.json["why"], plain.json["by"], plain.json["at"]]) === JSON.stringify(["trusted", null, null, null]));
  for (const q of ["tests", "a".repeat(300)]) {
    const r = await call(`${path}?check=${q}`, alice);
    check(`no folder, ${q.length} characters: recall says the record is not here`, r.status === 200 && JSON.stringify(r.json["recall"]) === JSON.stringify({ local: false }) && r.json["checks"] === null);
  }
  t.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
