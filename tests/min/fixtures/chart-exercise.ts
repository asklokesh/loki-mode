import "./home-guard.ts";
// A real Hub (createApp with its queue on, a token, a database file) for the chart exercise legs of tests/min/docker-and-zip-sources.sh. The cluster
// around it is a stand-in (fake kubectl and helm in the test), so what this shows is that deploy/helm/exercise.sh asks a real Hub the right things.
// It also plays the one worker pod that takes work: items of acme/shop are leased, "built" (a run with a sealed receipt is shipped) and completed.
// Usage: bun chart-exercise.ts <repo root> <scratch dir>    prints "port N"; runs until it is stopped.
import { join } from "node:path";

const ROOT = process.argv[2]!;
const SCRATCH = process.argv[3]!;
const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
const start = (file: string) => createApp({ dbPath: join(SCRATCH, file), repoDir: SCRATCH, loopbackOnly: false, token: "exercise-token", queue: true });
let hub = start("control.db");
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req: Request, s: unknown) => {
    if (new URL(req.url).pathname !== "/forget") return hub.app.fetch(req, s);
    hub = start("another.db"); // the Hub of a cluster that lost its volume
    return new Response("ok");
  },
});
const url = `http://127.0.0.1:${server.port}`;
const post = async (path: string, body: unknown): Promise<Record<string, any>> => (await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer exercise-token" }, body: JSON.stringify(body) })).json() as Promise<Record<string, any>>;
const event = (seq: number, type: string, data: Record<string, unknown>): Record<string, unknown> => ({ v: 1, seq, ts: `2026-01-02T00:00:0${seq}Z`, run: "built-in-a-pod", type, stage: null, data });
setInterval(async () => {
  const got = await post("/v1/queue/lease", { owner: "worker-pod", repo: "acme/shop" });
  if (!got["item"]) return;
  await post("/v1/ingest", { source: "pod", run_id: "built-in-a-pod", events: [event(0, "run.started", { provider: "claude" }), event(1, "receipt.sealed", { receipt_sha256: "ab".repeat(32), signed: true, verdict: "VERIFIED" }), event(2, "run.completed", { verdict: "VERIFIED" })] });
  await post(`/v1/queue/items/${got["item"].id}/complete`, { lease_token: got["lease_token"], result: { rc: 0 } });
}, 200);
process.stdout.write(`port ${server.port}\n`);
