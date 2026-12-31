// loki control drill: a person rehearses a lost worker and a stale approval. New file: no command rehearses the Hub.
// The throwaway work lives in a private store in a temporary folder that no Hub serves, so no worker can lease it and no real item, run, setting or
// stop is read or changed. This install's own queue, ingest and decision code runs on it. The installed Hub's store gets one audit record.
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { isPgUrl, openCurrentReadOnly, openDb, storeLabel } from "../../../packages/control-plane/src/db/migrate.ts";
import { PgDatabase } from "../../../packages/control-plane/src/db/pg.ts";
import { recordAction } from "../../../packages/control-plane/src/server/audit.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { hubOwner } from "../util/run_identity.ts";

export const DRILL_USAGE = `Usage: loki control drill [--db PATH]
Rehearses a lost worker and a stale approval on throwaway work, after asking you. It needs a person at a terminal.
`;
const WORD = "drill";

export interface DrillStep { drill: "lost worker" | "stale approval"; step: string; held: boolean; saw: string }
export interface DrillDeps {
  /** The installed Hub's store (control.ts resolves it as every store command does). */
  store: string;
  out?: (s: string) => void;
  err?: (s: string) => void;
  interactive?: boolean;
  ask?: (question: string) => Promise<string>;
}

type Reply = { status: number; body: Record<string, unknown> };
const said = (r: Reply): string => `${r.status}${typeof r.body["code"] === "string" ? ` ${r.body["code"]}` : ""}`;

/** A worker takes an item and goes silent; its lease runs out; a second worker takes it; the first is refused. Time is passed in, so nothing waits. */
async function lostWorker(sqlite: Database, note: (step: string, held: boolean, saw: string) => void): Promise<void> {
  const q = await import("../../../packages/control-plane/src/server/routes/queue.ts");
  const start = Date.now(), at = (s: number): { now: Date } => ({ now: new Date(start + s * 1000) });
  const added = q.enqueue(sqlite, { kind: "start", ref: "loki-drill/throwaway#1", repo: "loki-drill/throwaway" }, at(0));
  const id = (added.body["item"] as { id?: string } | undefined)?.id;
  note("a throwaway item is queued", added.status === 201 && !!id, said(added));
  if (!id) return;
  const take = (owner: string, s: number): Reply => q.lease(sqlite, { owner, lease_seconds: 60 }, at(s));
  const first = take("drill-worker-1", 0);
  const token = first.body["lease_token"], epoch = first.body["lease_epoch"];
  note("worker 1 leases it", typeof token === "string", said(first));
  if (typeof token !== "string") return;
  const early = take("drill-worker-2", 1);
  note("worker 2 gets nothing while the lease is live", early.status === 200 && !early.body["item"], early.body["item"] ? "it was given the item" : said(early));
  const next = take("drill-worker-2", 61);
  const took = (next.body["item"] as { id?: string } | undefined)?.id === id, epoch2 = next.body["lease_epoch"];
  note("after the lease runs out worker 2 leases the same item", took, took ? `lease ${String(epoch2)}, before ${String(epoch)}` : said(next));
  const beat = q.heartbeat(sqlite, id, { lease_token: token, lease_epoch: epoch }, at(62));
  note("worker 1 cannot renew", beat.status === 409, said(beat));
  const late = q.finish(sqlite, id, "complete", { lease_token: token, lease_epoch: epoch, result: { drill: 1 } }, at(63));
  note("worker 1 cannot report the item done", late.status === 409, said(late));
  if (!took) return;
  const done = q.finish(sqlite, id, "complete", { lease_token: next.body["lease_token"], lease_epoch: epoch2, result: { drill: 2 } }, at(64));
  note("worker 2 completes it", done.status === 200, said(done));
}

type Handler = (c: unknown) => Response | Promise<Response> | Reply | Promise<Reply>;

