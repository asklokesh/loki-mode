// CP-02 backfill: ship every run of a repo, those that worked in a worktree of their own included, through the same shipRun path as the live hook.
import { basename, join } from "node:path";
import { loadDeliverySettings } from "../../../../loki-ts/src/integrations/delivery.ts";
import { runDirsIn, worktreeRuns } from "../../../../loki-ts/src/util/repo_record.ts";
import { backoffMs, hasSpool, shipEnabled, runSource, shipRun, type ShipResult } from "./ship.ts";

export interface BackfillOpts {
  repoDir: string;
  env?: NodeJS.ProcessEnv;
  attempts?: number; // per run, with backoff between
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}

export async function backfill(o: BackfillOpts): Promise<{ runs: number; sent: number; failed: string[] }> {
  const env = o.env ?? process.env;
  const url = shipEnabled(env);
  if (!url) return { runs: 0, sent: 0, failed: [] };
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = o.attempts ?? 3;
  // C2: the delivery change stream (deploy.recorded), shipped only while the delivery settings file is present and valid (S1)
  const delivery = join(o.repoDir, ".loki", "delivery"), shipDelivery = loadDeliverySettings(env).settings !== null && hasSpool(delivery);
  const found = [
    ...runDirsIn(join(o.repoDir, ".loki", "runs")).map((dir) => ({ dir, source: runSource(dir, o.repoDir), name: basename(dir) })),
    ...worktreeRuns(o.repoDir, env).map((r) => ({ dir: r.dir, source: r.source, name: basename(r.dir) })),
    ...(shipDelivery ? [{ dir: delivery, source: runSource(delivery, o.repoDir), name: "delivery" }] : []),
  ];
  let runs = 0, sent = 0;
  const failed: string[] = [];
  for (const { dir: runDir, source, name } of found) {
    if (!hasSpool(runDir)) continue;
    runs++;
    let res: ShipResult = { ok: false, sent: 0, acked_seq: -1, pending: 0 };
    for (let a = 1; a <= attempts; a++) {
      res = await shipRun({ runDir, url, source, token: env.LOKI_CONTROL_TOKEN, fetchImpl: o.fetchImpl });
      sent += res.sent;
      if (res.ok) break;
      if (a < attempts) await sleep(backoffMs(a));
    }
    if (!res.ok) failed.push(name);
  }
  return { runs, sent, failed };
}
