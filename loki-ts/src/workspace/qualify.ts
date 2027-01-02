// Compare a customer-pinned trial export against the current application. A
// recommendation never selects a provider, spends money or grants permission.
import { createHash } from "node:crypto";
import { parseFactoryYaml, type FactoryProfile } from "../factory.ts";
import { chooseBuilder } from "../measures/choose.ts";
import { KEPT_MIN } from "../measures/kept.ts";
import { duplicateKey } from "../util/knowledge.ts";
import { readStableEvidence } from "./replay.ts";

type Heads = readonly (readonly (string | null)[])[];
type Routing = NonNullable<FactoryProfile["profile"]["routing"]>;
type Observation = { task: string; revision: string; coverage: string; built: boolean; repaired: boolean; usd: number };
type Score = {
  adapter: string; model: string; tasks: number; attempts: number; correctAccepted: number; falseAccepts: number;
  repaired: number; totalUSD: number | null; usdPerCorrect: number | null; reasons: string[];
};
interface Result {
  passed: boolean; advisoryOnly: true; reasons: string[]; scores: Score[];
  evidenceSha256?: string; reviewedBy?: string; kind?: string; expiresAt?: string;
  recommendation: { adapter: string; model: string; usdPerCorrect: number } | null;
}
class Hold extends Error {}
function check(ok: unknown, why: string): asserts ok { if (!ok) throw new Hold(why); }
function fields(value: unknown, names: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === names.length &&
    names.every(n => Object.hasOwn(value, n)), "Incomplete or unsupported qualification fields.");
}
const hash = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v) && !/^0+$/.test(v);
const identifier = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(v);
const unit = 1e9;
function price(value: unknown) {
  check(typeof value === "number" && value >= 0 && Number.isSafeInteger(Math.round(value * unit)) &&
    Math.round(value * unit) / unit === value, "Prices must be nonnegative USD with up to nine decimal places.");
  return Math.round(value * unit);
}

function summarize(input: unknown, policy: Routing) {
  fields(input, ["adapter", "model", "rows"]);
  const { adapter, model, rows } = input;
  check(typeof adapter === "string" && policy.adapters.some(a => a === adapter), "An adapter is outside the approved profile.");
  check(typeof model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._+:/-]{0,127}$/.test(model), "Invalid model identity.");
  check(Array.isArray(rows) && rows.length >= KEPT_MIN && rows.length <= 1000, `Require ${KEPT_MIN} to 1000 distinct tasks per model.`);
  const observations = new Map<string, Observation>();
  const score: Score = { adapter, model, tasks: rows.length, attempts: 0, correctAccepted: 0, falseAccepts: 0,
    repaired: 0, totalUSD: null, usdPerCorrect: null, reasons: [] };
  const cap = price(policy.maxUSDPerOutcome);
  let unknown = false, over = false, total = 0;
  for (const row of rows) {
    fields(row, ["task", "revision", "coverage", "attempts"]);
    const { task, revision, coverage, attempts } = row;
    check(identifier(task) && !observations.has(task) && hash(revision) && hash(coverage), "Duplicate task or missing revision or coverage digest.");
    check(Array.isArray(attempts) && attempts.length > 0, "Every task requires all trial attempts.");
    if (attempts.length > policy.maxAttempts) over = true;
    let built = false, cost = 0;
    for (const attempt of attempts) {
      fields(attempt, ["usd", "accepted", "correct"]);
      const { usd, accepted, correct } = attempt;
      check(!built && typeof accepted === "boolean" && typeof correct === "boolean", "Unproven outcome or attempt after success.");
      if (accepted && !correct) score.falseAccepts++;
      built = accepted && correct;
      if (usd === null) unknown = true;
      else cost += price(usd);
    }
    if (cost > cap) over = true;
    total += cost;
    check(Number.isSafeInteger(total), "Spend exceeds supported precision.");
    score.attempts += attempts.length;
    if (built) score.correctAccepted++;
    if (attempts.length > 1) score.repaired++;
    observations.set(task, { task, revision, coverage, built, repaired: attempts.length > 1, usd: cost / unit });
  }
  if (unknown) score.reasons.push("Missing price. Include all retries, failures and verification.");
  else {
    score.totalUSD = total / unit;
    if (score.correctAccepted) score.usdPerCorrect = score.totalUSD / score.correctAccepted;
  }
  if (score.falseAccepts) score.reasons.push("At least one incorrect result was accepted.");
  if (!score.correctAccepted) score.reasons.push("No independently correct, accepted result.");
  if (over || BigInt(total) > BigInt(cap) * BigInt(score.correctAccepted)) score.reasons.push("Attempt or cost ceiling exceeded.");
  return { score, observations, total, key: adapter + ":" + model };
}

