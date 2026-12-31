// Capabilities, deployed artifacts and journeys for the system map. Reads only; whatever cannot be read, or is not there, is listed in `unread`.
//
// Capabilities come from committed catalog-info.yaml entries of kind Domain and System, and from a list a person declares in a committed file,
// .loki/capabilities.json:
//   { "v": 1, "capabilities": [ { "name": "Checkout", "owner": "@org/payments", "repositories": ["web", "api"] } ] }
// "name" is required. "owner" is optional. "repositories" names repositories of the map; without it, the repository that holds the file.
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { readShipJournal, shipFile, standings, type ReadLine } from "../ship/ledger.ts";
import { JOURNEYS_FILE, journeysState } from "../ship/journeys.ts";
import { cleanQuoted } from "../util/redact.ts";
import { recordDir, repoId } from "../util/repo_record.ts";
import { committedFiles, lineOf, mapId, repoNode, type Committed, type MapLink, type MapLinkKind, type MapNode, type MapPart, type MapSource, type MapUnread, type RepoRef } from "./edges.ts";

export const CAPABILITIES_FILE = ".loki/capabilities.json";

const OWNER = /^[\w.:/@+-]{1,100}$/;
const clean = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? cleanQuoted(String(v), 200) : "");
const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const ownerKind = (o: string): "team" | "person" => (/^user:/i.test(o) || (o.includes("@") && !/^@[^/]+\//.test(o)) ? "person" : "team");
/** A catalogue reference in its full form, kind:namespace/name. */
function entityRef(v: unknown, kind: string, namespace: string): string | null {
  const m = typeof v === "string" ? /^(?:([\w.-]+):)?(?:([\w.-]+)\/)?([\w.-]+)$/.exec(v) : null;
  return m ? `${m[1] || kind}:${m[2] || namespace}/${m[3]}`.toLowerCase() : null;
}

/** A catalogue entry that names another, resolved once every repository has been read. */
interface Pending { ref: string; from: string | null; kind: MapLinkKind; source: MapSource }

class Builder {
  private readonly nodes = new Map<string, MapNode>();
  private readonly links = new Map<string, MapLink>();
  readonly unread: MapUnread[] = [];
  /** Catalogue reference to the capability nodes that declare it. */
  readonly entries = new Map<string, string[]>();
  readonly pending: Pending[] = [];

  miss(repo: string, path: string | null, why: string): void {
    this.unread.push({ repo, path, why });
  }
  node(n: MapNode): string {
    if (!this.nodes.has(n.id)) this.nodes.set(n.id, n);
    return n.id;
  }
  link(from: string, to: string, kind: MapLinkKind, source: MapSource): void {
    const key = JSON.stringify([from, to, kind]);
    if (!this.links.has(key)) this.links.set(key, { from, to, kind, source });
  }
  capability(name: string, owner: unknown, source: MapSource, detail: Record<string, string | null>): string {
    const who = clean(owner), named = who !== "" && OWNER.test(who);
    if (who && !named) this.miss(source.repo, source.path, `the owner of ${name} is not one name, so it was not read`);
    const id = this.node({ id: mapId("capability", source.repo, name), kind: "capability", name, repo: source.repo, source, detail: { ...detail, owner: named ? who : null } });
    if (named) {
      const kind = ownerKind(who);
      this.link(id, this.node({ id: mapId(kind, source.repo, who), kind, name: who, repo: source.repo, source }), "owned_by", source);
    }
    return id;
  }
  part(): MapPart {
    return { nodes: [...this.nodes.values()], links: [...this.links.values()], unread: this.unread };
  }
}

function catalogue(b: Builder, repo: string, path: string, content: string, date: string | null): number {
  let docs: unknown;
  try { docs = Bun.YAML.parse(content); } catch { b.miss(repo, path, "the catalogue file is not valid YAML"); return 0; }
  let found = 0;
  for (const d of Array.isArray(docs) ? docs : [docs]) {
    const kind = clean(obj(d)["kind"]).toLowerCase() || "component";
    const meta = obj(obj(d)["metadata"]), spec = obj(obj(d)["spec"]);
    const name = clean(meta["name"]), namespace = clean(meta["namespace"]).toLowerCase() || "default";
    const source = (needle: string): MapSource => ({ repo, path, line: needle ? lineOf(content, needle) : 0, date });
    const names = (v: unknown, as: string, from: string | null, link: MapLinkKind): void => {
      if (v === undefined || v === null) return;
      const ref = entityRef(v, as, namespace);
      if (ref) b.pending.push({ ref: clean(ref), from, kind: link, source: source(String(v)) });
      else b.miss(repo, path, `a ${as} reference is not understood`);
    };
    if (kind === "component") names(spec["system"], "system", null, "provides");
    if (kind !== "domain" && kind !== "system") continue;
    if (!name) { b.miss(repo, path, `a ${kind} entry has no name`); continue; }
    found++;
    const id = b.capability(name, spec["owner"], source(name), { from: "catalogue", level: kind });
    b.link(b.node(repoNode(repo, date)), id, "declares", source(name));
    const ref = `${kind}:${namespace}/${name}`.toLowerCase();
    b.entries.set(ref, [...(b.entries.get(ref) ?? []), id]);
    if (kind === "system") names(spec["domain"], "domain", id, "contains");
    else names(spec["subdomainOf"], "domain", id, "contains");
  }
  return found;
}

function declared(b: Builder, repo: RepoRef, repos: readonly RepoRef[], content: string, date: string | null): number {
  let doc: Record<string, unknown>;
  try { doc = obj(JSON.parse(content)); } catch { b.miss(repo.name, CAPABILITIES_FILE, "the list is not valid JSON"); return 0; }
  const list = doc["capabilities"];
  if (doc["v"] !== 1 || !Array.isArray(list)) { b.miss(repo.name, CAPABILITIES_FILE, 'the list is not in the form { "v": 1, "capabilities": [] }'); return 0; }
  for (const row of list) {
    const entry = obj(row), name = clean(entry["name"]);
    if (!name) { b.miss(repo.name, CAPABILITIES_FILE, "a capability has no name"); continue; }
    const source: MapSource = { repo: repo.name, path: CAPABILITIES_FILE, line: lineOf(content, JSON.stringify(entry["name"])), date };
    const id = b.capability(name, entry["owner"], source, { from: "declared list" });
    b.link(b.node(repoNode(repo.name, date)), id, "declares", source);
    const members = entry["repositories"] === undefined ? [repo.name] : entry["repositories"];
    if (!Array.isArray(members)) { b.miss(repo.name, CAPABILITIES_FILE, `the repositories of ${name} are not a list`); continue; }
    for (const m of members) {
      const hit = repos.find((r) => r.name === m) ?? repos.find((r) => r.identity === m);
      if (hit) b.link(b.node(repoNode(hit.name)), id, "provides", source);
      else b.miss(repo.name, CAPABILITIES_FILE, `${name} names the repository ${clean(m) || "(not a name)"}, which is not in this map`);
    }
  }
  return list.length;
}

function capabilities(b: Builder, repo: RepoRef, repos: readonly RepoRef[], files: Committed): void {
  let found = 0;
  const before = b.unread.length;
  for (const path of files.paths) {
    const list = path === CAPABILITIES_FILE;
    if (!list && !/^catalog-info\.ya?ml$/.test(basename(path))) continue;
    const content = files.read(path);
    if (content === null) b.miss(repo.name, path, "the file could not be read");
    else found += list ? declared(b, repo, repos, content, files.date) : catalogue(b, repo.name, path, content, files.date);
  }
  if (!files.paths.includes(CAPABILITIES_FILE) && existsSync(join(repo.dir, CAPABILITIES_FILE))) b.miss(repo.name, CAPABILITIES_FILE, "the list is not committed, so it was not read");
  if (!found && b.unread.length === before) b.miss(repo.name, null, "no capability is declared in the committed files");
}

/** The line of the ship journal that last carries this id, 0 when it cannot be found. */
function journalLine(file: string, id: string): number {
  try {
    const rows = readFileSync(file, "utf8").split("\n");
    for (let i = rows.length - 1; i >= 0; i--) {
      try { if ((JSON.parse(rows[i]!) as { id?: unknown }).id === id) return i + 1; } catch { /* a torn row */ }
    }
  } catch { /* no line */ }
  return 0;
}

function artifacts(b: Builder, repo: string, dir: string, lines: readonly ReadLine[]): void {
  const file = shipFile(dir);
  let moves = 0;
  for (const s of standings(lines)) {
    if (s.state === "empty") continue;
    moves++;
    const target = clean(s.target), environment = clean(s.environment);
    if (s.state !== "live") { b.miss(repo, "ship.jsonl", `what is live in ${environment} of ${target} is not known: the newest deploy is ${s.state}`); continue; }
    const source: MapSource = { repo, path: "ship.jsonl", line: journalLine(file, s.deploy), date: s.at };
    const name = `${target}/${environment}`;
    const commit = clean(s.commit) || null, digest = clean(s.image_digest) || null;
    if (!commit) b.miss(repo, "ship.jsonl", `the commit live in ${environment} of ${target} is not recorded`);
    const artifact = b.node({ id: mapId("artifact", repo, name), kind: "artifact", name, repo, source, detail: { target, environment, commit, image_digest: digest, deploy: clean(s.deploy), rehearsal: s.rehearsal ? "yes" : "no" } });
    const env = b.node({ id: mapId("environment", repo, environment), kind: "environment", name: environment, repo, source, detail: { target, environment } });
    b.link(artifact, b.node(repoNode(repo)), "built_from", source);
    b.link(artifact, env, "deployed_to", source);
  }
  if (!moves) b.miss(repo, "ship.jsonl", "no deploy is recorded on this machine");
}

function journeys(b: Builder, repo: RepoRef, hasRecord: boolean, env: NodeJS.ProcessEnv): void {
  let content: string;
  try { content = readFileSync(join(repo.dir, JOURNEYS_FILE), "utf8"); }
  catch (e) {
    b.miss(repo.name, JOURNEYS_FILE, (e as NodeJS.ErrnoException).code === "ENOENT" ? "no journeys file in this checkout" : "the journeys file could not be read");
    return;
  }
  // Without a ship record there is no confirmation to read, and asking for one would create the record.
  if (!hasRecord) { b.miss(repo.name, JOURNEYS_FILE, "this machine has no record of who confirmed these journeys"); return; }
  const state = journeysState(repo.dir, env);
  if (state.say === `${JOURNEYS_FILE} could not be read.`) { b.miss(repo.name, JOURNEYS_FILE, "the journeys file could not be read"); return; }
  for (const j of state.journeys) {
    const id = clean(j.id);
    if (j.state !== "confirmed") {
      b.miss(repo.name, JOURNEYS_FILE, j.state === "changed" ? `the journey ${id} changed since it was confirmed, or its check is missing` : `the journey ${id} is not confirmed on this machine`);
      continue;
    }
    const source: MapSource = { repo: repo.name, path: JOURNEYS_FILE, line: lineOf(content, JSON.stringify(j.id)), date: j.at };
    const node = b.node({ id: mapId("journey", repo.name, id), kind: "journey", name: clean(j.words) || id, repo: repo.name, source, detail: { journey: id, confirmed_by: clean(j.by) || null, type: j.kind, counts: j.counts ? "yes" : "no" } });
    b.link(b.node(repoNode(repo.name)), node, "contains", source);
  }
}

export function businessMap(repos: readonly RepoRef[], o: { env?: NodeJS.ProcessEnv; records?: boolean } = {}): MapPart {
  const env = o.env ?? process.env, b = new Builder();
  for (const repo of repos) {
    try {
      const files = committedFiles(repo.dir);
      if (files) capabilities(b, repo, repos, files);
      else b.miss(repo.name, null, "no readable commit, so no capability was read");
    } catch { b.miss(repo.name, null, "the capabilities could not be read"); }
    // The ship journal and journey confirmations are this machine's own records, keyed by address and not by organisation.
    if (o.records === false) { b.miss(repo.name, null, "deployed artifacts and journeys are shown on the machine itself only"); continue; }
    let hasRecord = false;
    try {
      // recordDir only names the folder; nothing is created for a repository that has no record.
      const dir = recordDir(repoId(repo.dir), env);
      hasRecord = existsSync(shipFile(dir));
      const journal = readShipJournal(dir);
      if (!journal.complete) b.miss(repo.name, "ship.jsonl", "the ship record has lines that could not be read or checked, so what is live may be out of date");
      artifacts(b, repo.name, dir, journal.lines);
    } catch { b.miss(repo.name, "ship.jsonl", "the ship record could not be read"); }
    try { journeys(b, repo, hasRecord, env); }
    catch { b.miss(repo.name, JOURNEYS_FILE, "the journeys could not be read"); }
  }
  // A catalogue entry may name one that another repository declares, so names are resolved after every repository was read.
  for (const p of b.pending) {
    const hits = b.entries.get(p.ref);
    if (!hits) { b.miss(p.source.repo, p.source.path, `${p.ref} is named but no catalogue read here declares it`); continue; }
    for (const hit of hits) {
      if (p.from === null) b.link(b.node(repoNode(p.source.repo, p.source.date)), hit, p.kind, p.source);
      else b.link(hit, p.from, p.kind, p.source);
    }
  }
  return b.part();
}
