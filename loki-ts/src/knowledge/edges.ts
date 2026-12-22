// Which repository calls which, and who owns what, read from what the repositories declare: package manifests, OpenAPI and protobuf contracts, a service
// catalogue file (catalog-info.yaml) where there is one, and a traces file (service to service calls) where a person connected one. Nothing is inferred
// from names alone, and every edge cites the file and line that declares it.
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { safeGit } from "../util/safe_git.ts";

export interface RepoRef {
  name: string;
  dir: string;
}
export type EdgeKind = "package" | "openapi" | "protobuf" | "catalogue" | "trace";
/** `from` calls or uses `to`. */
export interface Edge {
  from: string;
  to: string;
  kind: EdgeKind;
  /** The package, contract or service that joins them. */
  name: string;
  path: string;
  line: number;
}
interface Named {
  /** Ecosystem and name, so a Python package never matches a JavaScript one of the same name. */
  key: string;
  path: string;
  line: number;
}
export interface Declared {
  provides: Named[];
  uses: Named[];
  /** The owner a catalogue file names, if any. */
  catalogueOwner: string | null;
  /** The service names a catalogue file gives this repository. */
  services: string[];
}

const MAX_BYTES = 2_000_000;
const SKIP = /(^|\/)(node_modules|vendor|dist|build|third_party|\.loki)\//;
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const pyName = (s: string): string => s.toLowerCase().replace(/[-_.]+/g, "-");

export function lineOf(content: string, needle: string): number {
  const i = content.indexOf(needle);
  return i < 0 ? 1 : content.slice(0, i).split("\n").length;
}

function trackedFiles(dir: string): string[] {
  try {
    return safeGit(dir, ["ls-files", "-z"]).split("\0").filter((f) => f !== "" && !SKIP.test(f));
  } catch {
    return [];
  }
}
function read(dir: string, path: string): string | null {
  try {
    const abs = join(dir, path);
    if (statSync(abs).size > MAX_BYTES) return null;
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}
const parsed = (parse: (s: string) => unknown, content: string): Obj => {
  try {
    return obj(parse(content));
  } catch {
    return {};
  }
};
const yaml = (s: string): unknown => Bun.YAML.parse(s);
const toml = (s: string): unknown => Bun.TOML.parse(s);

function manifest(path: string, content: string, out: Declared): void {
  const provide = (key: string, needle: string): void => void out.provides.push({ key, path, line: lineOf(content, needle) });
  const use = (key: string, needle: string): void => void out.uses.push({ key, path, line: lineOf(content, needle) });
  const file = basename(path);
  if (file === "package.json") {
    const j = parsed(JSON.parse, content);
    if (text(j.name)) provide(`npm:${text(j.name)}`, `"${text(j.name)}"`);
    for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const n of Object.keys(obj(j[k]))) use(`npm:${n}`, `"${n}"`);
    }
  } else if (file === "go.mod") {
    const mod = /^module\s+(\S+)/m.exec(content)?.[1];
    if (mod) provide(`go:${mod}`, mod);
    for (const m of content.matchAll(/^\s*(?:require\s+)?([\w.-]+(?:\/[\w.~-]+)+)\s+v\S+/gm)) use(`go:${m[1]}`, m[1]!);
  } else if (file === "pyproject.toml") {
    const j = parsed(toml, content);
    const project = obj(j.project);
    const poetry = obj(obj(j.tool).poetry);
    const name = text(project.name) || text(poetry.name);
    if (name) provide(`py:${pyName(name)}`, name);
    const wanted = [...list(project.dependencies), ...Object.values(obj(project["optional-dependencies"])).flatMap(list)].map(text);
    for (const d of wanted) {
      const n = /^[A-Za-z0-9][\w.-]*/.exec(d)?.[0];
      if (n) use(`py:${pyName(n)}`, d);
    }
    for (const n of Object.keys(obj(poetry.dependencies))) use(`py:${pyName(n)}`, n);
  } else if (/^requirements[\w.-]*\.txt$/.test(file)) {
    for (const m of content.matchAll(/^([A-Za-z0-9][\w.-]*)/gm)) use(`py:${pyName(m[1]!)}`, m[1]!);
  } else if (file === "Cargo.toml") {
    const j = parsed(toml, content);
    const name = text(obj(j.package).name);
    if (name) provide(`cargo:${name}`, `"${name}"`);
    for (const k of ["dependencies", "dev-dependencies", "build-dependencies"]) {
      for (const n of Object.keys(obj(j[k]))) use(`cargo:${n}`, n);
    }
  } else if (file === "pom.xml") {
    const own = content.replace(/<(dependencies|dependencyManagement|build|parent|profiles)>[\s\S]*?<\/\1>/g, "");
    const parent = /<parent>[\s\S]*?<groupId>\s*([^<\s]+)/.exec(content)?.[1] ?? "";
    const artifact = /<artifactId>\s*([^<\s]+)/.exec(own)?.[1];
    if (artifact) provide(`maven:${/<groupId>\s*([^<\s]+)/.exec(own)?.[1] ?? parent}:${artifact}`, `<artifactId>${artifact}`);
    for (const m of content.matchAll(/<dependency>\s*<groupId>\s*([^<\s]+)\s*<\/groupId>\s*<artifactId>\s*([^<\s]+)/g)) use(`maven:${m[1]}:${m[2]}`, m[2]!);
  }
}