function assess(raw: string, config: string, revisions: Heads, result: Result) {
  const { profile, scopeRef, repositories } = parseFactoryYaml(config);
  const policy = profile.routing;
  check(policy?.objective === "cost-per-accepted-change", "Declare the cost-per-accepted-change routing policy.");
  result.evidenceSha256 = createHash("sha256").update(raw).digest("hex");
  check(policy.qualificationRef === "review-" + result.evidenceSha256, "Customer profile does not pin this exact trial export.");
  const doc: unknown = JSON.parse(raw);
  check(duplicateKey(raw) === null, "Duplicate JSON key.");
  fields(doc, ["schema", "scopeRef", "reviewedBy", "kind", "observedAt", "expiresAt", "revisions", "baseline", "peers"]);
  check(doc.schema === "autonomi.qualify/1" && doc.scopeRef === scopeRef, "Wrong application or evidence version.");
  const { reviewedBy, kind, observedAt, expiresAt, peers } = doc;
  check(identifier(reviewedBy) && !/^(?:anonymous|unknown|none|null|unattributed)$/i.test(reviewedBy) && identifier(kind),
    "Name the customer reviewer and task kind.");
  const now = Date.now();
  check(typeof observedAt === "string" && typeof expiresAt === "string" &&
    [observedAt, expiresAt].every(t => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(t) &&
      Number.isFinite(Date.parse(t)) && new Date(t).toISOString() === (t.includes(".") ? t : t.slice(0, -1) + ".000Z")) &&
    Date.parse(observedAt) <= now && now < Date.parse(expiresAt) && Date.parse(expiresAt) - Date.parse(observedAt) <= 30 * 86400000,
    "Trial window is stale, invalid, in the future or longer than 30 days.");
  fields(doc.revisions, repositories);
  const remaining = new Set(repositories);
  for (const pair of revisions) {
    const [repo, head] = pair;
    check(pair.length === 2 && repo && remaining.delete(repo) && head && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) &&
      !/^0+$/.test(head) && doc.revisions[repo] === head, "Trial revisions do not match the local checkouts.");
  }
  check(!remaining.size, "Require every checkout under --root.");
  Object.assign(result, { reviewedBy, kind, expiresAt });
  check(Array.isArray(peers) && peers.length > 0 && peers.length <= 32, "Require one to 32 peer models.");
  const base = summarize(doc.baseline, policy);
  const models = [base, ...peers.map(p => summarize(p, policy))];
  check(new Set(models.map(m => m.key)).size === models.length, "Repeated model identity.");
  result.scores = models.map(m => m.score);
  check(!base.score.reasons.length, "Baseline does not qualify as a comparison. See scores.");
  let best = base;
  for (const peer of models.slice(1)) {
    const { score, observations } = peer;
    if (score.reasons.length) continue;
    if (observations.size !== base.observations.size || [...base.observations].some(([task, a]) => {
      const b = observations.get(task);
      return !b || b.revision !== a.revision || b.coverage !== a.coverage || (a.built && !b.built);
    })) { score.reasons.push("Unmatched task, revision, coverage or lost a baseline success."); continue; }
    const cheaper = (other: typeof base) => BigInt(peer.total) * BigInt(other.score.correctAccepted) <
      BigInt(other.total) * BigInt(score.correctAccepted);
    if (score.repaired > base.score.repaired || !cheaper(base)) {
      score.reasons.push("More repaired tasks or no reduction in spend per correct acceptance.");
      continue;
    }
    // Reuse the existing paired chooser on its supported domain. Its legacy
    // reader rejects zero-cost rows, which this pinned format explicitly allows.
    const baseline = { model: base.key, rows: [...base.observations.values()] };
    const proposed = { model: peer.key, rows: [...observations.values()] };
    if ([...baseline.rows, ...proposed.rows].every(r => r.usd > 0)) {
      const report = { version: 1, repo: scopeRef, kind, observed_at: observedAt, expires_at: expiresAt, baseline, peer: proposed };
      const choice = chooseBuilder({ on: true, pinned: null, usual: base.key, runnable: [peer.key], never: [],
        repoRows: [], orgRows: [], kind, cohort: { report, repo: scopeRef, now } });
      if (!choice.chosen) { score.reasons.push(choice.because); continue; }
    }
    if (cheaper(best)) best = peer;
  }
  check(best !== base, "No lower-cost peer preserved the required outcomes within policy. See scores.");
  const { adapter, model, usdPerCorrect } = best.score;
  result.recommendation = { adapter, model, usdPerCorrect: usdPerCorrect! };
  result.reasons.push(`Lowest cost per correct acceptance across ${best.score.tasks} matched tasks. Kept all ${base.score.correctAccepted} baseline successes with no false acceptances or additional repaired tasks.`);
  result.passed = true;
}

export function evaluateModels(file: string, config: string, revisions: Heads): Result {
  const result: Result = { advisoryOnly: true, passed: false, reasons: [], scores: [], recommendation: null };
  try { assess(readStableEvidence(file), config, revisions, result); }
  catch (error) { result.reasons.push(error instanceof Hold ? error.message : "Cannot read the profile or stable qualification JSON."); }
  return result;
}
