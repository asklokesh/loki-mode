// What a run did outside this machine: its acts (comments, labels, replies, merges, deploys, pushes), its newest checkpoint and the box it ran in.
// New file: no route owns the run page's "outside" data. Read only. Nothing is guessed: a part with no record is null, and the acts come from the run's own
// action ledger when its repository is on this machine, else from the act.intent and act.result events the Hub holds.
import { existsSync } from "node:fs";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { actionsOf, type ActionView } from "../../../../../loki-ts/src/engine10/acts.ts";
import { ACTS, ledgerFile, readLedger, type ActKind, type LedgerRow } from "../../../../../loki-ts/src/engine10/publisher.ts";
import { probesLine, type ProbeReport } from "../../../../../loki-ts/src/runner/box/probes.ts";
import { checkpointLine, type CheckpointRow } from "../../../../../loki-ts/src/runner/ckpt/types.ts";
import { events, runs } from "../../db/schema.ts";
import { currentActor } from "../actor.ts";
import { runInOrg } from "../auth.ts";
import type { RouteCtx } from "./index.ts";
import { repoDirsOf } from "./workspace.ts";
import { runFolderOf } from "../repos.ts";
import { runDirFor } from "../diffstat.ts";
import { join } from "node:path";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
type ProbeRow = { name: string; result: "closed" | "open" | "not_run" };
export interface RunOutside {
  actions: ActionView[];
  unknown: number;
  source: "run folder" | "events" | "none";
  checkpoint: { n: number; commit: string; at: string; stored_at: string | null; store: string | null; held: string | null; plain: string } | null;
  box: { driver: string; isolation: string | null; state: "running" | "ended"; created_at: string; ended_at: string | null; end_time: string | null; probes: ProbeRow[]; plain: string } | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const heldOut = (c: Context, source: string, run: string): Response | null => {
    const a = currentActor();
    if (a && a.kind !== "owner" && !runInOrg(db, source, run, a, false)) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    return null;
  };

  app.get("/v1/runs/:source/:run/outside", (c) => {
    const source = c.req.param("source") ?? "", run = c.req.param("run") ?? "";
    if (!ID.test(source) || !ID.test(run) || source.includes("..") || run.includes("..")) return c.json({ error: "bad run id", code: "bad_id" }, 400);
    const out = heldOut(c, source, run);
    if (out) return out;
    const rows = db.select({ type: events.type, ts: events.ts, data: events.data }).from(events)
      .where(and(eq(events.sourceId, source), eq(events.runId, run), inArray(events.type, ["act.intent", "act.result", "checkpoint.saved", "checkpoint.held", "box.created", "box.probed", "box.ended"]))).orderBy(asc(events.seq)).all();
    let dir: string | undefined;
    try {
      const own = runFolderOf(db, source, run) ?? undefined;
      const repo = db.select({ r: runs.originRepo }).from(runs).where(and(eq(runs.sourceId, source), eq(runs.runId, run))).get()?.r;
      dir = own ?? (repo ? repoDirsOf(db, repo)[0] : undefined);
    } catch { dir = undefined; }

    let actions: ActionView[] = [], from: RunOutside["source"] = "none";
    const folder = runDirFor(db, source, run)?.runDir ?? (dir ? join(dir, ".loki", "runs", run) : null);
    if (folder && existsSync(ledgerFile(folder))) { actions = actionsOf(readLedger(folder)); from = "run folder"; }
    else {
      const led: LedgerRow[] = [];
      for (const r of rows) {
        if (r.type !== "act.intent" && r.type !== "act.result") continue;
        const d = (r.data ?? {}) as Record<string, unknown>, key = str(d["key"]), act = str(d["act"]);
        if (!key || !act) continue;
        const o = d["outcome"];
        led.push({ v: 1, key, act, kind: ((ACTS as Record<string, ActKind>)[act] ?? "cannot_undo"), step: r.type === "act.intent" ? "intent" : "result", run, target: str(d["target"]) ?? "", at: r.ts, ...(o === "done" || o === "not_done" || o === "unknown" ? { outcome: o } : {}) });
      }
      if (led.length) { actions = actionsOf(led); from = "events"; }
    }

    const now = new Date();
    let checkpoint: RunOutside["checkpoint"] = null;
    const kept: CheckpointRow[] = [];
    for (const r of rows) {
      if (r.type !== "checkpoint.saved" && r.type !== "checkpoint.held") continue;
      const d = (r.data ?? {}) as Record<string, unknown>;
      const row: CheckpointRow = { v: 1 as const, run, attempt: str(d["attempt"]) ?? "0", n: Number(d["n"]) || 0, commit: str(d["commit"]) ?? "", bytes: Number(d["bytes"]) || 0, at: str(d["at"]) ?? r.ts, local: "", stored_at: str(d["stored_at"]), store: str(d["store"]), held: str(d["held"]) };
      kept.push(row);
      checkpoint = { n: row.n, commit: row.commit, at: row.at, stored_at: row.stored_at, store: row.store, held: row.held, plain: checkpointLine(kept, now, null) };
    }
    let box: RunOutside["box"] = null, probedAt = "";
    for (const r of rows) {
      const d = (r.data ?? {}) as Record<string, unknown>;
      if (r.type === "box.created") probedAt = "";
      if (r.type === "box.created") box = { driver: str(d["driver"]) ?? "unknown", isolation: str(d["isolation"]), state: "running", created_at: r.ts, ended_at: null, end_time: str(d["end_time"]), probes: [], plain: "" };
      else if (box && r.type === "box.probed" && Array.isArray(d["probes"])) {
        probedAt = str(d["at"]) ?? r.ts;
        box.probes = (d["probes"] as Record<string, unknown>[]).map((p) => ({ name: String(p["name"] ?? ""), result: p["result"] === "closed" || p["result"] === "open" ? p["result"] : "not_run" }));
      }
      else if (box && r.type === "box.ended") { box.state = "ended"; box.ended_at = r.ts; }
    }
    if (box) box.plain = `Ran in a ${box.driver} box${box.isolation ? ` with ${box.isolation} isolation` : ""}.${box.probes.length ? ` ${probesLine({ at: probedAt, ms: 0, probes: box.probes as ProbeReport["probes"] })}.` : ""}`;

    const answer: RunOutside = { actions, unknown: actions.filter((a) => a.state === "unknown").length, source: from, checkpoint, box };
    return c.json(answer);
  });
}
