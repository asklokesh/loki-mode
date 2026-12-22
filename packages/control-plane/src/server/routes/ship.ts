// GET /v1/ship/history: what was deployed where, with every check and rollback, for each repository on this machine; GET /v1/ship/plan: what a deploy would
// change, from `loki deploy plan --json`. New file: no route owned the ship record (loki-ts/src/ship/ledger.ts). Read only and loopback only, as the other routes that read this
// machine's folders. POST /v1/ship/accept, /rollback, /yes, /program and /to answer a held deploy by running the same `loki deploy` command the terminal
// runs, so the page and the terminal write the same ledger line and say the same sentence; nothing here deploys or names a secret. A change across
// repositories can take many minutes, so its command runs on its own (a Hub that restarts does not stop it): the click is answered at once, and
// GET /v1/ship/program/:id tells how it ended.
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename } from "node:path";
import type { Context } from "hono";
import { personOf } from "../../../../../loki-ts/src/ship/ledger.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { isAgentActor } from "../agent_actor.ts";
import { tenantOf } from "../../db/tenancy.ts";
import { audit } from "../audit.ts";
import { runCollect, spawnStart, StartRequests, type StartRequest } from "../spawn.ts";
import { originOk } from "./start.ts";
import { ownerHere } from "./work.ts";
import { digest } from "../../../../../loki-ts/src/ship/providers.ts";
import { listParts, MARK_WORDS } from "../../../../../loki-ts/src/util/parts.ts";
import type { NeedAction } from "./needs.ts";
import { alive, deployEnds, readShip, settled, standings, stepsNow } from "../../../../../loki-ts/src/ship/ledger.ts";
import { contractOf, stepWords } from "../../../../../loki-ts/src/knowledge/change_order.ts";
import { goesBackTo } from "../../../../../loki-ts/src/ship/environments.ts";
import { productionPolicy } from "../../../../../loki-ts/src/ship/targets.ts";
import type { Environment } from "../../../../../loki-ts/src/ship/ledger.ts";
import { recordDir, recordsHere, registeredCheckouts, repoId } from "../../../../../loki-ts/src/util/repo_record.ts";
import type { ShipRecord } from "../montrics_facts.ts";
import type { RouteCtx } from "./index.ts";
import { goalWords } from "./programs.ts";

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
/** What goes back where in one repository. Targets that cannot be read, or are not set up any more, go back to nothing. */
export function backToIn(dir: string, lines: ReturnType<typeof readShip>): (target: string, environment: Environment) => string | null {
  let targets: ReturnType<typeof productionPolicy>["targets"] = [];
  try { targets = productionPolicy(dir).targets; } catch { /* no policy that can be read */ }
  return (target, environment) => { const t = targets.find((x) => x.name === target); return t ? goesBackTo(lines, t, environment) : null; };
}
const PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NAME = /^[^\s-][^\u0000-\u001f\u007f]{0,99}$/;
const clean = (t: string): string => t.replace(/[\u0000-\u001f\u007f]/g, " ").trim();

/** Lines of a command as sentences after one another: each starts with a capital and ends with its own stop. */
const sentences = (lines: readonly string[]): string => lines.map((l) => l.replace(/[;,\s]+$/, "")).filter(Boolean).map((l) => `${l.charAt(0).toUpperCase()}${l.slice(1)}${/[.!?:]$/.test(l) ? "" : "."}`).join(" ");
/** What `loki deploy accept|rollback` printed, as one sentence for the page: its lines but the signed statement. A refusal prints "Not done: X." and
 *  one "  - reason" line for each reason on stderr: the reasons are the answer. */
export function deploySay(r: { exit: number | null; stdout: string; stderr: string }): { ok: boolean; say: string } {
  const lines = (t: string): string[] => t.split("\n").map((l) => l.trim()).filter(Boolean);
  if (r.exit === 0) return { ok: true, say: sentences(lines(r.stdout).filter((l) => !l.startsWith("statement:"))) };
  const err = lines(r.stderr), reasons = err.filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  const say = sentences(reasons.length ? reasons : err) || sentences(lines(r.stdout).filter((l) => !l.startsWith("statement:"))) || "The command did not finish.";
  return { ok: false, say };
}

type Moved = { ok: true; move: unknown } | { ok: false; error: string; move?: unknown; command: string };
/** The steps of a change in words: the home repository is "." in the record, which names nothing on a page. twice: it moves one repository in two steps, so
 *  past preview each step is moved by itself (ship/program_deploy.ts). */
