// The database of an environment (#1008): created the same way in preview, staging and production through one provider of the adapters (Postgres is the
// open default), with a yes for the target first, its address kept in the secrets broker and its creation in the ship record.
import { adapterRefusal, databaseAdapter } from "./adapters/index.ts";
import { loopbackOnly } from "./adapters/postgres.ts";
import { appendShip, newShipId, readShip, sessionProblem, shipFile, standings, type Environment } from "./ledger.ts";
import { actAt, changedSince, databaseLine, moveJournal, rehearsalMatches, running, unconfirmedDatabase, verifiedReceipt, yesLine, yesTo, type Place } from "./environments.ts";
import { digest, rehearsalDigest, type DatabaseProvider } from "./providers.ts";
import { approversOf } from "./holds.ts";
import { drainReadiness, type DataStep, type Migration } from "./migrations.ts";
import { withGate } from "../util/repo_record.ts";
import { sendShip } from "../trace/send.ts";
import { putSecret, stepSecrets, type Step } from "./secrets.ts";
import { policyRefusal, productionPolicy, type TargetSpec } from "./targets.ts";

export const databaseProvider = (t: TargetSpec): DatabaseProvider | null => (t.database ? databaseAdapter(t.database) : null);

/** Resolve the approved target again at the write boundary, including the exact old reader. */
export function targetCurrent(repoDir: string, target: TargetSpec): () => boolean {
  const setup = yesTo(target).setup;
  return () => {
    try {
      const current = productionPolicy(repoDir).targets.find(t => t.name === target.name);
      return !!current && yesTo(current).setup === setup && yesTo(target).setup === setup;
    } catch { return false; }
  };
}

/** Program and standalone preflight read only the local queue. Execution repeats this check under the write lock. */
export async function migrationReady(p: Place, target: TargetSpec, environment: Environment, migrations: readonly Migration[]): Promise<boolean> {
  const provider = databaseProvider(target);
  const id = databaseLine(p.lines, target.name, environment)?.data["id"];
  // Only a Postgres rehearsal needs an address to read its queue; a SQLite one is a file here.
  const secrets = target.database?.engine ? stepSecrets({ recordDir: p.recordDir, target: target.name, environment }, target, "migrations", p.env, p.now()) : {};
  return !!provider && typeof id === "string" &&
    !!await drainReadiness(provider, { recordDir: p.recordDir, target, environment, secrets, targetCurrent: targetCurrent(p.repoDir, target) }, id, migrations);
}

const APP_SECRET_S = 86_400;
/** `loki deploy database create`: refused without the allow list and a yes for the target; the address goes to the broker and is never returned. */
export async function createDatabase(p: Place, a: { target: string; environment: Environment; by: string }): Promise<{ id: string; names: string[] } | { refused: string[] }> {
  const refused: string[] = [];
  const session = sessionProblem(p.env);
  if (session) return { refused: [session] };
  const target = p.policy.targets.find((t) => t.name === a.target);
  const refusal = policyRefusal(p.repoDir, { target: a.target, environment: a.environment, commit: "database" }, p.env);
  if (refusal) refused.push(refusal);
  if (!target) return { refused: refused.length ? refused : [`no target ${a.target} is set up in .loki/policies.json`] };
  const provider = databaseProvider(target);
  if (!provider) refused.push(target.database ? adapterRefusal("database", target.database.provider, p.env)! : `target ${target.name} names no database in .loki/policies.json`);
  else if (adapterRefusal("database", provider.name, p.env)) refused.push(adapterRefusal("database", provider.name, p.env)!);
  if (!yesLine(p.lines, target, a.environment, null)) refused.push(`a database costs money and holds data, so ${target.name} in ${a.environment} needs a yes from a named person: loki deploy yes --target ${target.name} --environment ${a.environment} --by "<name>"`);
  const existing = databaseLine(p.lines, target.name, a.environment);
  if (existing) refused.push(existing.data["end"] === "started" ? unconfirmedDatabase(existing.id)
    : `${a.environment} of ${target.name} already has a database`);
  // Preflight before reading any credentials. Recheck under the gate after the read.
  if (changedSince(p, readShip(p.recordDir), target.name)) refused.push("The target policy or database record changed before creation. Review it again.");
  if (refused.length || !provider) return { refused };
  const place = { recordDir: p.recordDir, target: target.name, environment: a.environment };
  const request = { recordDir: p.recordDir, target, environment: a.environment, secrets: stepSecrets(place, target, "migrations", p.env, p.now()) };
  const op = { id: newShipId(p.now()), kind: "database", target: target.name, environment: a.environment, commit: null, by: a.by } as const;
  const data = { provider: provider.name, rehearsal: provider.rehearsal, target_sha256: yesTo(target).setup, ...actAt(p, null) };
  // Said before the record says a database may exist: a bad address is refused here, where nothing was contacted.
  if (target.database!.engine) try { loopbackOnly(request); } catch (e) { return { refused: [(e as Error).message] }; }
  // An interrupted provider call may have provisioned a billable database. A missing response must not allow another call.
  const blocked = withGate(`${shipFile(p.recordDir)}.gate`, () => {
    const latest = moveJournal(p.recordDir, target.name, target.provider === "rehearsal" && provider.rehearsal);
    if (!latest || changedSince(p, latest, target.name) || running(latest, target.name, a.environment)) return true;
    appendShip(p.recordDir, { ...op, at: p.now().toISOString(), data: { ...data, end: "started", pid: process.pid } });
    return false;
  });
  if (blocked) return { refused: ["The target policy or database record changed, or the environment is busy. Review it before creation."] };
  const made = await provider.create(request);
  const production = a.environment === "production";
  const steps: Step[] = production ? ["deploy", "migrations"] : ["deploy", "migrations", "tests"];
  for (const [name, value] of Object.entries(made.secrets)) putSecret(place, { name, value, steps, by: a.by, lifetime_s: production ? APP_SECRET_S : null }, p.env, p.now());
  appendShip(p.recordDir, { ...op, at: p.now().toISOString(), data: { ...data, id: made.id, secrets: Object.keys(made.secrets) } });
  await sendShip([p.recordDir], p.env);
  return { id: made.id, names: Object.keys(made.secrets) };
}

