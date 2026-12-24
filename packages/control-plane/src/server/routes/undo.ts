// POST /v1/runs/:source/:run/undo: what undoing a run's change would do (loki undo <run> --plan --json), and, only on a machine that turned it on
// (LOKI_UNDO=1 in the Hub's environment), doing it (loki undo <run> --yes). New file: no route owned undoing a change. It runs the same command the
// terminal runs, in the run's own folder, so both say the same thing; nothing here edits git itself.
import { takesBack } from "../../../../../loki-ts/src/commands/undo_apply.ts";
import { audit } from "../audit.ts";
import { commandFailed } from "../error_words.ts";
import { runFolderOf } from "../repos.ts";
import { runCollect } from "../spawn.ts";
import { originOk } from "./start.ts";
import type { RouteCtx } from "./index.ts";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export interface UndoPlanView { files: number | null; lines: string[]; can_apply: boolean; why_not: string | null; command: string }
const OFF = "Undo from the Hub is off on this machine.";

/** The words of a refusal: the command's own lines on stderr, without its "loki undo:" prefix. */
const sayOf = (stderr: string, stdout: string): string => (stderr.split("\n").map((l) => l.trim()).filter(Boolean).join(" ").replace(/^loki undo:\s*/, "") || stdout.trim() || "The command did not finish.").slice(0, 600);

export function mount(ctx: RouteCtx): void {
  ctx.act.post("/v1/runs/:source/:run/undo", async (c) => {
    if (!ctx.local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
    if (!originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
    const source = c.req.param("source"), run = c.req.param("run"), target = `${source}/${run}`;
    if (!ID.test(source) || !ID.test(run) || source.includes("..") || run.includes("..")) return c.json({ error: "invalid run id", code: "invalid_run_id" }, 400);
    let apply = false;
    try { apply = (JSON.parse((await c.req.text()) || "{}") as { apply?: unknown }).apply === true; } catch { return c.json({ error: "invalid JSON" }, 400); }
    const folder = runFolderOf(ctx.db, source, run);
    if (!folder) return c.json({ error: "The work of this run is gone from this computer, so there is nothing here to undo.", code: "repo_not_local" }, 404);
    const bin = ctx.startBin ?? "loki", command = `LOKI_UNDO=1 loki undo ${run}`, on = process.env["LOKI_UNDO"] === "1";
    if (apply) {
      if (!on) { audit(ctx.db, { kind: "run.undo", target, result: "refused", detail: "LOKI_UNDO is not 1" }); return c.json({ error: OFF, command }, 409); }
      const r = await runCollect([bin, "undo", run, "--yes"], folder);
      const say = r.exit === 0 ? (r.stdout.trim().split("\n").filter(Boolean).pop() ?? "Undone.") : sayOf(r.stderr, r.stdout);
      audit(ctx.db, { kind: "run.undo", target, result: r.exit === 0 ? "ok" : "refused", detail: say.slice(0, 500) });
      return r.exit === 0 ? c.json({ ok: true, say }) : c.json({ ...commandFailed(`${r.stdout}\n${r.stderr}`, "The change was not undone. Read what the command said, then try again.", say), command }, 409);
    }
    const r = await runCollect([bin, "undo", run, "--plan", "--json"], folder);
    if (r.exit !== 0) return c.json({ ...commandFailed(`${r.stdout}\n${r.stderr}`, "Loki could not work out what undoing this would do. Read what the command said, then try again.", sayOf(r.stderr, r.stdout)), command }, 409);
    let p: { actions?: unknown; warnings?: unknown; diffstat?: unknown };
    try { p = JSON.parse(r.stdout) as typeof p; } catch { return c.json({ error: "The plan could not be read.", command }, 409); }
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    const lines = [...list(p.actions), ...list(p.warnings)];
    const stat = typeof p.diffstat === "string" ? /(\d+) files? changed/.exec(p.diffstat) : null;
    const why = !takesBack(p) ? "There is nothing to undo for this run." : on ? null : OFF;
    const plan: UndoPlanView = { files: stat ? Number(stat[1]) : null, lines, can_apply: why === null, why_not: why, command };
    return c.json({ plan });
  });
}