export function stepNames(order: readonly string[], home: string): { titles: Record<string, string>; twice: boolean } {
  const repos = order.map((x) => contractOf(x) ?? x);
  return { titles: Object.fromEntries(order.map((x) => [x, stepWords(x, home).replace(" (this checkout)", "")])), twice: new Set(repos).size < repos.length };
}
/** How a program move ended, from what its command printed (its log): the JSON of the move, or the sentences it stopped with. */
export function moveEnd(r: Pick<StartRequest, "log" | "exit" | "signal" | "command" | "cwd">): Moved {
  let said = "";
  try { said = r.log ? readFileSync(r.log, "utf8").slice(-1_000_000) : ""; } catch { /* its output was not kept */ }
  type M = { ok?: boolean; order?: string[]; refused?: string[]; moved?: { step: string; end: string }[]; rolled_back?: { step: string; end: string }[]; waits?: string | null };
  let move: M | null = null;
  for (const l of said.split("\n").reverse()) {
    if (!l.startsWith("{")) continue;
    try { const j = JSON.parse(l) as M; if (Array.isArray(j.moved)) { move = j; break; } } catch { /* another line */ }
  }
  if (move?.ok === true && r.exit === 0) return { ok: true, move };
  const no = (error: string): Moved => ({ ok: false, error, ...(move ? { move } : {}), command: r.command });
  // the command's own answer first: which step refused, or how each step ended; its other lines only when it gave none
  if (move?.refused?.length) return no(move.refused.join("; "));
  const titles = stepNames(move?.order ?? [], basename(r.cwd)).titles, name = (step: string): string => titles[step] ?? step;
  const waits = move?.moved?.find((x) => x.step === move.waits), forward = !!move?.moved?.length, rows = forward ? move!.moved! : move?.rolled_back ?? [];
  if (waits) return no(`It waits at ${name(waits.step)}: ${waits.end === "held" ? "its new build is there, on hold" : "nobody knows whether its new build is there"}. The steps before it stay. ${waits.end === "held" ? "Accept that build, then" : "Look at it, then"} put the change live again to go on with the rest, or take the change back.`);
  if (rows.length) return no(`The change did not go through: ${rows.map((x) => `${name(x.step)} ${forward && x.end === "held" ? "did not pass, and its new build is not there" : x.end}`).join(", ")}.`);
  if (r.signal || typeof r.exit !== "number") return no("The move was stopped before it ended, so part of it may be there. Its card says how far it got.");
  return no(said.trim() ? deploySay({ exit: r.exit, stdout: "", stderr: said }).say : `The command ended with code ${r.exit} and its answer was not kept.`);
}

/** One plan of `loki deploy plan --json`, with what is known of how its provider was tried (providers/conformance/deploy). */
export interface PlanView { target: string; environment: string; provider: string; commit: string; keys_from: string; ok: boolean; changes: string[]; note: string; unsupported?: true; /** what is missing before this build can go there, one sentence each */ blocked: string[]; /** the step a person can take now: put it in that environment first, or say yes to this build */ next: "preview" | "staging" | "yes" | null; /** this build runs there now */ there?: true; tried: { adapter: string; mark: "real" | "stand-in" | "not run"; words: string; against: string | null; checked_at: string | null } }
export interface ShipPlanAnswer { plans: PlanView[]; digest: string; can_decide: boolean }
export interface AppDoor { target: string; open: { environment: string; url: string } | null; actions: NeedAction[] }
type PlanRow = Omit<PlanView, "tried" | "keys_from"> & { keys_from: string | null };

