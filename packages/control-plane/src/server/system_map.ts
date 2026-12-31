// The system map for one reader: what the four map readers find in the code repositories that reader may open. The permission check and the audit row are
// Knowledge.overCode (loki-ts/src/knowledge/knowledge.ts), so a repository the reader may not open is never handed to a reader of the map.
import { realpathSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { businessMap } from "../../../../loki-ts/src/knowledge/business_map.ts";
import { databaseMap } from "../../../../loki-ts/src/knowledge/databases.ts";
import { knownMapPart, type MapLink, type MapNode, type MapPart, type MapUnread, type RepoRef } from "../../../../loki-ts/src/knowledge/edges.ts";
import { infrastructureMap } from "../../../../loki-ts/src/knowledge/infrastructure.ts";
import { DATA_NOTICE, type Knowledge } from "../../../../loki-ts/src/knowledge/knowledge.ts";
import type { Who } from "../../../../loki-ts/src/knowledge/access.ts";
import { LOCAL } from "../../../../loki-ts/src/knowledge/store.ts";
import { pipelineMap } from "../../../../loki-ts/src/knowledge/pipelines.ts";

export interface SystemMapAnswer extends MapPart { notice: string; repos: string[] }

const READERS: readonly [string, (repos: readonly RepoRef[], o?: { records?: boolean }) => MapPart][] = [
  ["Capabilities, artifacts and journeys", businessMap], ["Databases", databaseMap], ["Infrastructure", infrastructureMap], ["Pipelines", pipelineMap],
];

/** Where a repository lies on the Hub's machine is not part of the answer. */
function placeless(dirs: readonly string[]): (text: string) => string {
  const all = dirs.flatMap((d) => { try { return [d, realpathSync(d)]; } catch { return [d]; } }).filter((d) => d.length > 1);
  const longest = [...new Set(all)].sort((a, b) => b.length - a.length);
  return (text) => longest.reduce((t, d) => t.split(`${d}/`).join("").split(d).join("."), text);
}
const relative = (path: string): string => (isAbsolute(path) ? basename(path) : path);
/** A reason may quote a file of the machine: only its last name is kept. */
const shortPaths = (why: string): string => why.replace(/(^|[\s("'=:])\/(?:[^\s/"':()]+\/)+(?=[^\s/"':()])/g, "$1");

/** One map from the parts, holding only what was read in the repositories given. */
function joined(repos: readonly RepoRef[], late: readonly { repo: string; why: string }[], records: boolean): MapPart {
  const names = new Set(repos.map((r) => r.name));
  const nodes = new Map<string, MapNode>(), links = new Map<string, MapLink>(), unread = new Map<string, MapUnread>();
  const named = new Map<string, MapNode>();
  const miss = (u: MapUnread): void => { unread.set(JSON.stringify([u.repo, u.path, u.why]), u); };
  for (const l of late) miss({ repo: l.repo, path: null, why: l.why });
  for (const [what, read] of repos.length ? READERS : []) {
    let part: MapPart;
    try {
      part = read(repos, { records });
    } catch {
      for (const r of repos) miss({ repo: r.name, path: null, why: `${what} could not be read` });
      continue;
    }
    for (const n of part.nodes) {
      if (!names.has(n.source.repo)) { if (n.kind === "repository") named.set(n.id, n); continue; }
      const had = nodes.get(n.id);
      if (!had || (had.source.date === null && n.source.date !== null)) nodes.set(n.id, n);
    }
    for (const l of part.links) if (names.has(l.source.repo)) links.set(JSON.stringify([l.from, l.to, l.kind, l.source.repo, l.source.path, l.source.line]), l);
    for (const u of part.unread) if (names.has(u.repo)) miss(u);
  }
  // a repository that a readable file names is shown by that name alone, cited to the file that names it
  for (const l of links.values()) {
    for (const id of [l.from, l.to]) {
      const other = named.get(id);
      if (other && !nodes.has(id)) nodes.set(id, { id, kind: "repository", name: other.name, repo: other.repo, source: l.source });
    }
  }
  return knownMapPart({ nodes: [...nodes.values()], links: [...links.values()], unread: [...unread.values()] });
}

export function systemMap(k: Knowledge, who: Who): SystemMapAnswer {
  return k.overCode("system map", who, (repos, late) => {
    const part = joined(repos, late, who.asker === LOCAL && !who.run); // machine records go to its own person only
    const clean = placeless([...repos.map((r) => r.dir), k.store.dir]);
    const value = JSON.parse(JSON.stringify(part), (_key, v: unknown) => (typeof v === "string" ? clean(v) : v)) as MapPart;
    for (const x of [...value.nodes, ...value.links]) x.source.path = relative(x.source.path);
    for (const u of value.unread) {
      u.why = shortPaths(u.why);
      if (u.path !== null) u.path = relative(u.path);
    }
    return { value: { notice: DATA_NOTICE, repos: repos.map((r) => r.name), ...value }, rows: value.nodes.length };
  });
}
