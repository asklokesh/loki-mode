// What became of the pull requests of every repository on this machine, read on a clock with no run and no command (13.22.0). New file: no Hub module reads
// outcomes on a clock for the repositories of its own machine, and repos.ts holds the older ledger this is to replace. Reads the forge only, no model.
// The reader is the record follower (loki-ts util/receipt_record.ts refreshOutcomes); the rows go where Montrics already reads them (routes/company.ts).
import { eq } from "drizzle-orm";
import { cardParts, hubParts, type CardParts } from "../../../../loki-ts/src/metrics/scorecard.ts";
import { outcomesOn, refreshOutcomes, type OutcomeChange } from "../../../../loki-ts/src/util/receipt_record.ts";
import { repoId } from "../../../../loki-ts/src/util/repo_record.ts";
import type { Db } from "../db/migrate.ts";
import { runs, scorecards } from "../db/schema.ts";
import { tenantOf } from "../db/tenancy.ts";
import { audit } from "./audit.ts";
import { forgetFacts } from "./montrics_facts.ts";
import { listedRepos } from "./repos.ts";
import { storeParts } from "./routes/company.ts";

export const FOLLOW_EVERY_MS = 6 * 3_600_000;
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

/** Reads each repository of this machine that was last read FOLLOW_EVERY_MS or more ago. A failed read keeps the stored rows, is said once and never thrown. */
export async function followLocal(db: Db, o: { now?: number; refresh?: typeof refreshOutcomes; parts?: typeof cardParts; env?: NodeJS.ProcessEnv } = {}): Promise<{ repos: number; read: number; changed: number }> {
  const env = o.env ?? process.env, out = { repos: 0, read: 0, changed: 0 };
  if (!outcomesOn(env)) return out;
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
    if (now - (last.get(r.sourceId) ?? -Infinity) < FOLLOW_EVERY_MS) continue;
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
      for (const c of got.changed) record(db, repo, c);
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
