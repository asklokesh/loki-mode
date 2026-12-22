// GET /v1/transforms (#1024): every move of an old system on this machine (loki modernize, loki-ts/src/transform/), each slice with the tests recorded from
// the old code, whether its new code is proven equal, and which side each target runs. New file: no route read a transformation's log. Read only and
// loopback only, as the other routes that read this machine's folders; nothing here captures, proves or cuts over.
import { existsSync, readdirSync } from "node:fs";
import { isTransformId, readStatus, transformsDir, type SliceStatus } from "../../../../../loki-ts/src/transform/record.ts";
import type { RouteCtx } from "./index.ts";
import { checkoutsWith } from "./programs.ts";

/** The newest moves of one folder that are listed; an old folder can hold many dry runs. */
const MOVES_PER_FOLDER = 20;
/** What a page needs of a slice. The recorded tests stay where they are: some are held out from the session that writes the new code. */
const sliceView = (s: SliceStatus) => ({
  slice: s.slice,
  step: s.step,
  tests: s.captured?.tests ?? null,
  held_out: s.captured?.held_out.length ?? null,
  branch_pct: s.captured?.branch_pct ?? null,
  runtime: s.captured?.runtime ?? null,
  built: s.built && { run_id: s.built.run_id, verdict: s.built.verdict },
  proven: s.proven && { compared: s.proven.compared, commit: s.proven.commit },
  held: s.held,
  targets: Object.entries(s.targets).map(([target, t]) => ({ target, side: t.side, at: t.at, by: t.by })),
});

export function mount(ctx: RouteCtx): void {
  ctx.act.get("/v1/transforms", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "Moves are read from the folders on the machine that serves the Hub, so open the Hub there.", code: "loopback_only" }, 403);
    const moves = [];
    const unread: { repo: string; id: string }[] = [];
    for (const at of checkoutsWith(ctx.db, ctx.repoDir, "transform")) {
      const dir = transformsDir(at.dir);
      const ids = existsSync(dir) ? readdirSync(dir).filter(isTransformId).sort().reverse().slice(0, MOVES_PER_FOLDER) : [];
      for (const id of ids) {
        try {
          const t = readStatus(at.dir, id);
          if (t) moves.push({ id, repo: at.name, to: t.to, branch: t.branch, old_commit: t.old_commit, started_at: t.started_at, pr_url: t.pr, slices: t.slices.map(sliceView) });
        } catch {
          unread.push({ repo: at.name, id }); // a log that was cut off or edited is said, never left out in silence
        }
      }
    }
    moves.sort((a, b) => b.started_at.localeCompare(a.started_at));
    return c.json({ moves, unread });
  });
}
