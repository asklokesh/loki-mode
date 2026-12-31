// What every deploy provider and every database provider must do, as a check anyone can run on a new one. [] means it conforms. Each answer is one plain
// sentence. A stand-in that fails, is slow or forgets is judged by the same rules, so its faults show up here as the sentences a real provider would earn.
import { rehearsedCommit, type DatabasePlace, type DatabaseProvider, type DeployProvider, type DeployRequest, type DeployResult } from "../providers.ts";

const said = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
const sentence = (r: DeployResult): boolean => typeof r.note === "string" && r.note.trim() !== "";

type Planned = { ok: boolean; changes: string[]; note: string; unsupported?: true };
/** The members a provider may add to the two that every provider has. */
type Optional = { plan?(r: DeployRequest): Promise<Planned>; remove?(r: DeployRequest): Promise<DeployResult> };

/** `o.snapshot` reads what the target holds now, as one text; with it, plan is shown to change nothing and a second deploy is shown to add nothing. */
export async function deployConformance(p: DeployProvider, r: DeployRequest, o: { snapshot?: () => string | Promise<string> } = {}): Promise<string[]> {
  const out: string[] = [];
  const more = p as DeployProvider & Optional;
  const told: string[] = [];
  const secretsIn = (): void => {
    for (const [name, v] of Object.entries(r.secrets)) if (v.length >= 4 && told.some((t) => t.includes(v))) out.push(`a note or change holds the value of ${name}`);
  };
  if (!p.name || typeof p.rehearsal !== "boolean") out.push("the provider has no name, or does not say whether it is a rehearsal");
  if (more.plan) {
    let before: string | undefined;
    try {
      before = await o.snapshot?.();
      const planned = await more.plan(r);
      told.push(planned.note, ...(Array.isArray(planned.changes) ? planned.changes : []));
      if (typeof planned.note !== "string" || planned.note.trim() === "" || typeof planned.ok !== "boolean" || !Array.isArray(planned.changes)) out.push("plan answered with no sentence, no yes or no, or no list of changes");
      if (o.snapshot && (await o.snapshot()) !== before) out.push("plan changed what the target holds");
    } catch (e) {
      out.push(`plan threw instead of answering: ${said(e)}`);
    }
  }
  for (const verb of ["deploy", "rollback"] as const) {
    let got: DeployResult;
    try {
      got = await p[verb](r);
    } catch (e) {
      out.push(`${verb} threw instead of answering: ${said(e)}`);
      continue;
    }
    told.push(got.note);
    if (!sentence(got)) out.push(`${verb} answered with no sentence to tell the person`);
    if (!got.ok && got.ref && !got.unsure) out.push(`${verb} did not work and still gave a reference`);
    if (got.ok && p.rehearsal && rehearsedCommit(r.recordDir, r.target.name, r.environment) !== r.commit) out.push(`${verb} said it worked, and what it put there is found gone`);
    if (!got.ok) out.push(`${verb} did not work: ${got.note}`);
  }
  if (o.snapshot) {
    try {
      const one = await p.deploy(r);
      const kept = await o.snapshot();
      const two = await p.deploy(r);
      told.push(one.note, two.note);
      if ((await o.snapshot()) !== kept) out.push("deploying the same commit twice changed what the target holds the second time");
    } catch (e) {
      out.push(`deploy threw instead of answering: ${said(e)}`);
    }
  }
  if (more.remove) {
    for (const time of ["first", "second"]) {
      try {
        const got = await more.remove(r);
        told.push(got.note);
        if (!sentence(got)) out.push(`the ${time} remove answered with no sentence to tell the person`);
        else if (!got.ok) out.push(`the ${time} remove did not work: ${got.note}`);
      } catch (e) {
        out.push(`the ${time} remove threw instead of answering: ${said(e)}`);
      }
    }
  }
  secretsIn();
  return out;
}

export async function databaseConformance(p: DatabaseProvider, place: DatabasePlace): Promise<string[]> {
  const out: string[] = [];
  if (!p.name || typeof p.rehearsal !== "boolean") out.push("the provider has no name, or does not say whether it is a rehearsal");
  const step = async <T>(what: string, f: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await f();
    } catch (e) {
      out.push(`${what} did not work: ${said(e)}`);
      return undefined;
    }
  };
  const rowsOf = async (id: string): Promise<number | undefined> => {
    const f = await step("facts", () => p.facts(place, id));
    const key = f ? Object.keys(f).find((k) => k === "loki_conformance" || k.endsWith(".loki_conformance")) : undefined;
    if (f && !key) out.push("facts did not list the table that was made");
    return f && key ? f[key]!.rows : undefined;
  };
  const made = await step("create", () => p.create(place));
  if (!made) return out;
  const id = made.id;
  if (typeof id !== "string" || !id.trim()) {
    out.push("create gave no database id");
    return out;
  }
  if (typeof made.secrets?.["DATABASE_URL"] !== "string") out.push("create gave no DATABASE_URL for the app");
  const dropped: string[] = [];
  try {
    await step("run", () => p.run(place, id, "create table loki_conformance (id integer); insert into loki_conformance (id) values (1)"));
    if ((await rowsOf(id)) !== 1) out.push("the table did not hold the one row that was written");
    const guard = p.drain;
    if (guard && p.rehearsal) await step("queue drain veto", async () => {
      const drain = { schema: "v1", partitions: ["only"], table: "loki_conformance", column: "legacy" };
      const probe = { ...place, target: { ...place.target, database: { provider: p.name, drain } } };
      await p.run(probe, id, "alter table loki_conformance add column legacy integer default 1;" +
        "create table loki_queue_partitions (partition text, generation integer, schema_version text, sealed integer);" +
        "insert into loki_queue_partitions values ('only',1,'v1',1); create table loki_queue_jobs (partition text, schema_version text)");
      let consulted = false;
      const changed = await guard.retire(probe, id, "alter table loki_conformance drop column legacy", () => {
        consulted = true;
        return false;
      });
      if (!consulted || changed !== false || !await guard.read(probe, id)) out.push("the queue guard did not respect a veto");
    });
    const catalogOf = async (of: string): Promise<string | undefined> => p.catalog ? step("catalog", () => p.catalog!(place, of)) : undefined;
    const catalog = await catalogOf(id);
    if (p.catalog && !catalog) out.push("the catalog of a database with a table is empty");
    const snap = await step("snapshot", () => p.snapshot(place, id));
    if (snap) dropped.push(snap);
    await step("run", () => p.run(place, id, "insert into loki_conformance (id) values (2)"));
    if ((await rowsOf(id)) !== 2) out.push("a second row was written and the table does not show it");
    if (snap) {
      const copy = await step("copyOf", () => p.copyOf(place, snap));
      if (copy) {
        dropped.push(copy);
        if ((await rowsOf(copy)) !== 1) out.push("the copy of the snapshot does not hold the data the snapshot held");
        if ((await catalogOf(copy)) !== catalog) out.push("the copy of the snapshot does not have the catalog the database had");
      }
      await step("restore", () => p.restore(place, id, snap));
      if ((await rowsOf(id)) !== 1) out.push("after restore the database does not hold what the snapshot held");
      if ((await catalogOf(id)) !== catalog) out.push("after restore the catalog differs from the one the snapshot held");
    }
  } finally {
    for (const d of dropped) await step("drop", () => p.drop(place, d));
    await step("drop", () => p.drop(place, id));
  }
  return out;
}
