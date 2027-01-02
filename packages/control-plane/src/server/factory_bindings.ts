// The connect route owns admission and the add lock. This module owns the reviewed application revision shared by its selected sources.
import { createHash } from "node:crypto";
import { parseFactoryYaml, starterFactoryYaml } from "../../../../loki-ts/src/factory.ts";
import { factoryDependencies, orderByDependencies } from "../../../../loki-ts/src/workspace/select.ts";
import type { ManyRecord, ManyRow } from "../../../../loki-ts/src/knowledge/connect_many.ts";
import { keptFolder, keptName, keptParts, unread } from "../../../../loki-ts/src/knowledge/pushes.ts";
import type { KnowledgeStore } from "../../../../loki-ts/src/knowledge/store.ts";
import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Db } from "../db/migrate.ts";
import { applicationWork } from "./work_index.ts";
import { repoPathLookup } from "./repos.ts";
import { registryRepos, repoRefusal } from "./spawn.ts";
import { masked } from "./error_words.ts";
import { actorLabel, currentActor } from "./actor.ts";
import { recordAction } from "./audit.ts";

type Binding = {
  list_id: string; generation: number; indexed_snapshot?: string | null; previous_revision: string | null; revision: string;
  name: string; repo_count: number; selection: string; review_token: string; yaml: string; saved_by: string; saved_at: string;
};
export type FactoryState = "preview" | "done" | "held" | "running";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const manyReview = (r: ManyRecord) => digest(["loki.connect-review/1", r]);
const scope = (tenant: string, id: string) => `hub/${digest(tenant).slice(0, 24)}/${id}`;
// Pin exact locations, not just labels. Progress and the add attempt change as rows are imported.
// This fingerprint is a review binding, never a forge identity or a grant to change a repository.
const selected = (rec: ManyRecord) => rec.rows.filter(r => r.state !== "skipped");
const selectionOf = (rec: ManyRecord) => digest([rec.org, rec.id, rec.kind, rec.place, rec.at, selected(rec).map(r => [r.name, r.address, r.folder])]);
const repositoryOf = (row: ManyRow) => {
  const name = row.address ? keptName(row.address) : row.name;
  return name.includes("/") ? name : `local/${name}`;
};
const revisionOf = (b: Omit<Binding, "saved_at" | "saved_by" | "revision">, tenant: string) =>
  digest(["loki.application/1", tenant, b.list_id, b.selection, b.generation, b.previous_revision, b.review_token, b.yaml,
    ...(b.generation > 1 && b.indexed_snapshot ? [b.indexed_snapshot] : [])]);
export class ScopeChanged extends Error {}
export const latestFactory = (store: KnowledgeStore, id: string) =>
  store.db.query("select * from knowledge_factories where tenant = ? and list_id = ? order by generation desc limit 1").get(store.tenant, id) as Binding | null;

