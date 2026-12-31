import type { MapPart, RepoRef } from "./edges.ts";

export function databaseMap(repos: readonly RepoRef[]): MapPart {
  return { nodes: [], links: [], unread: repos.map((r) => ({ repo: r.name, path: null, why: "not available" })) };
}