/** Restore a migration baseline only for an existing, unchanged local rehearsal. Never create a database, read credentials, run SQL migrations,
 *  contact a provider or convert this confirmation into deployment approval. A missing witness always leaves the old record in place. */
export async function rebindDatabase(p: Place, a: { target: string; environment: Environment; by: string; id: string; setup: string; commit: string }): Promise<string | null> {
  const session = sessionProblem(p.env);
  if (session) return session;
  const t = p.policy.targets.find((x) => x.name === a.target && x.environments.includes(a.environment));
  if (!t || t.provider !== "rehearsal" || t.database?.provider !== "rehearsal") return "Only an existing local rehearsal database and rehearsal target can be confirmed here.";
  if (t.database.engine) return "Only a SQLite rehearsal database can be confirmed here.";
  if (yesTo(t).setup !== a.setup) return "The target differs from the reviewed configuration.";
  if (!approversOf(p.policy, "production-data").includes(a.by)) return "A named production-data approver for this team must confirm the baseline.";
  const approval = yesLine(p.lines, t, a.environment, null);
  if (!approval) return "Give a fresh target approval for this database before confirming its baseline.";
  const old = databaseLine(p.lines, a.target, a.environment);
  if (!old || old.data["provider"] !== "rehearsal" || old.data["rehearsal"] !== true || old.data["id"] !== a.id || a.id !== `${t.name}-${a.environment}`) return "The database ID must match the existing signed rehearsal record.";
  if (old.data["target_sha256"] === a.setup) return "This database already belongs to the reviewed target.";
  const now = standings(p.lines).find((s) => s.target === t.name && s.environment === a.environment);
  if (!now?.rehearsal || now.state !== "live" || !now.healthy || now.commit !== a.commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(a.commit)) return "Confirm the full commit of the healthy rehearsal baseline.";
  const move = p.lines.findLast((l) => l.trusted && l.id === now.deploy && l.kind === "deploy" && l.target === t.name && l.environment === a.environment && l.commit === a.commit);
  if (p.lines.indexOf(approval) <= Math.max(p.lines.indexOf(old), move ? p.lines.indexOf(move) : -1)) return "Renew the target approval after reviewing the existing database and baseline.";
  const step = move?.data["data"] as DataStep | undefined;
  if (move?.data["end"] !== "accepted" || move.data["verified"] !== true || !step?.applied || step.left || step.database !== a.id || !step.proof?.proven || !step.proof.after) return "The verified baseline needs a signed, successful migration proof for this database.";
  if (!step.proof.catalog?.after) return "The signed migration proof lacks a database catalog. Keep this database on hold and reconcile it independently. See docs/DEPLOYMENT.md.";
  const confirmed = digest({ catalog: step.proof.catalog.after, data: step.proof.after });
  const verified = await verifiedReceipt(p.repoDir, p.recordDir, a.commit);
  if ("why" in verified) return `A VERIFIED baseline is required. ${verified.why}`;
  const refusal = policyRefusal(p.repoDir, a, p.env) ?? adapterRefusal("database", "rehearsal", p.env) ?? adapterRefusal("deploy", "rehearsal", p.env);
  if (refusal) return refusal;
  return withGate(`${shipFile(p.recordDir)}.gate`, () => {
    const latest = moveJournal(p.recordDir, a.target, true);
    if (!latest || changedSince(p, latest, a.target) || running(latest, a.target, a.environment)) return "The policy or environment changed during confirmation. Review it again.";
    if (!rehearsalMatches({ ...p, lines: latest }, a, now, false) || rehearsalDigest(p.recordDir, a.id) !== confirmed) return "The local baseline or database does not match the signed migration proof.";
    appendShip(p.recordDir, { id: newShipId(p.now()), kind: "database", at: p.now().toISOString(), target: a.target, environment: a.environment, commit: null, by: a.by,
      data: { id: a.id, provider: "rehearsal", rehearsal: true, target_sha256: a.setup, rebound_from: old.id, approval: approval.id, baseline_deploy: now.deploy, baseline_commit: a.commit, baseline_data: confirmed, ...actAt(p, a.commit) } });
    return null;
  });
}

/** What in a repository shows that its app asks for PostgreSQL (an extended regular expression for git grep), and the sentence when none is installed for a preview. */
export const PG_NAMES = "DATABASE_URL|POSTGRES|(^|[^A-Z0-9_])PG(HOST|PORT|USER|DATABASE|PASSWORD)";
export const NO_PG = "This app asks for a PostgreSQL database and none is installed on this computer, so no preview was started. Install PostgreSQL, or run the preview on a computer that has it.";
