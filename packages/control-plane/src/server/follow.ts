// What became of the pull requests of every repository on this machine, read on a clock with no run and no command (13.22.0). New file: no Hub module reads
// outcomes on a clock for the repositories of its own machine, and repos.ts holds the older ledger this is to replace. Reads the forge only, no model.
// The reader is the record follower (loki-ts util/receipt_record.ts refreshOutcomes); the rows go where Montrics already reads them (routes/company.ts).
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cardParts, hubParts, type CardParts } from "../../../../loki-ts/src/metrics/scorecard.ts";
import { mayBeArmed, readRecords, type DeliverStep } from "../../../../loki-ts/src/ship/deliver.ts";
import { personArms } from "../../../../loki-ts/src/ship/deliver_local.ts";
import { shipRecordDir } from "../../../../loki-ts/src/ship/ledger.ts";
import { deliverState } from "../../../../loki-ts/src/ship/merge_policy.ts";
import { outcomeRows, outcomesOn, refreshOutcomes, type OutcomeChange } from "../../../../loki-ts/src/util/receipt_record.ts";
import { proposeFromTakenBack } from "../../../../loki-ts/src/util/pr_lessons.ts";
import { repoId } from "../../../../loki-ts/src/util/repo_record.ts";
import { safeGit } from "../../../../loki-ts/src/util/safe_git.ts";
import type { Db } from "../db/migrate.ts";
import { runs, scorecards } from "../db/schema.ts";
import { tenantOf } from "../db/tenancy.ts";
import { audit } from "./audit.ts";
import { forgetFacts } from "./montrics_facts.ts";
import { listedRepos } from "./repos.ts";
import { storeParts } from "./routes/company.ts";
import { runCollect } from "./spawn.ts";
import { openStops } from "./stopper.ts";

export const FOLLOW_EVERY_MS = 6 * 3_600_000;
/** The same for a repository whose delivery is on. The delivery step itself sees a merge within a minute; this is the wider read, which asks the code host about every recent pull request. */
export const FOLLOW_DELIVERING_MS = 15 * 60_000;
const BY = "loki-control";

// kept in memory: a restarted Hub reads again, which costs only forge reads
const followed = new WeakMap<Db, Map<string, number>>();
const failedSaid = new WeakMap<Db, Set<string>>();

/** A card with nothing of Loki's never takes the place of one with rows, which another machine may have sent. */
function wouldEmpty(db: Db, p: CardParts): boolean {
  if (p.rows.length || p.unread || p.open) return false;
  const have = db.select({ body: scorecards.body }).from(scorecards).where(eq(scorecards.repo, p.repo)).get();
  if (!have) return false;
  try { return ((JSON.parse(have.body) as CardParts).rows?.length ?? 0) > 0; } catch { return false; }
}

function record(db: Db, repo: string, c: OutcomeChange): void {
  // the run of this very pull request or of this repository; another repository's run with the same id is never named here
  const named = db.select().from(runs).where(eq(runs.runId, c.run_id)).all();
  const run = named.find((r) => r.prUrl === c.pr_url) ?? named.find((r) => r.originRepo?.toLowerCase() === repo.toLowerCase());
  const say = c.was === null ? `The pull request ${c.pr_url} is ${c.now}.` : `The pull request ${c.pr_url} was ${c.was} and is now ${c.now}.`;
  audit(db, {
    kind: "outcome.changed", target: run ? `${run.sourceId}/${c.run_id}` : c.pr_url, result: "ok", org: tenantOf(db, repo) ?? undefined,
    detail: JSON.stringify({ trace_id: run?.traceId ?? null, source: run?.sourceId ?? null, run: c.run_id, goal: run?.goalId ?? null, work: run?.changeId ?? null, session: null, say }),
  });
}

const TAKEN_BACK: ReadonlySet<string | null> = new Set(["reverted", "rolled back"]);

