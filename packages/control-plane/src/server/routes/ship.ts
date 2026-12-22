// GET /v1/ship/history and GET /v1/ship/scorecard: what was deployed where, with every check and rollback, and the scorecard, for each repository on this
// machine. New file: no route owned the ship record (loki-ts/src/ship/ledger.ts). Read only and loopback only, as the other routes that read this
// machine's folders. POST /v1/ship/accept, /rollback, /yes and /program answer a held deploy by running the same `loki deploy` command the terminal
// runs, so the page and the terminal write the same ledger line and say the same sentence; nothing here deploys or names a secret.
import { userInfo } from "node:os";
import type { Context } from "hono";
import { personOf } from "../../../../../loki-ts/src/ship/ledger.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { audit } from "../audit.ts";
import { runCollect } from "../spawn.ts";
import { originOk } from "./start.ts";
import { scorecard } from "../../../../../loki-ts/src/metrics/scorecard.ts";
import { deployEnds, readShip, settled, standings } from "../../../../../loki-ts/src/ship/ledger.ts";
import { recordDir, recordsHere, registeredCheckouts, repoId } from "../../../../../loki-ts/src/util/repo_record.ts";
import type { ShipRecord } from "../montrics_facts.ts";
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

/** What the ship records of this machine say was put where, for the counts of Montrics. A repository nothing was ever put anywhere from has no record; one
 *  whose folder is gone still counts, because what was put there was put there. */
export const shipRecords = (): ShipRecord[] => recordsHere().flatMap(({ key, dir }) => {
  const lines = readShip(dir);
  return lines.length ? [{ repo: key.startsWith("local/") ? null : key.slice(key.indexOf("/") + 1), ends: deployEnds(lines) }] : [];
});

const TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENVIRONMENTS = ["production", "staging", "preview"] as const;
const PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NAME = /^[^\s-][^\u0000-\u001f\u007f]{0,99}$/;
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
  // accept, rollback and program answer on ctx.act (this machine's owner); yes answers on ctx.app under runs:write, so a runner can record a named approver's yes
  // said in chat. Every kind runs the same `loki deploy` command in the repository's folder and says its sentence.
  const decide = (kind: "accept" | "rollback" | "yes" | "program"): void => {
    const where = kind === "yes" ? ctx.app : ctx.act;
    where.post(`/v1/ship/${kind}`, async (c) => {
      const refuse = (status: 400 | 403 | 404 | 409, body: Record<string, unknown>, detail: string, target?: string): Response => { audit(ctx.db, { kind: `ship.${kind}`, target, result: "refused", detail }); return c.json(body, status); };
      if (kind !== "yes" && !ctx.local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
      if (!originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
      if (kind === "yes" && isAgentActor(currentActor())) return refuse(403, { error: "An agent cannot say yes for a person.", code: "agent_refused" }, "agent credential");
      let b: Record<string, unknown> = {};
      try { b = JSON.parse(await c.req.text()) as Record<string, unknown>; } catch { return c.json({ error: "invalid JSON" }, 400); }
      const text = (k: string): string => (typeof b[k] === "string" ? clean(b[k] as string) : "");
      const repo = typeof b["repo"] === "string" ? b["repo"] : "", target = typeof b["target"] === "string" ? b["target"] : "", environment = typeof b["environment"] === "string" ? b["environment"] : "";
      const reason = text("reason"), program = text("program"), by = text("by"), via = text("via"), commit = text("commit");
      const name = `${repo} ${program ? `${program} ` : ""}${target} ${environment}`;
      if (!repo || !TARGET.test(target) || !(ENVIRONMENTS as readonly string[]).includes(environment)) return refuse(400, { error: "Name the repository, the target and the environment." }, "bad body", name);
      const rollback = kind === "rollback" || (kind === "program" && b["rollback"] === true);
      if (kind === "accept" || rollback) {
        if (reason.length < 1 || reason.length > 300) return refuse(400, { error: "Give a reason of 1 to 300 characters." }, "bad reason", name);
        if (reason.startsWith("-")) return refuse(400, { error: "The reason must not start with a dash." }, "bad reason", name);
        if (rollback && environment === "production" && b["confirm"] !== environment) return refuse(400, { error: "Type the environment name to roll back production." }, "production not confirmed", name);
      }
      if (kind === "program" && !PROGRAM.test(program)) return refuse(400, { error: "Name the program." }, "bad program", name);
      if (kind === "yes") {
        if (!NAME.test(by) || !NAME.test(via)) return refuse(400, { error: "Say who says yes (by) and where it was said (via)." }, "bad by or via", name);
        if (commit && !/^[0-9a-f]{7,40}$/i.test(commit)) return refuse(400, { error: "The commit is 7 to 40 hex characters." }, "bad commit", name);
      }
      const caller = currentActor(), named = repositories(ctx.repoDir, repo);
      if (kind === "yes") {
        // Only the owner's own credential, which the entry from chat holds, may pass on another person's yes (as routes/decisions.ts does). Anyone else who
        // signed in says yes as themselves, for a repository of their own organisation; a service says it for nobody.
        if (caller && caller.kind !== "owner") {
          if (caller.kind !== "user" || !caller.userId) return refuse(403, { error: "A service cannot say yes for a person.", code: "agent_refused" }, "service credential", name);
          if (by !== caller.userId) return refuse(403, { error: `You are signed in as ${caller.userId}, so you can say yes only under that name.`, code: "not_you" }, "another person's name", name);
          for (let i = named.length - 1; i >= 0; i--) if (tenantOf(ctx.db, named[i]!.key.split("/").slice(1).join("/")) !== caller.orgId) named.splice(i, 1);
        }
      }
      // the whole name, or a shorter one that only one repository here has: a deploy is never decided for a repository somebody did not mean
      const exact = named.find((r) => r.key === repo);
      if (!exact && named.length > 1) return refuse(409, { error: `More than one repository on this machine is called ${repo}. Name it in full: ${named.map((r) => r.key).join(", ")}.`, code: "repo_ambiguous" }, "more than one repository", name);
      const folder = (exact ?? named[0])?.dir;
      if (!folder) return refuse(404, { error: "This repository is not on this machine, so the Hub cannot reach it.", code: "repo_not_local" }, "repo not local", name);
      const actor = actorLabel(), who = kind === "yes" ? by : personOf(actor).startsWith("error:") ? userInfo().username : actor;
      const base = [ctx.startBin ?? "loki", "deploy"];
      const argv = kind === "program" ? [...base, "program", program, "--target", target, "--environment", environment, "--by", who, ...(rollback ? ["--rollback", "--reason", reason] : []), "--json"]
        : kind === "yes" ? [...base, "yes", "--target", target, "--environment", environment, "--by", who, "--via", via, ...(commit ? ["--commit", commit] : [])]
        : [...base, kind, "--target", target, "--environment", environment, "--by", who, "--reason", reason];
      const shown = kind === "yes" ? `loki deploy yes --target ${target} --environment ${environment} --by "${who}" --via "${via}"` : kind === "program" ? `loki deploy program ${program} --target ${target} --environment ${environment} --by "${who}"${rollback ? ' --rollback --reason "<why>"' : ""}` : `loki deploy ${kind} --target ${target} --environment ${environment} --by "${who}" --reason "<why>"`;
      const ran = await runCollect(argv, folder);
      if (kind === "program") {
        let move: unknown = null;
        try { move = JSON.parse(ran.stdout); } catch { /* no JSON: the sentence below says why */ }
        const ok = ran.exit === 0 && move !== null, m = move as { refused?: string[]; moved?: { step: string; end: string }[] } | null;
        // the command's own answer first: which step refused, or how each step ended; its stderr only when it gave none
        const why = m?.refused?.length ? m.refused.join("; ") : m?.moved?.length ? `The change did not go through: ${m.moved.map((x) => `${x.step} ${x.end}`).join(", ")}.` : "", said = why ? { ok, say: why } : deploySay(ran);
        audit(ctx.db, { kind: `ship.${kind}`, target: name, result: ok ? "ok" : "refused", detail: `by ${who}; ${ok ? "moved" : said.say}`.slice(0, 500) });
        return ok ? c.json({ ok: true, move }) : c.json({ error: said.say, ...(move ? { move } : {}), command: shown }, 409);
      }
      const said = deploySay(ran);
      audit(ctx.db, { kind: `ship.${kind}`, target: name, result: said.ok ? "ok" : "refused", detail: `by ${who}${via ? ` via ${via}` : ""}; ${said.say}`.slice(0, 500) });
      if (said.ok) return c.json({ ok: true, say: said.say });
      if (kind === "yes" && /not a named approver/i.test(said.say)) return c.json({ error: said.say, code: "not_an_approver" }, 403);
      return c.json({ error: said.say, command: shown }, 409);
    });
  };
  decide("accept");
  decide("rollback");
  decide("yes");
  decide("program");
  const asked = (c: Context): string | null => c.req.query("repo") || null;
  ctx.act.get("/v1/ship/history", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "only this machine may read its own ship record" }, 403);
    const repos = repositories(ctx.repoDir, asked(c)).map(({ key }) => {
      const lines = readShip(recordDir(key));
      // a change across repositories is not a move of one build, so it has a list of its own: read as one, it would show an empty label and a wrong sentence
      const all = settled(lines), programs = all.filter((l) => l.kind === "program");
      return { repo: key, environments: standings(lines), history: all.filter((l) => l.kind !== "program"), programs };
    });
    return c.json({ repos: repos.filter((r) => r.history.length + r.programs.length > 0) });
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