export function applicationPreview(store: KnowledgeStore, rec: ManyRecord, previous: Binding | null, text?: string) {
  const selection = selectionOf(rec);
  if ((rec.org ?? "") !== store.tenant || (previous && (previous.selection !== selection || previous.revision !== revisionOf(previous, store.tenant))))
    throw new ScopeChanged();
  const repos = selected(rec).map(repositoryOf);
  if (!repos.length) throw new Error("Select at least one repository for this application.");
  const ref = scope(store.tenant, rec.id);
  const yaml = text ?? previous?.yaml ?? starterFactoryYaml(rec.kind === "owner" ? repos[0]!.split("/")[0]! : "Application " + rec.id, repos, ref);
  const parsed = parseFactoryYaml(yaml);
  const names = new Set(repos);
  if (parsed.scopeRef !== ref || names.size !== repos.length || parsed.repositories.length !== repos.length || parsed.repositories.some(n => !names.has(n)))
    throw new Error("Keep the generated scopeRef and the exact reviewed repositories. Review a new list to change the selection.");
  const fields = { list_id: rec.id, name: parsed.name, repo_count: parsed.repositories.length, generation: (previous?.generation ?? 0) + 1, previous_revision: previous?.revision ?? null,
    selection, review_token: manyReview(rec), yaml };
  const revision = revisionOf(fields, store.tenant);
  const binding = { ...fields, revision, saved_at: new Date().toISOString(), saved_by: actorLabel() };
  return { binding, view: describe(binding, parsed, fields.review_token, "preview", null) };
}
function describe(row: Binding, parsed: ReturnType<typeof parseFactoryYaml>, review_token: string, state: FactoryState, error: string | null) {
  const { name, scopeRef, repositories, requestedMode, effectiveMode, warnings } = parsed;
  // Use the same order as the CLI without resolving a caller-controlled path on the Hub.
  const { edges, dependencies } = factoryDependencies(repositories, parsed.profile.services ?? {}, parsed.profile.contracts ?? {});
  const order = orderByDependencies(repositories.map(repo => ({ repo, after: dependencies[repo] }))).map(r => r.repo);
  const { branches, versions, services, verification, changes } = parsed.profile;
  const planning = { branches, versions, services, verification, changes };
  return { id: row.list_id, name, scopeRef, repositories, edges, order, planning, requestedMode, effectiveMode, warnings, yaml: row.yaml,
    revision: row.revision, previous_revision: row.previous_revision, review_token, state, error };
}
const locationOf = (store: KnowledgeStore, row: ManyRow) =>
  row.folder ?? (row.address && keptFolder(store.dir, store.tenant, row.address));
type Locations = Map<string, { id: string; commit_sha: string | null }>;
function applicationSources(store: KnowledgeStore): Locations {
  const pending = unread(store);
  return new Map(store.sources().filter(s => s.kind === "code" && !s.note && !pending.has(s.id)).map(s => [s.location, s]));
}
export function savedFactory(store: KnowledgeStore, row: Binding, rec: ManyRecord | null, running: boolean, sources?: Locations) {
  if (row.revision !== revisionOf(row, store.tenant)) throw new ScopeChanged();
  const parsed = parseFactoryYaml(row.yaml);
  let error: string | null = null;
  const same = rec && row.selection === selectionOf(rec);
  if (!same) error = "The reviewed repository selection changed or is missing. Review a new list.";
  else if (!running && (!rec.done_at || selected(rec).some(r => r.state !== "added" && r.state !== "already")))
    error = "Some repositories are not connected yet. Review the import status.";
  const locations = sources ?? applicationSources(store);
  const connected = !same ? [] : selected(rec).flatMap(r => {
    if (r.state !== "already" && r.state !== "added") return [];
    const location = locationOf(store, r);
    const s = location && locations.get(location);
    return s && s.commit_sha ? [{ repository: repositoryOf(r), source_id: s.id, commit_sha: s.commit_sha }] : [];
  });
  if (!running && !error && connected.length !== parsed.repositories.length) error = "A reviewed repository is disconnected or its index needs a refresh. Review its source.";
  return { ...describe(row, parsed, rec ? manyReview(rec) : "", error ? "held" : running ? "running" : "done", error),
    saved_at: row.saved_at, saved_by: row.saved_by, connected };
}
export function listFactories(store: KnowledgeStore, read: (id: string) => ManyRecord | null, running: (id: string) => boolean, summary: boolean) {
  const latest = ` from knowledge_factories f where f.tenant = ? and f.generation =
    (select max(p.generation) from knowledge_factories p where p.tenant = f.tenant and p.list_id = f.list_id)
    order by f.saved_at desc, f.list_id`;
  if (summary) return store.db.query("select f.list_id as id, f.name, f.repo_count as count" + latest).all(store.tenant);
  const rows = store.db.query("select f.*" + latest).all(store.tenant) as Binding[];
  const sources = applicationSources(store);
  return rows.map(row => savedFactory(store, row, read(row.list_id), running(row.list_id), sources));
}
// The next generation is unique on both database engines. Concurrent writers can never replace a newer decision.
export function persistFactory(store: KnowledgeStore, b: Binding, rec: ManyRecord): void {
  store.db.transaction(() => {
    const saved = store.db.query(`insert into knowledge_factories
      (tenant, list_id, generation, revision, previous_revision, review_token, selection, name, repo_count, yaml, saved_at, saved_by, indexed_snapshot)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (tenant, list_id, generation) do nothing returning generation`)
      .get(store.tenant, b.list_id, b.generation, b.revision, b.previous_revision, b.review_token, b.selection, b.name, b.repo_count, b.yaml, b.saved_at, b.saved_by, b.generation === 1 ? "pending" : b.indexed_snapshot ?? null);
    if (!saved) throw new ScopeChanged();
    if (b.generation === 1 && rec.done_at) pinFactory(store, rec);
    recordAction(store.db, { kind: b.indexed_snapshot ? "knowledge.factory.baseline" : "knowledge.factory.apply", org: store.tenant || null, target: b.list_id, result: "ok", detail: b.revision });
  })();
}

