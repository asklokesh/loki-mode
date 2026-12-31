import "./home-guard.ts";
// Driver for the ledger lane: the rest of the action ledger (engine10/acts.ts) and the run page's outside data (routes/outside.ts).
// Usage: bun runtime2-ledger.ts <repo root>. Prints `ok <name>` or `bad <name>`; exits 1 on any bad. Throwaway HOME and folder, no network, no model.
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const ROOT = process.argv[2];
if (!ROOT) { console.error("usage: bun runtime2-ledger.ts <repo root>"); process.exit(2); }
const T = mkdtempSync(join(tmpdir(), "loki-r2-ledger-"));
process.env["HOME"] = join(T, "home"); mkdirSync(process.env["HOME"], { recursive: true });
process.env["LOKI_WORKSPACE_FILE"] = join(T, "workspace.json");
const A = await import(join(ROOT, "loki-ts/src/engine10/acts.ts"));
const P = await import(join(ROOT, "loki-ts/src/engine10/publisher.ts"));
let bad = 0;
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  try { await f(); console.log(`ok ${name}`); } catch (e) { bad++; console.log(`bad ${name}: ${(e as Error).message}`); }
};
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
const eq = (a: unknown, b: unknown, w: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: got ${JSON.stringify(a)} want ${JSON.stringify(b)}`); };
let n = 0;
const ctx = () => { const runDir = join(T, `run-${++n}`); mkdirSync(runDir, { recursive: true }); return { run: `r${n}`, runDir }; };
const rowsOf = (c: { runDir: string }) => P.readLedger(c.runDir) as { step: string; outcome?: string }[];

try {
  await leg("comment: intent row before the send, result after, done", async () => {
    const c = ctx(); let seenIntent = false;
    const r = await A.commentAct(c, { act: "issue.comment", step: "s", target: "o/r#1", body: "hello", bodies: () => [], send: () => { seenIntent = rowsOf(c).length === 1 && rowsOf(c)[0]!.step === "intent"; } });
    ok(seenIntent, "the intent row was on disk before the send");
    eq(r.outcome, "done", "outcome"); eq(rowsOf(c).map((x) => x.step), ["intent", "result"], "rows");
  });
  await leg("comment: a send that throws with a look that cannot tell is unknown, and the second call does not send", async () => {
    const c = ctx(); let sends = 0;
    const o = { act: "pr.comment" as const, step: "s", target: "o/r#2", body: "b", bodies: () => { throw new Error("no read"); }, send: () => { sends++; throw new Error("boom"); } };
    eq((await A.commentAct(c, o)).outcome, "unknown", "first");
    eq((await A.commentAct(c, o)).outcome, "unknown", "second"); eq(sends, 1, "sent once");
  });
  await leg("comment: a marker already on the target is not sent twice", async () => {
    const c = ctx(); let sends = 0, posted = "";
    const o = { act: "issue.comment" as const, step: "s", target: "o/r#3", body: "same", bodies: () => [posted], send: (b: string) => { sends++; posted = b; } };
    await A.commentAct(c, o); ok(posted.includes("<!-- loki-act "), "marker in the sent body");
    const r = await A.commentAct(c, o); eq(sends, 1, "sent once"); eq(r.outcome, "done", "second is done");
  });
  await leg("label: already set is done with no send", async () => {
    const c = ctx(); let sends = 0;
    const r = await A.labelAct(c, { step: "s", target: "o/r#4", label: "loki-ready", on: true, send: () => { sends++; }, labels: () => ["loki-ready"] });
    eq([r.outcome, sends], ["done", 0], "done, no send");
  });
  await leg("label: not set is sent and looked at", async () => {
    const c = ctx(); let has = false;
    const r = await A.labelAct(c, { step: "s", target: "o/r#5", label: "x", on: true, send: () => { has = true; }, labels: () => (has ? ["x"] : []) });
    eq(r.outcome, "done", "outcome");
  });
  await leg("reply: no seen means a failed send is unknown", async () => {
    const c = ctx();
    eq((await A.replyAct(c, { step: "s", target: "C1/1.2", text: "hi", send: () => { throw new Error("x"); } })).outcome, "unknown", "unknown");
  });
  await leg("merge: a failed send whose target already holds the head is done", async () => {
    const c = ctx();
    const r = await A.mergeAct(c, { step: "s", target: "o/r#6", head: "abc", base: "main", send: () => { throw new Error("late"); }, targetHead: () => "def", contains: () => true });
    eq(r.outcome, "done", "outcome");
  });
  await leg("deploy: an open intent is never sent again", async () => {
    const c = ctx(); let sends = 0;
    const o = { step: "s", target: "prod", release: "v1", send: () => { sends++; throw new Error("died"); }, live: () => null };
    eq((await A.deployAct(c, o)).outcome, "unknown", "first"); eq((await A.deployAct(c, o)).outcome, "unknown", "second"); eq(sends, 1, "sent once");
  });
  await leg("deploy: one that worked is not sent a second time in the same run", async () => {
    const c = ctx(); let sends = 0;
    const o = { step: "s", target: "prod", release: "v3", send: () => { sends++; }, live: () => null };
    await A.deployAct(c, o); const r = await A.deployAct(c, o); eq([r.outcome, sends], ["done", 1], "done, sent once");
  });
  await leg("comment.update: a failed one may be sent again and holds nothing", async () => {
    const c = ctx(); let sends = 0;
    const o = { step: "s", target: "o/r#9", body: "x", send: () => { sends++; if (sends === 1) throw new Error("away"); } };
    await A.commentUpdateAct(c, o);
    eq(P.openIntents(c.runDir).filter((i: { kind: string }) => i.kind !== "repeat_safe").length, 0, "nothing for a person");
    eq([(await A.commentUpdateAct(c, o)).outcome, sends], ["done", 2], "sent again");
  });
  await leg("actionsOf: one view per key, right state and sentence", async () => {
    const c = ctx();
    await A.commentAct(c, { act: "issue.comment", step: "s", target: "o/r#7", body: "a", bodies: () => [], send: () => {} });
    await A.deployAct(c, { step: "s", target: "prod", release: "v2", send: () => { throw new Error("x"); }, live: () => null });
    const v = A.actionsOf(P.readLedger(c.runDir)) as { state: string; plain: string }[];
    eq(v.length, 2, "two views"); eq(v[0]!.state, "sent", "sent"); eq(v[0]!.plain, "Comment posted on o/r#7.", "sentence");
    eq(v[1]!.state, "unknown", "unknown"); eq(v[1]!.plain, "Loki cannot tell whether the deploy on prod happened. It will not send it again by itself.", "unknown sentence");
    const open = A.actionsOf([{ v: 1, key: "k", act: "pr.merge", kind: "takes_key", step: "intent", run: "r", target: "o/r#8", at: "t" }]) as { state: string; plain: string }[];
    eq([open[0]!.state, open[0]!.plain], ["in_progress", "Merge on o/r#8 is being sent."], "in progress");
  });
  await leg("actCtxOf: null with no run", () => { eq(A.actCtxOf(T, {}), null, "null"); });

  // the route, on a Hub opened in a throwaway folder
  const CP = join(ROOT, "packages/control-plane/src");
  const { createApp } = await import(join(CP, "server/app.ts"));
  const ten = await import(join(CP, "db/tenancy.ts"));
  mkdirSync(join(T, "hub/repo"), { recursive: true });
  const t = createApp({ dbPath: join(T, "hub/control.db"), repoDir: join(T, "hub/repo"), answerDir: join(T, "hub/answers"), loopbackOnly: true, token: "owner-r2-ledger", tenancy: true, queue: true } as never);
  const LOOP = { requestIP: () => ({ address: "127.0.0.1" }) };
  const get = async (path: string, tok: string) => { const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1", authorization: `Bearer ${tok}` } }), LOOP); return { status: r.status, json: await r.json().catch(() => null) as Record<string, unknown> | null }; };
  ten.createOrg(t.db, { id: "acme", name: "Acme" }); ten.createOrg(t.db, { id: "beta", name: "Beta" });
  ten.addProjectRepos(t.db, { orgId: "acme", repos: ["acme/api"] }); ten.addProjectRepos(t.db, { orgId: "beta", repos: ["beta/web"] });
  ten.createUser(t.db, { id: "ada" }); ten.setMembership(t.db, { orgId: "acme", userId: "ada", role: "admin" });
  ten.createUser(t.db, { id: "bob" }); ten.setMembership(t.db, { orgId: "beta", userId: "bob", role: "admin" });
  const ada = ten.createToken(t.db, { orgId: "acme", name: "ada", userId: "ada" }), bob = ten.createToken(t.db, { orgId: "beta", name: "bob", userId: "bob" });
  const ts = "2026-12-01T00:00:00.000Z", now = new Date().toISOString();
  const put = (run: string, repo: string | null, evs: { type: string; data: Record<string, unknown> }[]) => {
    const body = { source: "srcA", run_id: run, events: [{ v: 1, seq: 0, ts, run, type: "run.started", stage: null, data: { provider: "claude", model: "haiku", task_source: "text", ...(repo ? { origin_repo: repo } : {}) } }, ...evs.map((e, i) => ({ v: 1, seq: i + 1, ts, run, type: e.type, stage: null, data: e.data }))] };
    return t.app.fetch(new Request("http://127.0.0.1/v1/ingest", { method: "POST", headers: { host: "127.0.0.1", authorization: "Bearer owner-r2-ledger", "content-type": "application/json" }, body: JSON.stringify(body) }), LOOP);
  };
  await put("ra1", "acme/api", [
    { type: "act.intent", data: { key: "k1", act: "issue.comment", target: "acme/api#1" } }, { type: "act.result", data: { key: "k1", act: "issue.comment", target: "acme/api#1", outcome: "done" } },
    { type: "act.intent", data: { key: "k2", act: "deploy.run", target: "prod" } }, { type: "act.result", data: { key: "k2", act: "deploy.run", target: "prod", outcome: "unknown" } },
    { type: "checkpoint.saved", data: { n: 2, commit: "c0ffee", at: now, stored_at: now, store: "/mnt/ckpt", held: null } },
    { type: "box.created", data: { box: "b1", driver: "container", end_time: now } },
    { type: "box.probed", data: { probes: [{ name: "name lookup", result: "closed" }, { name: "another box", result: "not_run" }] } },
  ]);
  await put("ra2", "acme/api", []);
  await leg("route: actions from events, unknown counted, checkpoint and box read", async () => {
    const r = await get("/v1/runs/srcA/ra1/outside", ada.token);
    eq(r.status, 200, "status"); const j = r.json as { actions: { state: string }[]; unknown: number; source: string; checkpoint: { n: number; plain: string } | null; box: { driver: string; plain: string; probes: unknown[] } | null };
    eq(j.source, "events", "source"); eq(j.actions.map((a) => a.state), ["sent", "unknown"], "states"); eq(j.unknown, 1, "unknown count");
    eq(j.checkpoint?.n, 2, "checkpoint n"); ok(/kept at \/mnt\/ckpt/.test(j.checkpoint?.plain ?? ""), "checkpoint plain");
    eq(j.box?.driver, "container", "box driver"); ok(/Ran in a container box/.test(j.box?.plain ?? ""), "box plain"); eq(j.box?.probes.length, 2, "probes");
  });
  await leg("route: no record gives null checkpoint and box, source none", async () => {
    const r = await get("/v1/runs/srcA/ra2/outside", ada.token);
    eq(r.status, 200, "status"); eq([r.json?.checkpoint, r.json?.box, r.json?.source, r.json?.actions], [null, null, "none", []], "empty");
  });
  await leg("route: a run of another organisation is refused", async () => {
    const r = await get("/v1/runs/srcA/ra1/outside", bob.token);
    eq([r.status, r.json?.code], [404, "run_not_found"], "refused");
  });
  await leg("unhold: a service login, another organisation and an item that is not held are refused; a person of the organisation puts it back", async () => {
    const send = async (path: string, tok: string, body: unknown) => { const r = await t.app.fetch(new Request(`http://127.0.0.1${path}`, { method: "POST", headers: { host: "127.0.0.1", authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify(body) }), LOOP); return { status: r.status, json: await r.json().catch(() => null) as any }; };
    const own = "owner-r2-ledger", robot = ten.createToken(t.db, { orgId: "acme", name: "robot", role: "admin" });
    await send("/v1/queue/items", own, { kind: "start", repo: "acme/api", ref: "acme/api#1" });
    const l = await send("/v1/queue/lease", own, { owner: "w" }), id = l.json.item.id as string, back = `/v1/queue/items/${id}/unhold`;
    eq((await send(`/v1/queue/items/${id}/hold`, own, { lease_token: l.json.lease_token, lease_epoch: l.json.lease_epoch, reason: "Someone needs to sign in again.", cause: "login_expired" })).json?.item?.ending, "held", "held");
    const robotSays = await send(back, robot.token, {}), bobSays = await send(back, bob.token, {});
    eq([robotSays.status, bobSays.status], [403, 404], "refused");
    eq((await send(back, ada.token, {})).status, 200, "ada puts it back");
    eq((await send(back, ada.token, {})).status, 409, "not held any more");
  });
  (t as { close?: () => void }).close?.();
} finally {
  rmSync(T, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
