// GET /v1/ship/history and GET /v1/ship/scorecard: what was deployed where, with every check and rollback, and the scorecard, for each repository on this
// machine. New file: no route owned the ship record (loki-ts/src/ship/ledger.ts). Read only and loopback only, as the other routes that read this
// machine's folders; nothing here deploys, answers a hold or names a secret.
import type { Context } from "hono";
import { scorecard } from "../../../../../loki-ts/src/metrics/scorecard.ts";
import { readShip, settled, standings } from "../../../../../loki-ts/src/ship/ledger.ts";
import { recordDir, registeredCheckouts, repoId } from "../../../../../loki-ts/src/util/repo_record.ts";
import type { RouteCtx } from "./index.ts";

/** One folder for each repository this machine has a record of. */
export function repositories(repoDir: string, want: string | null): { key: string; dir: string }[] {
  const out = new Map<string, string>();
  for (const dir of [repoDir, ...registeredCheckouts()]) {
    try {
      const key = repoId(dir).key;
      if (!out.has(key)) out.set(key, dir);
    } catch {
      // not a repository any more
    }
  }
  return [...out].map(([key, dir]) => ({ key, dir })).filter((r) => want === null || r.key === want || r.key.endsWith(`/${want}`)).sort((a, b) => a.key.localeCompare(b.key));
}

export function mount(ctx: RouteCtx): void {
  const asked = (c: Context): string | null => c.req.query("repo") || null;
  ctx.act.get("/v1/ship/history", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "only this machine may read its own ship record" }, 403);
    const repos = repositories(ctx.repoDir, asked(c)).map(({ key }) => {
      const lines = readShip(recordDir(key));
      return { repo: key, environments: standings(lines), history: settled(lines) };
    });
    return c.json({ repos: repos.filter((r) => r.history.length > 0) });
  });
  ctx.act.get("/v1/ship/scorecard", async (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "only this machine may read its own ship record" }, 403);
    const cards = [];
    for (const { dir } of repositories(ctx.repoDir, asked(c))) {
      const card = await scorecard(dir);
      if (card) cards.push({ ...card, rows: undefined });
    }
    return c.json({ cards });
  });
}