const commit = (value: unknown) => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && !/^0+$/.test(value) ? value : null;
// A policy-only revision inherits the most recent recorded comparison. NULL on the original
// generation is a pre-upgrade record, and "pending" means the import never had complete evidence.
const baseline = (store: KnowledgeStore, row: Binding) =>
  (store.db.query(`select indexed_snapshot from knowledge_factories where tenant = ? and list_id = ? and selection = ?
    and generation <= ? and indexed_snapshot is not null order by generation desc limit 1`)
    .get(store.tenant, row.list_id, row.selection, row.generation) as { indexed_snapshot: string } | null)?.indexed_snapshot ?? null;

function snapshot(store: KnowledgeStore, rec: ManyRecord, sources: Locations) {
  if (!rec.done_at || (rec.org ?? "") !== store.tenant) return null;
  const entries: string[][] = [];
  for (const r of selected(rec)) {
    const location = locationOf(store, r);
    const source = location ? sources.get(location) : undefined;
    const sha = commit(source?.commit_sha);
    if (!source?.id || !sha || (r.state !== "added" && r.state !== "already")) return null;
    entries.push([repositoryOf(r), source.id, sha]);
  }
  return entries.length ? JSON.stringify({ entries, digest: digest([store.tenant, rec.id, selectionOf(rec), entries]) }) : null;
}

// Never permanently pin a partial set. A stale first import can later be accepted only as a new, reviewed generation.
export function pinFactory(store: KnowledgeStore, rec: ManyRecord) {
  // A resume can have new YAML generations. Only fill an outstanding first import, never a legacy or accepted comparison.
  try {
    store.db.transaction(() => {
      const row = latestFactory(store, rec.id);
      if (!row || row.selection !== selectionOf(rec) || baseline(store, row) !== "pending") return;
      const value = snapshot(store, rec, applicationSources(store));
      if (value) store.db.query(`update knowledge_factories set indexed_snapshot = ? where tenant = ? and list_id = ? and selection = ?
        and generation = 1 and indexed_snapshot = 'pending'`).run(value, store.tenant, rec.id, row.selection);
    })();
  } catch { /* Keep the completed import and require explicit review of its pending comparison. */ }
}

function readPinned(store: KnowledgeStore, row: Binding, value: string | null) {
  const saved = new Map<string, { id: string; sha: string }>();
  if (!value || value === "pending") return saved;
  try {
    const record = JSON.parse(value);
    if (!Array.isArray(record.entries) || digest([store.tenant, row.list_id, row.selection, record.entries]) !== record.digest) return saved;
    for (const [repo, id, hash] of record.entries) {
      const sha = commit(hash);
      if (sha && typeof id === "string" && id) saved.set(repo, { id, sha });
    }
  } catch { saved.clear(); }
  if (saved.size !== row.repo_count) saved.clear();
  return saved;
}