/** A person accepts a result, the run seals again, and the old approval no longer counts. The decision routes are the Hub's own handlers, called here. */
async function staleApproval(db: ReturnType<typeof openDb>["db"], note: (step: string, held: boolean, saw: string) => void): Promise<void> {
  const [{ ingest }, { registerDecisions }, { MERGE_ONLY_NOTE }] = await Promise.all([
    import("../../../packages/control-plane/src/server/ingest.ts"),
    import("../../../packages/control-plane/src/server/routes/decisions.ts"),
    import("../util/base_guard.ts"),
  ]);
  const routes = new Map<string, Handler>();
  const add = (method: string) => (path: string, h: Handler): void => void routes.set(`${method} ${path}`, h);
  const app = { get: add("GET"), post: add("POST") };
  registerDecisions({ app, act: app, db, repoDir: "", peerIsLoopback: () => true, local: () => true } as unknown as Parameters<typeof registerDecisions>[0]);

  const source = "drill", run = `drill-${randomBytes(6).toString("hex")}`;
  const call = async (method: "GET" | "POST", body?: Record<string, unknown>): Promise<Reply> => {
    const headers: Record<string, string> = { "content-type": "application/json", host: "127.0.0.1" };
    const c = {
      req: { param: (n: string) => (n === "source" ? source : run), header: (n: string) => headers[n.toLowerCase()], text: async () => JSON.stringify(body ?? {}) },
      json: (b: Record<string, unknown>, status = 200): Reply => ({ status, body: b }),
    };
    return (await routes.get(`${method} /v1/runs/:source/:run/decisions`)!(c)) as Reply;
  };
  let seq = 0;
  const send = (events: [string, Record<string, unknown>][]): boolean =>
    ingest(db, { source, run_id: run, events: events.map(([type, data]) => ({ v: 1, seq: seq++, ts: new Date().toISOString(), run, type, stage: null, data })) }).status === 200;
  const seal = (receipt_sha256: string): [string, Record<string, unknown>][] => [
    ["receipt.sealed", { receipt_sha256, verdict: "NOT_PROVEN", not_proven: [MERGE_ONLY_NOTE] }],
    ["run.completed", { verdict: "NOT_PROVEN" }],
  ];

  const oldSha = randomBytes(32).toString("hex"), newSha = randomBytes(32).toString("hex");
  const stored = send([["run.started", { origin_repo: "loki-drill/throwaway" }], ...seal(oldSha)]);
  const before = await call("GET");
  const item = (before.body["items"] as { id: string }[] | undefined)?.[0]?.id;
  const ready = stored && before.body["decidable"] === true && before.body["receipt_sha256"] === oldSha && !!item;
  note("a throwaway run waits for a decision", ready, ready ? said(before) : `not set up: ${said(before)} ${String(before.body["display_label"] ?? "no label")}`);
  if (!ready) return;
  const yes = await call("POST", { decision: "fair", item, receipt_sha256: oldSha });
  note("the first approval is taken", yes.status === 200, said(yes));
  const again = send([["run.resumed", {}], ...seal(newSha)]);
  const after = await call("GET");
  note("the run seals again", again && after.body["receipt_sha256"] === newSha, said(after));
  const carried = (after.body["items"] as { decision: unknown }[] | undefined)?.[0];
  note("the old approval does not carry over", !!carried && carried.decision === null && after.body["all_fair"] === false, carried ? `decision now ${String(carried.decision)}` : "no item to read");
  const old = await call("POST", { decision: "fair", item, receipt_sha256: oldSha });
  note("an approval of the old receipt is refused", old.status === 409 && old.body["code"] === "receipt_changed", said(old));
  const blind = await call("POST", { decision: "fair", item });
  note("an approval that names no receipt is refused", blind.status === 409 && blind.body["code"] === "receipt_changed", said(blind));
}

