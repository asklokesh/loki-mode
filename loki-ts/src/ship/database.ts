// The database of an environment (#1008): created the same way in preview, staging and production through one provider of the adapters (Postgres is the
// open default), with a yes for the target first, its address kept in the secrets broker and its creation in the ship record.
import { adapterRefusal, DATABASE_ADAPTERS } from "./adapters/index.ts";
import { appendShip, newShipId, type Environment } from "./ledger.ts";
import { actAt, databaseLine, linesFor, yesLine, type Place } from "./environments.ts";
import type { DatabaseProvider } from "./providers.ts";
import { sendShip } from "../trace/send.ts";
import { putSecret, stepSecrets, type Step } from "./secrets.ts";
import { policyRefusal, type TargetSpec } from "./targets.ts";

export const DATABASE_PROVIDERS = Object.keys(DATABASE_ADAPTERS);
export const databaseProvider = (t: TargetSpec): DatabaseProvider | null => (t.database && Object.hasOwn(DATABASE_ADAPTERS, t.database.provider) ? DATABASE_ADAPTERS[t.database.provider]! : null);

const APP_SECRET_S = 86_400;
/** `loki deploy database create`: refused without the allow list and a yes for the target; the address goes to the broker and is never returned. */
export async function createDatabase(p: Place, a: { target: string; environment: Environment; by: string }): Promise<{ id: string; names: string[] } | { refused: string[] }> {
  const refused: string[] = [];
  const target = p.policy.targets.find((t) => t.name === a.target);
  const refusal = policyRefusal(p.repoDir, { target: a.target, environment: a.environment, commit: "database" }, p.env);
  if (refusal) refused.push(refusal);
  if (!target) return { refused: refused.length ? refused : [`no target ${a.target} is set up in .loki/policies.json`] };
  const provider = databaseProvider(target);
  if (!provider) refused.push(target.database ? adapterRefusal("database", target.database.provider, p.env)! : `target ${target.name} names no database in .loki/policies.json`);
  else if (adapterRefusal("database", provider.name, p.env)) refused.push(adapterRefusal("database", provider.name, p.env)!);
  if (!yesLine(p.lines, target, a.environment, null)) refused.push(`a database costs money and holds data, so ${target.name} in ${a.environment} needs a yes from a named person: loki deploy yes --target ${target.name} --environment ${a.environment} --by "<name>"`);
  if (databaseLine(linesFor(p.lines, target), target.name, a.environment)) refused.push(`${a.environment} of ${target.name} already has a database`);
  if (refused.length || !provider) return { refused };
  const place = { recordDir: p.recordDir, target: target.name, environment: a.environment };
  const made = await provider.create({ recordDir: p.recordDir, target, environment: a.environment, secrets: stepSecrets(place, target, "migrations", p.env, p.now()) });
  const production = a.environment === "production";
  const steps: Step[] = production ? ["deploy", "migrations"] : ["deploy", "migrations", "tests"];
  for (const [name, value] of Object.entries(made.secrets)) putSecret(place, { name, value, steps, by: a.by, lifetime_s: production ? APP_SECRET_S : null }, p.env, p.now());
  appendShip(p.recordDir, { id: newShipId(p.now()), kind: "database", at: p.now().toISOString(), target: target.name, environment: a.environment, commit: null, by: a.by, data: { id: made.id, provider: provider.name, rehearsal: provider.rehearsal, secrets: Object.keys(made.secrets), ...actAt(p, null) } });
  await sendShip([p.recordDir], p.env);
  return { id: made.id, names: Object.keys(made.secrets) };
}

/** What in a repository shows that its app asks for PostgreSQL (an extended regular expression for git grep), and the sentence when none is installed for a preview. */
export const PG_NAMES = "DATABASE_URL|POSTGRES|(^|[^A-Z0-9_])PG(HOST|PORT|USER|DATABASE|PASSWORD)";
export const NO_PG = "This app asks for a PostgreSQL database and none is installed on this computer, so no preview was started. Install PostgreSQL, or run the preview on a computer that has it.";