function comparison(store: KnowledgeStore, row: Binding, rec: ManyRecord, live: Locations) {
  const previous = baseline(store, row);
  const saved = readPinned(store, row, previous);
  const current = snapshot(store, rec, live);
  const replaced = selected(rec).some(r => {
    const location = locationOf(store, r);
    const pin = saved.get(repositoryOf(r));
    return pin && (!location || live.get(location)?.id !== pin.id);
  });
  const token = !current || replaced ? null : digest(["loki.baseline/1", store.tenant, row.revision, manyReview(rec), previous, current]);
  return { saved, current, token };
}

// A separate action, never an ordinary policy edit. Replaying the exact request returns its own
// generation only while the reviewed selection, source identities and indexed commits still match.
export function acceptBaseline(store: KnowledgeStore, rec: ManyRecord, revision: string, token: string) {
  const last = latestFactory(store, rec.id);
  if (!last || last.selection !== selectionOf(rec) || last.revision !== revisionOf(last, store.tenant)) throw new ScopeChanged();
  const replay = last.revision !== revision;
  const parent = replay ? store.db.query("select * from knowledge_factories where tenant = ? and list_id = ? and generation = ?")
    .get(store.tenant, rec.id, last.generation - 1) as Binding | null : last;
  if (!parent || parent.revision !== revision || parent.selection !== last.selection || parent.revision !== revisionOf(parent, store.tenant))
    throw new ScopeChanged();
  const { current, token: expected } = comparison(store, parent, rec, applicationSources(store));
  if (!current || token !== expected) throw new ScopeChanged();
  let accepted = last;
  if (replay) {
    if (last.previous_revision !== revision || last.indexed_snapshot !== current || last.yaml !== parent.yaml) throw new ScopeChanged();
  } else {
    accepted = { ...applicationPreview(store, rec, parent).binding, indexed_snapshot: current };
    accepted.revision = revisionOf(accepted, store.tenant);
    persistFactory(store, accepted, rec);
  }
  const live = applicationSources(store);
  if (snapshot(store, rec, live) !== current || latestFactory(store, rec.id)?.revision !== accepted.revision) throw new ScopeChanged();
  return savedFactory(store, accepted, rec, false, live);
}