/** The title and files of what a run delivered: its commit, named by the receipt the repository record holds. Empty when not known here. */
async function deliveredWork(repoDir: string, runId: string, env: NodeJS.ProcessEnv): Promise<{ title: string; files: string[] }> {
  const rec = await outcomeRows(repoDir, env);
  const run = rec?.runs.find((r) => r.start.run_id === runId && r.end?.copy);
  if (!rec || !run?.end?.copy) return { title: "", files: [] };
  try {
    const got = JSON.parse(readFileSync(join(rec.dir, run.end.copy, "receipt.json"), "utf8")) as { base_sha?: unknown; head_sha?: unknown };
    const base = String(got.base_sha), head = String(got.head_sha);
    if (!/^[0-9a-f]{7,64}$/.test(base) || !/^[0-9a-f]{7,64}$/.test(head)) return { title: "", files: [] };
    const title = safeGit(repoDir, ["log", "-1", "--format=%s", head]).trim().replace(/^loki: /, "");
    const files = safeGit(repoDir, ["diff", "--name-only", base, head]).split("\n").filter(Boolean);
    return { title, files };
  } catch {
    return { title: "", files: [] };
  }
}

/** A change that was merged and then reverted or rolled back leaves one proposed note. A failure is said once and the follow goes on. */
async function teach(repoDir: string, repo: string, c: OutcomeChange, env: NodeJS.ProcessEnv): Promise<void> {
  if (!TAKEN_BACK.has(c.now) || TAKEN_BACK.has(c.was)) return;
  try {
    const number = /(\d+)\/?$/.exec(c.pr_url)?.[1];
    if (!number) return;
    const pr = `${repo}#${number}`;
    const work = await deliveredWork(repoDir, c.run_id, env);
    proposeFromTakenBack(repoDir, { run_id: c.run_id, pr, pr_url: c.pr_url, how: c.now as "reverted" | "rolled back", title: work.title || pr, files: work.files });
  } catch (e) {
    process.stderr.write(`loki-control: no note for ${c.pr_url}: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

interface Delivering { dir: string; repo: string; org: string | null; on: boolean }
/** The listed repositories whose delivery is on, one folder for each. */
export const deliveringRepos = (db: Db, env: NodeJS.ProcessEnv = process.env): Delivering[] => reposToStep(db, env).filter((r) => r.on);
/** What a stop has to reach: those, and every repository where the code host may still merge a change by itself, whoever armed it. */
export const reposToStop = (db: Db, env: NodeJS.ProcessEnv = process.env): Delivering[] => reposToStep(db, env, (record) => readRecords(record).some(mayBeArmed) || personArms(record).size > 0);
/** Those whose delivery is on, and the ones that are off while the code host may still merge a change by itself: a step while off only disarms. */
function reposToStep(db: Db, env: NodeJS.ProcessEnv, armed = (record: string): boolean => readRecords(record).some(mayBeArmed)): Delivering[] {
  const out = new Map<string, Delivering>();
  for (const r of listedRepos(db, env)) {
    try {
      const on = deliverState(r.realpath, env).on;
      if (!on && !armed(shipRecordDir(r.realpath, env))) continue;
      const repo = repoId(r.realpath).key.split("/").slice(1).join("/");
      if (!out.has(repo)) out.set(repo, { dir: r.realpath, repo, org: tenantOf(db, repo), on });
    } catch (e) {
      process.stderr.write(`loki-control: delivery of ${r.name} not read: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  return [...out.values()];
}

/** What a `loki deliver|journeys ... --json` command answered: its last JSON line, else what it said and not ok. */
export function cliAnswer(r: { exit: number | null; stdout: string; stderr: string }): { ok: boolean; say: string } & Record<string, unknown> {
  for (const line of r.stdout.split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const j = JSON.parse(line) as Record<string, unknown>;
      if (typeof j["say"] === "string") return { ...j, ok: j["ok"] === true && r.exit === 0, say: j["say"] };
    } catch { /* another line */ }
  }
  return { ok: false, say: (r.stderr.trim() || r.stdout.trim() || "The command did not answer.").slice(0, 400) };
}

/** One audit row for each step a `loki deliver step --json` answer names. Returns those steps. */
export function auditSteps(db: Db, repo: string, org: string | null, got: Record<string, unknown>): (DeliverStep & { change: string })[] {
  const steps = (Array.isArray(got["steps"]) ? got["steps"] : []) as (DeliverStep & { change: string })[];
  for (const s of steps) {
    audit(db, { kind: "delivery.step", target: `${repo}#${s.change}`, result: s.ok ? "ok" : "refused", org: org ?? undefined, detail: JSON.stringify({ trace_id: s.trace_id ?? null, run: s.ids?.run ?? null, goal: s.ids?.goal ?? null, work: s.ids?.work ?? null, session: s.ids?.session ?? null, say: s.say }) });
  }
  return steps;
}

/** One step of the delivery of each repository that is on and that no open stop covers, and of each that is off with a merge still armed. The caller holds one pass at a time. */
export async function deliveryPass(db: Db, o: { env?: NodeJS.ProcessEnv; run?: typeof runCollect; bin?: string } = {}): Promise<{ repos: number; steps: number }> {
  const run = o.run ?? runCollect, out = { repos: 0, steps: 0 };
  const stops = openStops(db.$client);
  for (const r of reposToStep(db, o.env ?? process.env)) {
    if (r.on && stops.some((s) => s.kind === "all" || (s.kind === "org" && s.target === r.org))) continue;
    out.repos++;
    const got = cliAnswer(await run([o.bin ?? "loki", "deliver", "step", "--json"], r.dir, 0));
    if (!got.ok) process.stderr.write(`loki-control: delivery of ${r.repo} did not step: ${got.say}\n`);
    out.steps += auditSteps(db, r.repo, r.org, got).length;
  }
  if (out.steps) forgetFacts(db);
  return out;
}

/** Reads each repository of this machine that was last read FOLLOW_EVERY_MS or more ago. A failed read keeps the stored rows, is said once and never thrown. */
export async function followLocal(db: Db, o: { now?: number; refresh?: typeof refreshOutcomes; parts?: typeof cardParts; env?: NodeJS.ProcessEnv; bin?: string } = {}): Promise<{ repos: number; read: number; changed: number }> {
  const env = o.env ?? process.env, out = { repos: 0, read: 0, changed: 0 };
  await deliveryPass(db, { env, bin: o.bin });
  if (!outcomesOn(env)) return out;
  const delivering = new Set(deliveringRepos(db, env).map((d) => d.dir));
  const now = o.now ?? Date.now(), refresh = o.refresh ?? refreshOutcomes, parts = o.parts ?? cardParts;
  const last = followed.get(db) ?? new Map<string, number>();
  followed.set(db, last);
  const said = failedSaid.get(db) ?? new Set<string>();
  failedSaid.set(db, said);
  const seen = new Set<string>(); // two checkouts of one repository are read once
  const fail = (name: string, why: string): void => {
    if (said.has(name)) return;
    said.add(name);
    process.stderr.write(`loki-control: pull requests of ${name} not read: ${why}\n`);
  };
  for (const r of listedRepos(db, env)) { // the repositories the Hub lists: a temporary or test folder is never followed
    if (now - (last.get(r.sourceId) ?? -Infinity) < (delivering.has(r.realpath) ? FOLLOW_DELIVERING_MS : FOLLOW_EVERY_MS)) continue;
    last.set(r.sourceId, now);
    try {
      const key = repoId(r.realpath).key;
      if (seen.has(key)) continue;
      seen.add(key);
      out.repos++;
      const got = await refresh(r.realpath, { env, max: 200 });
      out.read += got.read;
      out.changed += got.changed.length;
      const repo = key.split("/").slice(1).join("/");
      for (const c of got.changed) {
        record(db, repo, c);
        await teach(r.realpath, repo, c, env);
      }
      const p = await parts(r.realpath, env);
      if (p) {
        const kept = hubParts(p);
        if (!wouldEmpty(db, kept)) storeParts(db, kept, BY);
      }
      if (got.failed) fail(r.name, got.failed);
      else said.delete(r.name);
    } catch (e) {
      fail(r.name, e instanceof Error ? e.message : String(e));
    }
  }
  if (out.repos) forgetFacts(db);
  return out;
}
