// Workspaces: the order of the repos, where their checkouts are, and which `after` edges the checkouts imply. No model call, no files written.
// Ported from the infer part of autonomy/lib/workspace.py.

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { duplicateKey } from "../util/knowledge.ts";
import { redactSecrets } from "../util/redact.ts";
import { safeGit } from "../util/safe_git.ts";
import { declaredBy, dependencyEvidence, rootPackages, type Declared } from "../knowledge/edges.ts";
import { resourceEvidence, type ResourceDeclaration, type SharedResource } from "../knowledge/edges.ts";
import type { RepoEntry, Workspace, WorkspaceCheck } from "./config.ts";

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** The original environment names are public. Ambiguous names must stop before they can overwrite one another. */
export const workspaceKey = (repo: string): string => repo.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
export const REF_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
export const slugOf = (repo: string): string => repo.replace(/\//g, "__");

const expand = (p: string): string => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const read = (p: string): string | null => { try { return readFileSync(p, "utf8"); } catch { return null; } };

/** A workspace check is an operator-owned script with one exact result line. */
export function workspaceCheckError(check: WorkspaceCheck): string | null {
  const { script, assertion } = check;
  if (typeof script !== "string" || !script || script.startsWith("-") || script.includes("\\") || script.split("/").some((s) => !s || s === "." || s === "..") || /[\0\r\n]/.test(script)) return "script must be a file path inside the home repository";
  if (typeof assertion !== "string" || !assertion.trim() || assertion !== assertion.trim() || /[\0\r\n]/.test(assertion) || assertion.length > 256) return "assertion must be one line of 1 to 256 characters";
  return null;
}

/** Repo entries ordered so every `after` predecessor comes first. Throws on an unknown after entry, a duplicate repo or a cycle. */
export function orderRepos(ws: Workspace): RepoEntry[] {
  const entries = [...(ws.repos ?? [])];
  const names = entries.map((e) => e.repo);
  if (!entries.length) throw new Error("workspace needs at least one repository");
  if (new Set(names).size !== names.length) throw new Error("duplicate repo in workspace");
  const keys = new Map<string, string>(), dirs = new Set<string>();
  for (const e of entries) {
    if (typeof e.repo !== "string" || !REPO_RE.test(e.repo) || e.repo.split("/").some((s) => s === "." || s === "..")) throw new Error(`repo must be owner/name, got ${JSON.stringify(e.repo)}`);
    const key = workspaceKey(e.repo);
    if (keys.has(key)) throw new Error(`${e.repo} and ${keys.get(key)} both map to LOKI_WS_DIR_${key}`);
    keys.set(key, e.repo);
    const dir = checkoutOf(e);
    let real = dir;
    try { real = realpathSync(dir); } catch { /* a clone may still be needed */ }
    if (dirs.has(real)) throw new Error(`two workspace repositories use the same checkout: ${real}`);
    dirs.add(real);
    for (const d of e.after ?? []) if (!names.includes(d)) throw new Error(`${e.repo}: unknown after repo ${d}`);
  }
  const { proof, compatibility } = ws.integration ?? {};
  for (const [key, check] of Object.entries({ proof, compatibility })) if (check) {
    const why = workspaceCheckError(check);
    if (why) throw new Error(`integration.${key}.${why}`);
  }
  if (compatibility && compatibility.script === proof?.script) throw new Error("integration.compatibility.script must differ from integration.proof.script");
  if (ws.integration?.command !== undefined && !ws.integration.command.trim()) throw new Error("integration.command must not be blank");
  if (proof) {
    const essential = proof.essential ?? [];
    if ((proof.essential && !essential.length) || new Set(essential).size !== essential.length || essential.some((id) => !names.includes(id))) throw new Error("integration.proof.essential must name distinct workspace members by owner/name");
  }
  return orderByDependencies(entries);
}

/** Stable topological order for already validated identities and dependencies. No filesystem access. */
export function orderByDependencies(entries: RepoEntry[]): RepoEntry[] {
  const done = new Set<string>(), ordered: RepoEntry[] = [];
  let remaining = entries;
  while (remaining.length) {
    const ready = remaining.filter((e) => (e.after ?? []).every((d) => done.has(d)));
    if (!ready.length) throw new Error(`cycle in \`after\`: ${remaining.map((e) => e.repo).join(", ")}`);
    for (const e of ready) { ordered.push(e); done.add(e.repo); }
    remaining = remaining.filter((e) => !ready.includes(e));
  }
  return ordered;
}

/** Where the checkout of a repo is, or goes when Loki clones it: the entry's path, else ~/.loki/repos/<slug>. */
export const checkoutOf = (e: RepoEntry): string => (e.path ? resolve(expand(e.path)) : join(homedir(), ".loki", "repos", slugOf(e.repo)));

/** repo -> absolute local checkout or null. */
export function localRoots(entries: RepoEntry[]): Record<string, string | null> {
  const roots: Record<string, string | null> = {};
  for (const e of entries) {
    const root = checkoutOf(e);
    roots[e.repo] = isDir(root) ? root : null;
  }
  return roots;
}

/** Review only. An empty list means the member was checked, an absent list means unknown. */
export function resourceImpact(ws: Workspace, change: SharedResource, declarations: ReadonlyMap<string, readonly ResourceDeclaration[]>) {
  return resourceEvidence(change, orderRepos(ws).map(entry => entry.repo), declarations);
}

const SCAN_MAX_BYTES = 262144;
const SPEC_KEY = /["']?(?:inputSpec|input|target)["']?\s*[:=]\s*["']?([^"',\s}]+)/g;
const GEN_CONFIG = /^(openapitools\.json|openapi-generator.*\.(?:ya?ml|json)|orval\.config\.\w+|\.orvalrc(?:\.\w+)?)$/;

/** Only committed source evidence can suggest ordering. Keep possible and ambiguous callers visible for review. */
function importEvidence(roots: Record<string, string | null>) {
  const repos = Object.entries(roots).flatMap(([name, dir]) => dir ? [{ name, dir }] : []);
  const sources = new Map<string, Declared>();
  for (const { name, dir } of repos) {
    const d = declaredBy(dir);
    sources.set(name, { provides: d.provides, imports: d.imports, http: d.http, incomplete: d.incomplete, unavailable: d.unavailable,
      uses: [], services: [], catalogueOwner: null });
  }
  return dependencyEvidence(repos, [], sources, repos.length !== Object.keys(roots).length || [...sources.values()].some(d => d.unavailable));
}

function openapiEvidence(root: string, roots: Record<string, string | null>): Record<string, string> {
  const found: Record<string, string> = {};
  let names: string[];
  try { names = readdirSync(root).sort(); } catch { return found; }
  const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
  for (const fn of names) {
    const path = join(root, fn);
    if (!GEN_CONFIG.test(fn)) continue;
    try { const st = lstatSync(path); if (!st.isFile() || st.size > SCAN_MAX_BYTES) continue; } catch { continue; }
    const lines = (read(path) ?? "").split(/\r?\n/);
    lines.forEach((line, i) => {
      for (const m of line.matchAll(SPEC_KEY)) {
        const val = m[1]!;
        if (val.includes("://")) continue;
        const target = real(join(root, val));
        for (const [o, oroot] of Object.entries(roots)) {
          if (oroot && !(o in found) && real(oroot) !== real(root) && (target + sep).startsWith(real(oroot) + sep)) found[o] = `${fn}:${i + 1} (spec ${val})`;
        }
      }
    });
  }
  return found;
}

/** AsyncAPI 3 can expose a consumer outside the build graph. Inspect only literal
 * addresses and local channel references in a committed root asyncapi.json. */
function eventOperations(doc: Record<string, unknown> | null) {
  const obj = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  const name = (v: unknown): v is string => typeof v === "string" && /^[\w][\w.-]{0,99}$/.test(v) && redactSecrets(v) === v;
  const address = (v: unknown): v is string => typeof v === "string" && /^[\w][\w./-]{0,99}$/.test(v) && redactSecrets(v) === v;
  if (!doc || typeof doc.asyncapi !== "string" || !/^3\.\d+\.\d+$/.test(doc.asyncapi)) return [];
  const channels = obj(doc.channels), ops = Object.entries(obj(doc.operations));
  if (ops.length > 128) return [];
  return ops.flatMap(([id, value]) => {
    const op = obj(value), ref = obj(op.channel).$ref;
    if (!name(id) || (op.action !== "send" && op.action !== "receive") || typeof ref !== "string" || !ref.startsWith("#/channels/")) return [];
    const key = ref.slice("#/channels/".length);
    if (!name(key) || !Object.hasOwn(channels, key)) return [];
    const channel = obj(channels[key]), topic = channel.address;
    if (!address(topic) || "$ref" in channel || "$ref" in op) return [];
    return [{ id, topic, sends: op.action === "send" }];
  });
}

/** History and matching channel names are reasons to review, never an execution
 * order or proof of delivery. Both views use the same bounded Git reader. */
export function reviewSources(roots: Record<string, string | null>, proposed: Record<string, string[]>, affected?: ReadonlySet<string>) {
  const leads: string[] = [];
  const members = new Map<string, string | null>();
  for (const [repo, root] of Object.entries(roots)) if (root) try {
    const dir = realpathSync(root), metadata = lstatSync(join(dir, ".git"));
    if (metadata.isFile() || metadata.isDirectory()) members.set(dir, members.has(dir) ? null : repo);
  } catch { /* No local history for this member. */ }
  // No fetching missing objects, replacement refs, worktree writes or configuration execution.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" };
  const git = (dir: string, ...args: string[]) =>
    safeGit(dir, ["--no-replace-objects", "--literal-pathspecs", ...args], { env, maxBuffer: SCAN_MAX_BYTES, timeout: 2000 });
  const current = (dir: string) => {
    const [top, id] = git(dir, "rev-parse", "--show-toplevel", "HEAD").trimEnd().split("\n");
    if (top !== dir || !id || !/^[a-f0-9]{40,64}$/.test(id)) return null;
    git(dir, "diff-index", "--quiet", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", id, "--");
    return id;
  };
  const json = (dir: string, rev: string, file: string): Record<string, unknown> | null => {
    const blob = /^100(?:644|755) blob ([a-f0-9]{40,64}) +(\d+)\t([^\0]+)\0$/.exec(git(dir, "ls-tree", "-lz", rev, "--", file));
    if (!blob || blob[3] !== file || Number(blob[2]) > SCAN_MAX_BYTES) return null;
    const text = git(dir, "cat-file", "blob", blob[1]!);
    if (duplicateKey(text) !== null) return null;
    const data = JSON.parse(text);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  };
  for (const [dir, repo] of members) if (repo) try {
    // Only the current single-parent commit, with one unambiguous root JSON generator removal.
    const [commit, ...names] = git(dir, "diff-tree", "--no-ext-diff", "--no-textconv", "--no-renames",
      "--diff-filter=D", "--name-only", "--format=%H %P", "HEAD", "--").split("\n");
    const old = /^([a-f0-9]{40,64}) ([a-f0-9]{40,64})$/.exec(commit ?? "");
    const removed = names.filter((name) => GEN_CONFIG.test(name) && /^[\w.-]+\.json$/.test(name));
    const config = removed[0];
    if (!old || !config || removed.length !== 1 || lstatSync(join(dir, config), { throwIfNoEntry: false }) || current(dir) !== old[1]) continue;
    const input = json(dir, old[2]!, config)?.inputSpec;
    if (typeof input !== "string" || input.length > 256) continue;
    const m = /^\.\.\/(\w[\w.-]*)\/((?:\w[\w.-]*\/)*\w[\w.-]*\.json)$/.exec(input);
    if (!m) continue;
    const provider = resolve(dir, "..", m[1]!), target = members.get(provider);
    if (!target || target === repo || proposed[repo]?.includes(target)) continue;
    const tip = current(provider);
    if (!tip) continue;
    const doc = json(provider, tip, m[2]!);
    if (!doc || typeof doc.openapi !== "string" || !/^3\.\d+\.\d+$/.test(doc.openapi) ||
        !doc.paths || typeof doc.paths !== "object" || !Object.keys(doc.paths).some((p) => p.startsWith("/"))) continue;
    leads.push(`${repo}@${old[2]!.slice(0, 12)}/${config} pointed to a path matching ${target}@${tip.slice(0, 12)}/${m[2]}`);
  } catch { /* Missing objects, dirty checkouts and malformed documents are not leads. */ }
  const topics = new Map<string, { senders: string[]; receivers: string[]; earlier: string[]; relevant: boolean }>();
  const file = "asyncapi.json";
  const unread: string[] = []; // skipped members are named, so "no matching sender" is never the only word on them
  for (const [dir, repo] of members) if (repo) try {
    if (!lstatSync(join(dir, file), { throwIfNoEntry: false })?.isFile()) continue;
    let head: string | null;
    try { head = current(dir); } catch { unread.push(`${repo}: checkout not read (uncommitted changes or unreadable)`); continue; }
    if (!head) continue;
    const ops = eventOperations(json(dir, head, file));
    if (!ops.length) continue;
    const record = (topic: string, side: "senders" | "receivers" | "earlier", source: string) => {
      const row = topics.get(topic) ?? { senders: [], receivers: [], earlier: [], relevant: false };
      row[side].push(source);
      row.relevant ||= !affected || affected.has(repo);
      topics.set(topic, row);
    };
    const source = (rev: string, id: string) => `${repo}@${rev.slice(0, 12)}/${file}#/operations/${id}`;
    const sends = new Map<string, string>();
    for (const op of ops) {
      record(op.topic, op.sends ? "senders" : "receivers", source(head, op.id));
      if (op.sends) sends.set(op.id, op.topic);
    }
    if (!sends.size) continue;
    const parents = git(dir, "rev-list", "-1", "--parents", head).trim().split(" ");
    if (parents.length !== 2) continue;
    const parent = parents[1]!;
    for (const old of eventOperations(json(dir, parent, file))) {
      const next = sends.get(old.id);
      if (old.sends && next && next !== old.topic) record(old.topic, "earlier", source(parent, old.id) + " now sends " + next);
    }
  } catch { /* Missing history or malformed documents supply no new evidence. */ }
  const events: string[] = [];
  for (const [topic, row] of topics) {
    if (!row.relevant || !row.receivers.length) continue;
    const senders = row.senders.length > 1 ? "ambiguous senders " + row.senders.join(", ") : row.senders[0] ?? "no matching sender found";
    const earlier = row.earlier.length ? ". Earlier sender: " + row.earlier.join(", ") : "";
    events.push(`Event ${topic}: ${senders}. Check receivers ${row.receivers.join(", ")}${earlier}. Confirm the broker and delivery independently.`);
  }
  return { leads, events, unread };
}

/** Proposed `after` lists and the evidence for each inferred edge, from manifests, imports and generator configs. */
export function inferEdges(entries: RepoEntry[], roots: Record<string, string | null>): { proposed: Record<string, string[]>; evidence: Record<string, string>; review: string[] } {
  const ids: Record<string, Set<string>> = {};
  const packages = new Map(entries.map(({ repo }) => [repo, roots[repo] ? rootPackages(roots[repo]!) : { provides: [], uses: [] }]));
  const counts = new Map<string, number>();
  for (const p of packages.values()) for (const id of new Set(p.provides)) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const [repo, p] of packages) ids[repo] = new Set(p.provides.filter((id) => counts.get(id) === 1));
  const proposed: Record<string, string[]> = {}, evidence: Record<string, string> = {};
  const imports = importEvidence(roots);
  const review: string[] = [];
  for (const e of entries) {
    const repo = e.repo, root = roots[repo];
    if (!root) { proposed[repo] = [...(e.after ?? [])]; continue; }
    const toks = packages.get(repo)!.uses, deps = [...(e.after ?? [])];
    const others: Record<string, Set<string>> = {};
    for (const x of entries) if (x.repo !== repo) others[x.repo] = ids[x.repo]!;
    const imp = new Map(imports.filter(row => row.from === repo && row.kind === "package").map(row => [row.to, row]));
    const api = openapiEvidence(root, Object.fromEntries(Object.keys(others).map((o) => [o, roots[o] ?? null])));
    for (const o of Object.keys(others)) {
      if (deps.includes(o)) continue;
      if (toks.some((t) => ids[o]!.has(t))) { deps.push(o); evidence[`${repo}\u0000${o}`] = "manifest dependency"; }
      else if (o in api) { deps.push(o); evidence[`${repo}\u0000${o}`] = api[o]!; }
      else if (imp.has(o)) {
        const row = imp.get(o)!;
        deps.push(o);
        evidence[`${repo}\u0000${o}`] = `${row.path}:${row.line} (imports ${row.name})`;
      }
    }
    proposed[repo] = deps;
  }
  for (const row of imports) if (row.kind === "unresolved" && (row.http || !proposed[row.from]?.includes(row.to))) {
    const where = row.line ? ` (${row.path}:${row.line})` : "";
    review.push(`${row.from}${row.to && row.to !== row.from ? " -> " + row.to : ""}: ${row.name}${where}`);
  }
  return { proposed, evidence, review };
}

/** Project declared service contracts to repo edges. Several services may share
 * one checkout. Keep evidence per contract, but only one ordering edge per pair. */
export function factoryDependencies(
  repos: readonly string[],
  services: Record<string, { repo: string; consumes?: readonly string[] }>,
  contracts: Record<string, { source: string }>,
) {
  const deps = new Map(repos.map(repo => [repo, new Set<string>()]));
  const uniq = new Map<string, { from: string; to: string; contract: string }>();
  for (const { repo: to, consumes } of Object.values(services)) {
    for (const contract of consumes ?? []) {
      const def = Object.hasOwn(contracts, contract) && contracts[contract];
      const from = def && Object.hasOwn(services, def.source) && services[def.source]?.repo;
      if (!from || !deps.has(from) || !deps.has(to)) throw new Error("Unresolved application contract");
      if (from === to) continue;
      deps.get(to)!.add(from);
      uniq.set(JSON.stringify([from, to, contract]), { from, to, contract });
    }
  }
  const edges = [...uniq.keys()].sort().map(k => uniq.get(k)!);
  return { edges, dependencies: Object.fromEntries(repos.map(r => [r, [...deps.get(r)!].sort()])) };
}