// Select only public policy fields. Free-form assertions and script paths stay in the policy editor.
export function applicationOverview(db: Db, repoDir: string, store: KnowledgeStore, row: Binding, rec: ManyRecord, running: boolean, changed: string | null) {
  if ((rec.org ?? "") !== store.tenant || row.selection !== selectionOf(rec)) throw new ScopeChanged();
  const pending = unread(store);
  const sources = new Map(store.sources().filter(s => s.kind === "code").map(s => [s.location, s]));
  const live = new Map([...sources].filter(([,s]) => !s.note && !pending.has(s.id)));
  const view = savedFactory(store, row, rec, running, live);
  const { id, name, revision, state, order, edges, effectiveMode, requestedMode, warnings, planning } = view;
  if (changed !== null && !order.includes(changed)) return null;
  const affected = new Set(changed ? [changed] : order);
  const downstream = new Map<string, string[]>();
  for (const { from, to } of edges) {
    if (!downstream.has(from)) downstream.set(from, []);
    downstream.get(from)!.push(to);
  }
  for (const repo of order) if (affected.has(repo)) for (const child of downstream.get(repo) ?? []) affected.add(child);
  const impact = order.filter(repo => affected.has(repo));
  const actor = currentActor();
  const local = actor?.kind === "owner";
  const lookup = local ? repoPathLookup(db) : null;
  const known = local ? [repoDir, ...registryRepos()].map(path => resolve(path)) : [];
  const { branches, versions, verification } = planning;
  const { checks: declared, ...rules } = verification ?? {};
  const checks = Object.entries(declared ?? {}).map(([key, { kind, repo }]) => ({ id: key, kind, repo, assertion: null }));
  const { saved: savedByRepo, token } = comparison(store, row, rec, live);
  const baseline_token = state === "done" ? token : null;
  const byName = new Map(selected(rec).map(r => [repositoryOf(r), r]));
  const next: string[] = [];
  let work: ReturnType<typeof applicationWork> | undefined;
  if (local || (actor?.kind === "user" && actor.orgId === store.tenant && actor.scopes.includes("runs:read"))) {
    const hosts = new Map<string, string>();
    for (const [name, member] of byName) {
      const host = member.address && keptParts(member.address)[0];
      if (host && host !== "local") hosts.set(name.toLowerCase(), host);
    }
    try { work = applicationWork(db, store.tenant, hosts); }
    catch { next.push("Work counts are unavailable. Refresh the Work page."); }
  }
  const serviceRows = Object.entries(planning.services ?? {}).map(([key, s]) => ({
    repo: s.repo, service: { id: key, integration: (s.branchMap ?? branches)?.integration ?? null,
      supported: (s.branchMap ?? branches)?.supported ?? null, version: s.versionScheme ?? versions?.serviceVersion ?? null },
  }));
  const grouped = new Map<string, typeof serviceRows[number]["service"][]>();
  for (const { repo, service } of serviceRows) {
    if (!grouped.has(repo)) grouped.set(repo, []);
    grouped.get(repo)!.push(service);
  }
  let sourceChanged = false;
  const repositories = order.map(repository => {
    const member = byName.get(repository);
    if (!member) throw new ScopeChanged();
    const location = locationOf(store, member);
    const source = location ? sources.get(location) : undefined;
    const pinned = savedByRepo.get(repository);
    if (pinned && source && pinned.id !== source.id) sourceChanged = true;
    const saved = pinned?.sha ?? null;
    const indexed = commit(source?.commit_sha);
    const freshness = !source ? "missing" : !live.has(source.location) || (member.state !== "already" && member.state !== "added")
      || (pinned && source.id !== pinned.id) ? "stale" : !indexed || !saved ? "unknown" : saved === indexed ? "indexed" : "changed";
    let startRepo: string | null = null;
    if (lookup && location && freshness === "indexed" && state === "done") {
      const folder = basename(location);
      const paths = lookup(folder);
      if (/^[a-zA-Z0-9_.-]+$/.test(folder) && paths.length === 1 && paths[0] === location &&
          known.every(p => basename(p) !== folder || p === location)) {
        try { if (realpathSync(location) === location && !repoRefusal(location)) startRepo = folder; }
        catch { /* A checkout disappearing between lookups is not a start target. */ }
      }
    }
    const services = grouped.get(repository) ?? [];
    return { repository, indexed, saved, freshness, startRepo, services, work: work?.get(repository.toLowerCase()) ?? null };
  });
  if (state === "running") next.push("Wait for the import to complete before comparing commits.");
  if (sourceChanged) next.push("An indexed source was replaced. Review a new application selection before comparing these repositories.");
  else if (repositories.some(r => r.freshness === "missing" || r.freshness === "stale"))
    next.push("Review missing or stale sources and refresh their index before relying on this plan.");
  if (baseline_token && repositories.some(r => !r.saved || r.freshness === "changed"))
    next.push("Review all indexed commits to update the comparison baseline. Your application settings stay in place.");
  if (repositories.some(r => r.work && (r.work.waiting || r.work.ready))) next.push("Open Needs you to review outstanding work.");
  if (repositories.some(r => r.work?.unattributed)) next.push("Work with an unknown or different Git host is excluded from these counts.");
  if (repositories.some(r => r.work)) next.push("Counts include only work with a matching Git host. Work links filter by owner and name across hosts.");
  if (order.length > 1 && !edges.length) next.push("Declare service contracts and consumers before relying on impact.");
  if (!checks.length) next.push("Define verification checks against the protected base.");
  return { id, name: /[\\/]/.test(name) ? "Application" : masked(name), revision, state, requestedMode, effectiveMode,
    changed, baseline_token, order, impact, edges, repositories, branches: branches ?? null, versions: versions ?? null, checks,
    verification: verification ? rules : null, next, warnings };
}