export async function drillCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: DrillDeps): Promise<number> {
  const out = o.out ?? ((s: string) => void process.stdout.write(s)), err = o.err ?? ((s: string) => void process.stderr.write(s));
  if (rest.includes("--help") || rest.includes("-h")) { out(DRILL_USAGE); return 0; }
  if (rest.some((a, i) => a !== "--db" && rest[i - 1] !== "--db") || rest.at(-1) === "--db") { err(DRILL_USAGE); return 2; }
  // Asked of a person every time: there is no flag that answers for them.
  if (agentSeated(env)) { err("loki control drill: a person does this; an agent's session cannot\n"); return 1; }
  if (!(o.interactive ?? (!!process.stdin.isTTY && !!process.stdout.isTTY))) { err("loki control drill: it asks before it starts, so run it at a terminal\n"); return 1; }
  if (!isPgUrl(o.store) && !existsSync(o.store)) { err(`loki control drill: no Hub store at ${o.store}; run it on the computer of an installed Hub\n`); return 1; }

  const id = `drill-${randomBytes(6).toString("hex")}`;
  out(`This drill (${id}) will:
  create a private store in a new folder under ${tmpdir()}, with one throwaway queue item, two made-up workers and one throwaway run
  rehearse a lost worker and a stale approval there, with this install's code
  add one record of the result to the audit log of ${storeLabel(o.store)}
  remove the private store
It does not touch your queue, your workers, your runs, your settings or any code host. No worker can see the throwaway work.
`);
  const ask = o.ask ?? (async (question: string): Promise<string> => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return await rl.question(question); } finally { rl.close(); }
  });
  if ((await ask(`Type ${WORD} to start: `)).trim() !== WORD) { out("Nothing was done.\n"); return 1; }

  let hub: Database | undefined;
  try {
    // Opened first and without migrating: a drill that could not be recorded is not run.
    openCurrentReadOnly(o.store).close(); // nothing is written to a store a newer Loki changed
    hub = isPgUrl(o.store) ? (new PgDatabase(o.store.trim()) as unknown as Database) : new Database(o.store, { readwrite: true });
    if (!isPgUrl(o.store)) hub.exec("PRAGMA busy_timeout = 5000;"); // the running Hub may hold the write lock
    hub.query("select id from actions limit 1").get();
  } catch (e) {
    hub?.close();
    err(`loki control drill: nothing was done; the Hub's audit log cannot be opened: ${(e as Error).message.split("\n")[0]}\n`);
    return 1;
  }

  const steps: DrillStep[] = [];
  const noter = (drill: DrillStep["drill"]) => (step: string, held: boolean, saw: string): void => {
    steps.push({ drill, step, held, saw });
    out(`  ${held ? "held    " : "NOT HELD"}  ${drill}: ${step} (${saw})\n`);
  };
  const dir = mkdtempSync(join(tmpdir(), "loki-drill-"));
  try {
    for (const [drill, run] of [["lost worker", (d: ReturnType<typeof openDb>) => lostWorker(d.sqlite, noter("lost worker"))],
      ["stale approval", (d: ReturnType<typeof openDb>) => staleApproval(d.db, noter("stale approval"))]] as const) {
      let own: ReturnType<typeof openDb> | undefined;
      try {
        own = openDb(join(dir, `${drill.replace(" ", "-")}.db`));
        await run(own);
      } catch (e) {
        noter(drill)("the drill ran to its end", false, (e as Error).message.split("\n")[0]!);
      } finally { own?.sqlite.close(); }
    }
    const missed = steps.filter((s) => !s.held);
    try {
      recordAction(hub, { actor: `cli:${hubOwner(env)}`, kind: "drill.run", target: id, result: missed.length ? "failed" : "ok",
        detail: JSON.stringify({ store: "private", steps: steps.length, not_held: missed.map((s) => `${s.drill}: ${s.step} (${s.saw})`) }) });
    } catch (e) {
      err(`loki control drill: the drill ran but was not recorded: ${(e as Error).message.split("\n")[0]}\n`);
      return 1;
    }
    out(`${missed.length ? `${missed.length} of ${steps.length} steps did not hold` : `All ${steps.length} steps held`}. Recorded in the audit log as drill.run ${id}.
This shows how this version behaves on a store of its own. It says nothing about the health of your running workers.
`);
    return missed.length ? 1 : 0;
  } finally {
    hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
