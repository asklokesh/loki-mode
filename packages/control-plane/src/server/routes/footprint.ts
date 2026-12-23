// GET /v1/footprints: which queued pieces wait behind which, and on what files. New file: the one read of the footprints table; queue.ts writes it.
import { meets, type Footprint } from "../../../../../loki-ts/src/ship/footprint.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { currentActor } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { normRepo } from "./queue.ts";
import { switchOn } from "./switches.ts";

type Item = { id: string; repo: string; ref: string; request: string; state: string };

const titleOf = (q: Item): string => {
  let text = q.ref;
  try {
    const brief = (JSON.parse(q.request) as { brief?: unknown } | null)?.brief;
    if (typeof brief === "string") text = brief;
  } catch { /* the ref names the item */ }
  return redactSecrets(text.split("\n")[0]!).slice(0, 120);
};

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sqlite = db.$client;
  app.get("/v1/footprints", (c) => {
    const a = currentActor(), owner = ownerOrg(db) ?? "";
    const org = a && a.kind !== "owner" ? a.orgId : owner;
    const held = a && a.kind !== "owner" ? a.repos : null;
    const asked = c.req.query("repo"), repo = asked ? normRepo(asked) : null;
    const on = switchOn(sqlite, org, "footprint");
    if (!on) return c.json({ rows: [], on, say: "Side by side building is off. An administrator of your organisation can turn it on in Settings." });
    const prints = new Map((sqlite.query("select item_id, files from footprints where org_id = ?").all(org) as { item_id: string; files: string }[]).flatMap((r): [string, Footprint][] => {
      try { return [[r.item_id, { files: (JSON.parse(r.files) as unknown[]).map(String) }]]; } catch { return []; }
    }));
    const items = (sqlite.query("select id, repo, ref, request, state from queue_items where state in ('queued', 'leased') and repo is not null order by priority desc, created_at").all() as Item[])
      .filter((q) => prints.has(q.id) && (!repo || q.repo === repo) && (held?.includes(q.repo) ?? true));
    const rows = items.filter((q) => q.state === "queued").map((q) => {
      const fp = prints.get(q.id)!;
      const hit = items.filter((l) => l.state === "leased" && l.repo === q.repo).map((l) => ({ behind: l.id, title: titleOf(l), shared: meets(fp, prints.get(l.id)!) })).find((h) => h.shared.length);
      return { item: q.id, repo: q.repo, title: titleOf(q), behind: hit?.behind ?? null, behind_title: hit?.title ?? null, shared: hit?.shared ?? [], files: fp.files };
    });
    const n = rows.filter((r) => r.behind).length;
    const say = org !== owner ? "Planned files are read only for the organisation that owns this Hub."
      : n === 0 ? "Nothing is waiting on the same files." : `${n} piece${n === 1 ? " waits" : "s wait"} behind work on the same files.`;
    return c.json({ rows, on, say });
  });
}