/** `openapi:<title>` for a file that is an OpenAPI document, else null. */
function openapiKey(content: string): string | null {
  if (!/^\s*["']?(openapi|swagger)["']?\s*:/m.test(content)) return null;
  const j = parsed(content.trimStart().startsWith("{") ? JSON.parse : yaml, content);
  const title = text(obj(j.info).title).trim();
  return title && (text(j.openapi) || text(j.swagger) || typeof j.swagger === "number") ? `openapi:${title.toLowerCase()}` : null;
}
const GENERATOR = /^(openapitools\.json|openapi-?generator[\w.-]*\.(ya?ml|json)|orval\.config\.\w+|\.orvalrc(\.\w+)?|openapi-ts\.config\.\w+)$/;

/** What one checkout declares: what it publishes, what it uses, and what a catalogue file says of it. Tracked files only. */
export function declaredBy(dir: string): Declared {
  const out: Declared = { provides: [], uses: [], catalogueOwner: null, services: [] };
  const files = trackedFiles(dir);
  const specs = new Map<string, string>();
  const generated = new Set<string>();
  const outside: { path: string; line: number; target: string }[] = [];
  for (const path of files) {
    const file = basename(path);
    const ext = file.slice(file.lastIndexOf(".") + 1);
    if (/^(package\.json|go\.mod|pyproject\.toml|requirements[\w.-]*\.txt|Cargo\.toml|pom\.xml)$/.test(file)) {
      manifest(path, read(dir, path) ?? "", out);
    } else if (/^catalog-info\.ya?ml$/.test(file)) {
      catalogue(path, read(dir, path) ?? "", out);
    } else if (ext === "proto") {
      proto(path, read(dir, path) ?? "", out);
    }
    if (GENERATOR.test(file)) {
      const content = read(dir, path) ?? "";
      for (const m of content.matchAll(/["']?(?:inputSpec|input|target)["']?\s*[:=]\s*["']?([^"',\s}]+)/g)) {
        const at = resolve(dir, dirname(path), m[1]!);
        const rel = relative(dir, at);
        if (!m[1]!.includes("://") && !rel.startsWith("..")) generated.add(rel);
        else outside.push({ path, line: lineOf(content, m[1]!), target: m[1]!.includes("://") ? m[1]! : at });
      }
    } else if (/^(ya?ml|json)$/.test(ext) && !/^(package|package-lock|tsconfig[\w.-]*)\.json$/.test(file)) {
      const content = read(dir, path);
      const key = content === null ? null : openapiKey(content);
      if (key) specs.set(path, key);
    }
  }
  // A contract the repository only generates a client from is a copy of somebody else's: it uses that contract. Any other one it publishes.
  for (const [path, key] of specs) (generated.has(path) ? out.uses : out.provides).push({ key, path, line: 1 });
  for (const o of outside) out.uses.push({ key: `spec-at:${o.target}`, path: o.path, line: o.line });
  return out;
}

function proto(path: string, content: string, out: Declared): void {
  const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(content)?.[1];
  if (pkg && /^\s*service\s+\w+/m.test(content)) out.provides.push({ key: `proto:${pkg}`, path, line: lineOf(content, `package ${pkg}`) });
  out.provides.push({ key: `proto-file:${path}`, path, line: 1 });
  for (const m of content.matchAll(/^\s*import\s+(?:public\s+|weak\s+)?"([^"]+)"\s*;/gm)) {
    if (!m[1]!.startsWith("google/")) out.uses.push({ key: `proto-file:${m[1]}`, path, line: lineOf(content, `"${m[1]}"`) });
  }
}

function catalogue(path: string, content: string, out: Declared): void {
  let docs: unknown;
  try {
    docs = yaml(content);
  } catch {
    return;
  }
  for (const d of Array.isArray(docs) ? docs : [docs]) {
    const spec = obj(obj(d).spec);
    const name = text(obj(obj(d).metadata).name);
    const bare = (v: unknown): string => text(v).replace(/^[\w-]+:/, "").replace(/^[\w-]+\//, "");
    if (name) {
      out.services.push(name);
      out.provides.push({ key: `service:${name}`, path, line: lineOf(content, name) });
    }
    out.catalogueOwner = out.catalogueOwner ?? (OWNER.test(text(spec.owner)) ? text(spec.owner) : null);
    for (const a of list(spec.providesApis)) out.provides.push({ key: `service:${bare(a)}`, path, line: lineOf(content, text(a)) });
    for (const a of [...list(spec.dependsOn), ...list(spec.consumesApis)]) out.uses.push({ key: `service:${bare(a)}`, path, line: lineOf(content, text(a)) });
  }
}

const kindOf = (key: string): EdgeKind => (key.startsWith("proto") ? "protobuf" : key.startsWith("openapi:") || key.startsWith("spec-at:") ? "openapi" : key.startsWith("service:") ? "catalogue" : "package");

/** The repositories that provide what a use names, each with the first of its declarations that does, in the order of `repos`. */
class Provided {
  private readonly byKey = new Map<string, [repo: number, at: number][]>();
  private readonly protos = new Map<string, [repo: number, at: number][]>();
  private readonly specs: [repo: number, at: number][] = [];
  constructor(private readonly repos: readonly RepoRef[], private readonly declared: ReadonlyMap<string, Declared>) {
    repos.forEach((r, i) => declared.get(r.name)!.provides.forEach((p, at) => {
      push(this.byKey, p.key, [i, at]);
      if (p.key.startsWith("proto-file:")) push(this.protos, basename(p.path), [i, at]);
      if (p.key.startsWith("openapi:")) this.specs.push([i, at]);
    }));
  }
  of(use: string): { to: RepoRef; hit: Named }[] {
    const parts = use.split("/");
    const keys = use.startsWith("go:") ? parts.map((_, i) => parts.slice(0, i + 1).join("/")) : [use]; // a Go module provides every package under it
    const near = [...keys.flatMap((k) => this.byKey.get(k) ?? []), ...(use.startsWith("proto-file:") ? this.protos.get(basename(use.slice("proto-file:".length))) ?? [] : []), ...(use.startsWith("spec-at:") ? this.specs : [])];
    const first = new Map<number, number>();
    for (const [i, at] of near) {
      const p = this.declared.get(this.repos[i]!.name)!.provides[at]!;
      if (provides(p, use, this.repos[i]!) && at < (first.get(i) ?? Infinity)) first.set(i, at);
    }
    return [...first].sort((a, b) => a[0] - b[0]).map(([i, at]) => ({ to: this.repos[i]!, hit: this.declared.get(this.repos[i]!.name)!.provides[at]! }));
  }
}
function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const held = m.get(k);
  if (held) held.push(v);
  else m.set(k, [v]);
}

function provides(p: Named, use: string, repo: RepoRef): boolean {
  if (p.key === use) return true;
  if (use.startsWith("go:") && p.key.startsWith("go:")) return use.startsWith(`${p.key}/`);
  if (use.startsWith("proto-file:") && p.key.startsWith("proto-file:")) return p.path.endsWith(`/${use.slice("proto-file:".length)}`);
  if (!use.startsWith("spec-at:") || !p.key.startsWith("openapi:")) return false;
  const target = use.slice("spec-at:".length);
  if (!target.includes("://")) return resolve(repo.dir, p.path) === target;
  return target.endsWith(`/${p.path}`) && target.toLowerCase().includes(`/${repo.name.toLowerCase().replace(/^.*\/(?=[^/]+\/[^/]+$)/, "")}/`);
}

/** One call seen in traces, in the form tracing systems export service dependencies: {"parent": "web", "child": "api"}. */
export interface TraceCall {
  parent: string;
  child: string;
}
export function readTraces(file: string): TraceCall[] {
  const j = JSON.parse(readFileSync(file, "utf8")) as unknown;
  const rows = Array.isArray(j) ? j : list(obj(j).data);
  return rows.map(obj).filter((r) => text(r.parent) && text(r.child)).map((r) => ({ parent: text(r.parent), child: text(r.child) }));
}

/** Every call edge between the repositories, one per pair and joining name, with the line that declares it. */
export function edgesBetween(repos: readonly RepoRef[], traces: { calls: readonly TraceCall[]; file: string } | null = null, given?: ReadonlyMap<string, Declared>): Edge[] {
  const declared = new Map(repos.map((r) => [r.name, given?.get(r.name) ?? declaredBy(r.dir)]));
  const out = new Map<string, Edge>();
  const add = (e: Edge): void => {
    const key = `${e.from}\0${e.to}\0${e.kind}\0${e.name}`;
    if (e.from !== e.to && !out.has(key)) out.set(key, e);
  };
  const provided = new Provided(repos, declared);
  for (const from of repos) {
    for (const use of declared.get(from.name)!.uses) {
      for (const { to, hit } of provided.of(use.key)) {
        if (to !== from) add({ from: from.name, to: to.name, kind: kindOf(hit.key), name: hit.key.slice(hit.key.indexOf(":") + 1), path: use.path, line: use.line });
      }
    }
  }
  const byService = new Map<string, string>();
  for (const r of repos) {
    byService.set(basename(r.name).toLowerCase(), r.name);
    for (const s of declared.get(r.name)!.services) byService.set(s.toLowerCase(), r.name);
  }
  for (const c of traces?.calls ?? []) {
    const from = byService.get(c.parent.toLowerCase());
    const to = byService.get(c.child.toLowerCase());
    if (from && to) add({ from, to, kind: "trace", name: `${c.parent} to ${c.child}`, path: traces!.file, line: 1 });
  }
  return [...out.values()];
}

export interface Owner {
  owner: string;
  /** The file and line, or the catalogue file, that names them. */
  source: string;
  scope: string;
}
/** An owner is one name (@user, @org/team, an address, a catalogue entry such as group:team). Anything else on the line is a sentence somebody wrote, and an
 *  owner is repeated to a planner, so it is left out. */
const OWNER = /^[\w.:/@+-]{1,100}$/;
const OWNER_FILES = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
const ownerRe = (pattern: string): RegExp => {
  const anchored = pattern.startsWith("/") || pattern.slice(0, -1).includes("/");
  const body = pattern.replace(/^\//, "").replace(/\/$/, "/**").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\0/g, ".*");
  return new RegExp(`${anchored ? "^" : "(^|/)"}${body}${pattern.endsWith("/*") ? "" : "(/.*)?"}$`); // docs/* is the files in docs, not those in its folders
};
/** Who owns a path (or the whole repository): the last CODEOWNERS line that matches, as the code host reads it, else the catalogue's owner. */
export function ownersOf(dir: string, path: string | null = null, catalogueOwner: string | null = null): Owner[] {
  for (const f of OWNER_FILES) {
    const content = read(dir, f);
    if (content === null) continue;
    let hit: Owner[] = [];
    content.split("\n").forEach((raw, i) => {
      const [pattern, ...owners] = raw.replace(/(^|\s)#.*/, "").trim().split(/\s+/);
      if (!pattern) return;
      const matches = path === null ? /^\/?\*{1,2}$/.test(pattern) : pattern === "*" || ownerRe(pattern).test(path);
      if (matches) hit = owners.filter((o) => o.includes("@") && OWNER.test(o)).map((owner) => ({ owner, source: `${f}:${i + 1}`, scope: pattern }));
    });
    return hit;
  }
  return catalogueOwner ? [{ owner: catalogueOwner, source: "catalog-info.yaml", scope: "*" }] : [];
}