/** The plan the terminal makes, read again: the rows as the command printed them, or why there are none. Anything but its JSON is not a plan. */
async function planOf(bin: string, folder: string, target: string, environment: string): Promise<{ rows: PlanRow[] } | { error: string }> {
  const ran = await runCollect([bin, "deploy", "plan", environment, "--target", target, "--json"], folder);
  try {
    const j = JSON.parse(ran.stdout.trim().split("\n").findLast((l) => l.startsWith("{")) ?? "") as { plans?: unknown };
    if (Array.isArray(j.plans)) return { rows: j.plans as PlanRow[] };
  } catch { /* not JSON */ }
  return { error: deploySay(ran).say || "The plan could not be read." };
}
const viewOf = (rows: PlanRow[]): PlanView[] => {
  const parts = listParts();
  return rows.map((r) => {
    const part = parts.find((x) => x.id === `deploy/${r.provider}`);
    const mark = part?.mark ?? "not run";
    // the page has a button for the missing step, so the command that a terminal needs is left out of the sentence
    return { ...r, keys_from: r.keys_from ?? "", blocked: (r.blocked ?? []).map((x) => (r.next ? x.replace(/: loki deploy (to|yes) .*$/, "") : x)), next: r.next ?? null, tried: { adapter: r.provider, mark, words: MARK_WORDS[mark], against: part?.against ?? null, checked_at: part?.checked_at ?? null } };
  });
};
const THIS_MACHINE = "The person who runs this Hub does this from their own machine.";
const PLACE: Record<string, string> = { preview: "preview", staging: "staging", production: "live" };
/** The address to open and the moves the record says can be asked, for each target of the standings. backTo: the build a rollback there goes back to, null for none. */
export function doorsOf(repo: string, standing: ReturnType<typeof standings>, may: boolean, backTo: (target: string, environment: Environment) => string | null): AppDoor[] {
  const instead = may ? null : THIS_MACHINE;
  return [...new Set(standing.map((x) => x.target))].map((target) => {
    const at = (e: string) => standing.find((x) => x.target === target && x.environment === e);
    const best = (["production", "staging", "preview"] as const).map((e) => ({ e, s: at(e) })).find((x) => x.s?.url && /^https:\/\//i.test(x.s.url));
    const post = (id: NeedAction["id"], label: string, path: string, environment: string, ask: NeedAction["ask"], confirm: string | null): NeedAction => ({ id, label, primary: false, method: "POST", path, body: { repo, target, environment }, ask, confirm, instead });
    const actions: NeedAction[] = [];
    if (at("staging")?.state !== "held") actions.push(post("put_staging", "Put it in staging", "/v1/ship/to", "staging", [], null));
    if (at("staging")?.state === "live" && at("production")?.state !== "held") actions.push(post("put_live", "Put it live", "/v1/ship/to", "production", [{ name: "confirm", label: "Type production to confirm", required: true }], null));
    // one button for each place that has an earlier build to go back to, each saying which place it is about
    for (const there of ["preview", "staging", "production"] as const) {
      const to = at(there)?.state === "live" || at(there)?.state === "held" ? backTo(target, there) : null;
      if (to) actions.push(post("take_back", `Take back ${PLACE[there]}`, "/v1/ship/rollback", there, [{ name: "reason", label: "Reason", required: true }, ...(there === "production" ? [{ name: "confirm", label: "Type production to confirm", required: true }] : [])], `This takes the last deploy in ${there} back to build ${to.slice(0, 12)}, code and data.`));
    }
    return { target, open: best ? { environment: best.e, url: best.s!.url! } : null, actions };
  });
}

export function mount(ctx: RouteCtx): void {
  const requests = ctx.requests ?? new StartRequests(null);
  // accept, rollback and program answer on ctx.act (this machine's owner); yes answers on ctx.app under runs:write, so a runner can record a named approver's yes
  // said in chat. Every kind runs the same `loki deploy` command in the repository's folder and says its sentence.
  const decide = (kind: "accept" | "rollback" | "yes" | "program" | "to"): void => {
    const where = kind === "yes" ? ctx.app : ctx.act;
    where.post(`/v1/ship/${kind}`, async (c) => {
      const refuse = (status: 400 | 403 | 404 | 409, body: Record<string, unknown>, detail: string, target?: string): Response => { audit(ctx.db, { kind: `ship.${kind}`, target, result: "refused", detail }); return c.json(body, status); };
      if (kind !== "yes" && !ctx.local(c)) return c.json({ error: "loopback JSON requests only" }, 403);
      if (!originOk(c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
      if (kind === "yes" && isAgentActor(currentActor())) return refuse(403, { error: "An agent cannot say yes for a person.", code: "agent_refused" }, "agent credential");
      if (kind === "to") {
        const who = currentActor();
        if (who && isAgentActor(who)) return refuse(403, { error: "An agent cannot do this for a person.", code: "agent_refused" }, "agent credential");
        if (who && who.kind === "service") return refuse(403, { error: "A service cannot do this for a person.", code: "agent_refused" }, "service credential");
      }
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
      if (kind === "to") {
        if (typeof b["digest"] !== "string" || !b["digest"]) return refuse(400, { error: "Send the digest of the plan you looked at." }, "no digest", name);
        if (environment === "production" && b["confirm"] !== "production") return refuse(400, { error: "Type production to put it live." }, "production not confirmed", name);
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
      let build = ""; // of the plan the yes was said to: a commit that lands meanwhile is another build
      if (kind === "to") {
        // the plan again: a move is asked for the plan that was looked at, and nothing else
        const now = await planOf(base[0]!, folder, target, environment);
        if ("error" in now) return refuse(409, { error: now.error, command: `loki deploy plan ${environment} --target ${target}` }, now.error, name);
        build = now.rows[0]?.commit ?? "";
        if (!build || digest(now.rows) !== b["digest"]) return refuse(409, { error: "The plan changed since you looked. Read it again.", code: "plan_changed" }, "plan changed", name);
      }
      const argv = kind === "to" ? [...base, "to", environment, "--target", target, "--commit", build, "--by", who] : kind === "program" ? [...base, "program", program, "--target", target, "--environment", environment, "--by", who, ...(rollback ? ["--rollback", "--reason", reason] : []), "--json"]
        : kind === "yes" ? [...base, "yes", "--target", target, "--environment", environment, "--by", who, "--via", via, ...(commit ? ["--commit", commit] : [])]
        : [...base, kind, "--target", target, "--environment", environment, "--by", who, "--reason", reason];
      const shown = kind === "to" ? `loki deploy to ${environment} --target ${target} --commit ${build}` : kind === "yes" ? `loki deploy yes --target ${target} --environment ${environment} --by "${who}" --via "${via}"` : kind === "program" ? `loki deploy program ${program} --target ${target} --environment ${environment} --by "${who}"${rollback ? ' --rollback --reason "<why>"' : ""}` : `loki deploy ${kind} --target ${target} --environment ${environment} --by "${who}" --reason "<why>"`;
      if (kind === "program") {
        const r = requests.open({ kind: "ship.program", target: name, cwd: folder });
        r.command = shown;
        const ran = await (ctx.spawnImpl ?? spawnStart)(argv, folder, (code, signal) => {
          requests.exited(r, code, signal);
          const end = moveEnd(r);
          audit(ctx.db, { actor, kind: `ship.${kind}`, target: name, result: end.ok ? "ok" : "refused", detail: `by ${who}; ${end.ok ? "moved" : end.error}`.slice(0, 500) });
        }, { LOKI_CONTROL: "0" }, r.log ? { logFile: r.log } : {});
        if ("error" in ran) return refuse(409, { error: ran.error, command: shown }, ran.error, name);
        r.pid = ran.pid;
        audit(ctx.db, { kind: `ship.${kind}`, target: name, result: "ok", detail: `by ${who}; started, pid ${ran.pid}` });
        await requests.settle(r, ctx.startWatchMs ?? 0); // a refusal comes in a moment, and is the answer to the click
        return answerOf(c, r);
      }
      const since = new Date().toISOString(), ran = await runCollect(argv, folder);
      const said = deploySay(ran);
      // the line this move wrote says which goal, run and trace it belongs to, and how it ended
      const line = kind === "to" || kind === "rollback" ? readShip(recordDir(repoId(folder).key)).findLast((l) => l.kind === (kind === "to" ? "deploy" : kind) && l.at >= since && l.target === target && l.environment === environment && (kind === "to" ? l.commit === build && l.data["asked_by"] === who : l.by === who)) : undefined;
      // the command did what was asked and the place is held until a person looked (a GitOps repository, a check that asks): that is no refusal
      const waits = !said.ok && line?.data["end"] === "held" && (kind === "to" ? (line.data["decision"] as { action?: string } | null)?.action === "hold" : (line.data["rolled_back"] as { unseen?: boolean } | null)?.unseen === true);
      if (waits) said.ok = true;
      const ids = (line?.data["ids"] ?? {}) as { run?: string | null; goal?: string | null; work?: string | null };
      audit(ctx.db, { kind: `ship.${kind}`, target: name, result: said.ok ? "ok" : "refused", detail: kind === "to" ? JSON.stringify({ trace_id: typeof line?.data["trace_id"] === "string" ? line.data["trace_id"] : null, source: null, run: ids.run ?? null, goal: ids.goal ?? null, work: ids.work ?? null, session: null, say: `by ${who}; ${said.say}`.slice(0, 400) }) : `by ${who}${via ? ` via ${via}` : ""}; ${said.say}`.slice(0, 500) });
      if (waits) return c.json({ ok: true, waits: true, say: said.say });
      if (said.ok) return c.json({ ok: true, say: kind === "to" ? line?.data["rehearsal"] === true ? `The rehearsal in ${environment} went through. Nothing left this machine.` : `It is ${environment === "production" ? "live" : `in ${environment}`} now.` : said.say, ...(kind === "to" ? { details: said.say } : {}) });
      if (kind === "yes" && /not a named approver/i.test(said.say)) return c.json({ error: said.say, code: "not_an_approver" }, 403);
      return c.json({ error: said.say, command: shown }, 409);
    });
  };
  /** 202 while the command runs, with the id to ask again; then its end: 200 with the move, or 409 with why not and the command a terminal would run. */
  const answerOf = (c: Context, r: StartRequest): Response => {
    if (r.exit === undefined) return c.json({ ok: true, moving: true, id: r.id }, 202);
    const end = moveEnd(r);
    return c.json({ ...end, id: r.id }, end.ok ? 200 : 409);
  };
  ctx.act.get("/v1/ship/program/:id", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "only this machine may read its own moves" }, 403);
    const r = requests.get(c.req.param("id") ?? "");
    if (!r || r.kind !== "ship.program") return c.json({ error: "This Hub does not know this move any more. Its card says how far it got.", code: "request_not_found" }, 404);
    return answerOf(c, r);
  });
  decide("accept");
  decide("rollback");
  decide("yes");
  decide("program");
  decide("to");
  const asked = (c: Context): string | null => c.req.query("repo") || null;
  ctx.act.get("/v1/ship/history", (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "only this machine may read its own ship record" }, 403);
    const read = new Map<string, ReturnType<typeof readShip>>(), linesIn = (dir: string) => { if (!read.has(dir)) read.set(dir, readShip(dir)); return read.get(dir)!; };
    const words = goalWords(ctx.db, ctx.repoDir);
    let records: ReturnType<typeof readShip>[] | null = null; // of every repository of this machine: the steps of a change lie in several
    const repos = repositories(ctx.repoDir, asked(c)).map(({ key, dir }) => {
      const lines = linesIn(recordDir(key));
      // a change across repositories is not a move of one build, so it has a list of its own: read as one, it would show an empty label and a wrong sentence
      const all = settled(lines), changes = all.filter((l) => l.kind === "program");
      const newest = new Map(changes.map((l) => [`${String(l.data["program"])} ${l.target} ${l.environment}`, l.id]));
      // running: its process is still there (a start without one was cut off); now: what the places of the newest move of each place hold today
      const programs = changes.map((l) => ({ ...l, goal_words: words(String(l.data["program"])), ...stepNames(Array.isArray(l.data["order"]) ? (l.data["order"] as string[]) : [], basename(key)), running: l.data["end"] === "started" && alive(l.data["pid"]), ...([...newest.values()].includes(l.id) ? { now: stepsNow(l, (records ??= recordsHere().map((r) => linesIn(r.dir)))) } : {}) }));
      const here = standings(lines);
      return { repo: key, environments: here, door: doorsOf(key, here, ownerHere(ctx, c), backToIn(dir, lines)), history: all.filter((l) => l.kind !== "program"), programs };
    });
    // can_decide: this viewer may accept, roll back and move a change here, by the one rule every button of the Hub goes by (work.ts ownerHere)
    return c.json({ repos: repos.filter((r) => r.history.length + r.programs.length > 0), can_decide: ownerHere(ctx, c) });
  });
  ctx.act.get("/v1/ship/plan", async (c) => {
    if (!ctx.peerIsLoopback(c)) return c.json({ error: "only this machine may read its own ship record" }, 403);
    const target = c.req.query("target") ?? "", environment = c.req.query("environment") ?? "", named = repositories(ctx.repoDir, asked(c));
    if (!TARGET.test(target) || !(ENVIRONMENTS as readonly string[]).includes(environment)) return c.json({ error: "Name the target and the environment." }, 400);
    const exact = named.find((r) => r.key === asked(c));
    if (!exact && named.length > 1) return c.json({ error: "More than one repository on this machine has that name. Name it in full.", code: "repo_ambiguous" }, 409);
    const folder = (exact ?? named[0])?.dir;
    if (!folder) return c.json({ error: "This repository is not on this machine, so the Hub cannot reach it.", code: "repo_not_local" }, 404);
    const got = await planOf(ctx.startBin ?? "loki", folder, target, environment);
    if ("error" in got) return c.json({ error: got.error }, 502);
    return c.json({ plans: viewOf(got.rows), digest: digest(got.rows), can_decide: ownerHere(ctx, c) } satisfies ShipPlanAnswer);
  });
}
