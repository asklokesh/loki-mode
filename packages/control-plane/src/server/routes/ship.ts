// GET /v1/ship/history and GET /v1/ship/scorecard: what was deployed where, with every check and rollback, and the scorecard, for each repository on this
// machine. New file: no route owned the ship record (loki-ts/src/ship/ledger.ts). Read only and loopback only, as the other routes that read this
// machine's folders. POST /v1/ship/accept and POST /v1/ship/rollback (13.5.0) answer a held deploy by running the same `loki deploy` command the terminal
// runs, so the page and the terminal write the same ledger line and say the same sentence; nothing here deploys or names a secret.
import { userInfo } from "node:os";
import type { Context } from "hono";
import { personOf } from "../../../../../loki-ts/src/ship/ledger.ts";
import { actorLabel } from "../actor.ts";
import { audit } from "../audit.ts";
import { runCollect } from "../spawn.ts";
import { originOk } from "./start.ts";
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

const TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENVIRONMENTS = ["production", "staging", "preview"] as const;
const clean = (t: string): string => t.replace(/[\u0000-\u001f\u007f]/g, " ").trim();

/** What `loki deploy accept|rollback` printed, as one sentence for the page: its lines but the signed statement. A refusal prints "Not done: X." and
 *  one "  - reason" line for each reason on stderr: the reasons are the answer. */
export function deploySay(r: { exit: number | null; stdout: string; stderr: string }): { ok: boolean; say: string } {
  const lines = (t: string): string[] => t.split("\n").map((l) => l.trim()).filter(Boolean);
  if (r.exit === 0) return { ok: true, say: lines(r.stdout).filter((l) => !l.startsWith("statement:")).join(" ") };
  const err = lines(r.stderr), reasons = err.filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  const say = (reasons.length ? reasons.join(" ") : err.join(" ")) || lines(r.stdout).filter((l) => !l.startsWith("statement:")).join(" ") || "The command did not finish.";
  return { ok: false, say };
}

export function mount(ctx: RouteCtx): void {
  const decide = (kind: "accept" | "rollback"): void => {
    ctx.act.post(`/v1/ship/${kind}`, async (c) => {
      const refuse = (status: 400 | 403 | 404 | 409, body: Record<string, unknown>, detail: string, target?: string): Response => { audit(ctx.db, { kind: `ship.${kind}`, target, result: "refused", detail }); return c.json(body, status); };
      if (!ctx.local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
      if (!originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
      let b: Record<string, unknown> = {};
      try { b = JSON.parse(await c.req.text()) as Record<string, unknown>; } catch { return c.json({ error: "invalid JSON" }, 400); }
      const repo = typeof b["repo"] === "string" ? b["repo"] : "", target = typeof b["target"] === "string" ? b["target"] : "", environment = typeof b["environment"] === "string" ? b["environment"] : "";
      const reason = typeof b["reason"] === "string" ? clean(b["reason"]) : "";
      const name = `${repo} ${target} ${environment}`;
      if (!repo || !TARGET.test(target) || !(ENVIRONMENTS as readonly string[]).includes(environment)) return refuse(400, { error: "Name the repository, the target and the environment." }, "bad body", name);
      if (reason.length < 1 || reason.length > 300) return refuse(400, { error: "Give a reason of 1 to 300 characters." }, "bad reason", name);
      if (reason.startsWith("-")) return refuse(400, { error: "The reason must not start with a dash." }, "bad reason", name);
      if (kind === "rollback" && environment === "production" && b["confirm"] !== environment) return refuse(400, { error: "Type the environment name to roll back production." }, "production not confirmed", name);
      // the whole name, or a shorter one that only one repository here has: a deploy is never decided for a repository somebody did not mean
      const found = repositories(ctx.repoDir, repo), exact = found.find((r) => r.key === repo);
      if (!exact && found.length > 1) return refuse(409, { error: `More than one repository on this machine is called ${repo}. Name it in full: ${found.map((r) => r.key).join(", ")}.`, code: "repo_ambiguous" }, "more than one repository", name);
      const folder = (exact ?? found[0])?.dir;
      if (!folder) return refuse(404, { error: "This repository is not on this machine, so the Hub cannot reach it.", code: "repo_not_local" }, "repo not local", name);
      const actor = actorLabel(), by = personOf(actor).startsWith("error:") ? userInfo().username : actor;
      const argv = [ctx.startBin ?? "loki", "deploy", kind, "--target", target, "--environment", environment, "--by", by, "--reason", reason];
      const shown = `loki deploy ${kind} --target ${target} --environment ${environment} --by "${by}" --reason "<why>"`;
      const said = deploySay(await runCollect(argv, folder));
      audit(ctx.db, { kind: `ship.${kind}`, target: name, result: said.ok ? "ok" : "refused", detail: `by ${by}; ${said.say}`.slice(0, 500) });
      return said.ok ? c.json({ ok: true, say: said.say }) : c.json({ error: said.say, command: shown }, 409);
    });
  };
  decide("accept");
  decide("rollback");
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
