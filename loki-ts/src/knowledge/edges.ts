// Which repository calls which, and who owns what, read from what the repositories declare: package declarations and imports, OpenAPI and protobuf contracts, a service
// catalogue file (catalog-info.yaml) where there is one, and a traces file (service to service calls) where a person connected one. Nothing is inferred
// from names alone, and every edge cites the file and line that declares it.
import { createHash } from "node:crypto";
import { duplicateKey } from "../util/knowledge.ts";
import { isBuiltin } from "node:module";
import { maskCode } from "../util/context_pack.ts";
import { isTestSidePath } from "../util/test_file_text.ts";
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { redactSecrets } from "../util/redact.ts";
import { breaks, callsIn, fixedRef, isActionFile, isWorkflowFile, promisedBy, targetOf, type Promised, type WorkflowCall } from "./workflows.ts";
import { safeGit, safeGitSpawn } from "../util/safe_git.ts";

export interface RepoRef {
  name: string;
  dir: string;
  /** In a program, name is the work order key (including "."). Keep the repository identity for resolving service names. */
  identity?: string;
  /** Undefined for a direct program read, null for an index that is not current. */
  indexed?: string | null;
  /** In a program: the branch this repository's change merges into. A caller naming any other ref does not follow the change. */
  moves?: string;
  /** In a program: the commit this repository stood at before the work, "" when that is not known. Undefined: the work does not change it. */
  base?: string | null;
}
export type EdgeKind = "workflow" | "workflow_break" | "package" | "openapi" | "protobuf" | "catalogue" | "trace" | "unresolved";
/** `from` calls or uses `to`. For unresolved observations, name explains the uncertainty, to is a possible affected repository. */
export interface Edge {
  from: string;
  to: string;
  kind: EdgeKind;
  /** A possible consumer from a direct literal request. Never a confirmed call. */
  http?: "literal";
  /** A Python module name can differ from the published distribution. */
  python?: "module";
  /** Potentially affected providers, not evidence of a particular call. */
  incompleteFor?: string[];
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
  imported?: "static" | "possible";
}
export interface Declared {
  /** Invalidate cached JS-only scans even if the checkout has not changed. */
  importVersion?: 3;
  /** Older catalogue entries lost the namespace and must be read again. */
  qualified?: true;
  unavailable?: boolean;
  provides: Named[];
  uses: Named[];
  /** Absent in an older index. Rebuild its declarations on the next read. */
  imports?: Named[];
  http?: HttpScan;
  /** Reusable workflows and composite actions: what this repository calls elsewhere, and what it promises its own callers. Absent in an older index. */
  workflows?: { calls: WorkflowCall[]; callees: Record<string, Promised> };
  incomplete?: ("go" | "py" | "npm")[];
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

/** Read by object id. Do not follow links or let a staged deletion hide a caller of the current commit. */
type Blob = { path: string; id: string; bytes: number };
function trackedFiles(dir: string, rev = "HEAD", keep?: string): Blob[] | null {
  try {
    const records = safeGit(dir, ["--no-replace-objects", "ls-tree", "-rlz", rev], { timeout: 10000 });
    return records.split("\0").flatMap((r) => {
      const m = /^100(?:644|755) blob ([a-f0-9]{40,64}) +(\d+)\t(.+)$/s.exec(r);
      // A step may name an action in a folder such as build/ or dist/, so those are read too.
      return m && (m[3] === keep || !SKIP.test(m[3]!) || (isActionFile(m[3]!) && !/(^|\/)(node_modules|\.loki)\//.test(m[3]!))) ? [{ path: m[3]!, id: m[1]!, bytes: Number(m[2]) }] : [];
    });
  } catch { return null; }
}

function runtimePath(path: string): boolean {
  return !isTestSidePath(path) && !SKIP.test(path) &&
    !/(^|\/)(?:fixtures?|__fixtures__|mocks?|__mocks__|specs?|testing|examples?|demos?|docs?|samples?|generated|coverage|e2e|cypress|\.storybook|venv|\.venv)\/|\.(?:generated|gen|min|d|stories|fixture|mock)\.[cm]?[jt]sx?$|[\x00-\x1f\x7f\ufffd]/i.test(path);
}

export const sourceModule = (path: string): boolean => /\.(?:[cm]?[jt]sx?|go|py)$/.test(path) && runtimePath(path);

/** Parse only import declarations. Masking preserves positions in the committed blob. */
function goImports(path: string, source: string): Named[] {
  if (!source.includes("import")) return [];
  const code = maskCode(source, "go"), rows: Named[] = [];
  let start = 0, line = 1;
  // A declaration contains a single spec or a parenthesized list, including aliased, dot and side-effect imports.
  for (const decl of code.matchAll(/\bimport\b\s*(?:\([^)]*\)|(?:[\w.]+\s*)?(?:" *"|` *`))/g)) {
    for (const literal of decl[0].matchAll(/(["`]) *\1/g)) {
      const at = decl.index + literal.index;
      const spec = source.slice(at + 1, at + literal[0].length - 1);
      if (!/^[\w.~+-]+(?:\/[\w.~+-]+)*$/.test(spec) || spec.length > 512 || redactSecrets(spec) !== spec) continue;
      for (; start < at; start++) if (code[start] === "\n") line++;
      rows.push({ key: "go:" + spec, path, line, imported: "static" });
    }
  }
  return rows;
}

function pythonImports(path: string, source: string): Named[] {
  const rows: Named[] = [];
  if (!source.includes("import")) return rows;
  const lines = maskCode(source, "py").split("\n");
  for (const [i, line] of lines.entries()) {
    for (const statement of line.split(";")) {
      const from = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/.exec(statement);
      const names = from ? [from[1]!] : /^\s*import\s+(.+)/.exec(statement)?.[1]?.split(",") ?? [];
      for (const name of names) {
        const module = /^\s*([A-Za-z_][\w.]*)/.exec(name)?.[1];
        if (!module || module.length > 214 || redactSecrets(module) !== module) continue;
        // Namespace packages can be distributed under the parent or a dotted prefix.
        const parts = module.split(".");
        for (let n = 1; n <= parts.length; n++)
          rows.push({ key: "py:" + pyName(parts.slice(0, n).join(".")), path, line: i + 1, imported: "possible" });
      }
    }
  }
  return rows;
}

/** Bun parses imports without running them. Match only parsed literals in code, retaining the line for the planner. */
function npmImports(path: string, text: string): Named[] {
  if (/@generated\b|DO NOT EDIT/.test(text.slice(0, 2000)) || !/\b(?:import|export|require)\b/.test(text)) return [];
  const loader = /\.tsx$/.test(path) ? "tsx" : /\.[cm]?ts$/.test(path) ? "ts" : "jsx";
  const imports = new Set(new Bun.Transpiler({ loader }).scanImports(text).map((i) => i.kind + ":" + i.path));
  if (!imports.size) return [];
  const code = maskCode(text, "ts"), shadow = /\brequire\b(?!\s*\()|\bfunction\s+require\b/.test(code);
  const rows: Named[] = [];
  let line = 1, start = 0, depth = 0, statement = 0;
  for (const m of code.matchAll(/\b(from|require\s*\(|import(?:\s*\()?)\s*(["'])( +)\2/g)) {
    const at = m.index + m[0].length - m[3]!.length - 1;
    const prefix = code.slice(statement, m.index);
    statement = m.index + m[0].length;
    const spec = text.slice(at, at + m[3]!.length);
    const name = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:\/[\w-][\w.-]*)*$/.exec(spec)?.[1];
    if (!name || name.length > 214 || isBuiltin(spec) || redactSecrets(name) !== name) continue;
    const kind = m[1]!.startsWith("require") ? "require-call" : m[1]!.endsWith("(") ? "dynamic-import" : "import-statement";
    if (!imports.has(kind + ":" + spec) || (kind === "require-call" && shadow)) continue;
    for (; start < at; start++) {
      if (code[start] === "\n") line++;
      if (code[start] === "{") depth++;
      if (code[start] === "}") depth--;
    }
    // A type import can precede a value import of the same package. Only the value line is evidence.
    if (kind === "import-statement") {
      const bindings = /\b(?:import|export)\s*\{([^}]*)\}/.exec(prefix)?.[1];
      if (/\b(?:import|export)\s+type\b/.test(prefix) || (bindings && bindings.split(",").every(s => !s.trim() || /^\s*type\s/.test(s)))) continue;
    }
    const possible = kind === "dynamic-import" || (kind === "require-call" &&
      (depth !== 0 || !/^\s*(?:(?:const|let|var)\s+(?:[\w$]+|\{[^;=]*\})\s*=\s*)?$/.test(code.slice(code.lastIndexOf("\n", m.index - 1) + 1, m.index))));
    rows.push({ key: "npm:" + name, path, line, imported: possible ? "possible" : "static" });
  }
  return rows;
}

type HttpSite = Pick<Named, "path" | "line" | "key"> & { method: string };
type HttpScan = { operations: HttpSite[]; requests: HttpSite[]; operationsCut?: true; requestsCut?: true };
const HTTP_FILE = /^[a-zA-Z0-9_./-]{1,180}$/;
const HTTP_METHOD = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;

/** Compare a complete operation locally. No credentials, parameters, variable segments or URL material enter the dependency index. */
function httpSite(method: string, address: string, path: string, line: number): HttpSite | null {
  if (address.length > 1024 || redactSecrets(address) !== address || !HTTP_METHOD.test(method) ||
      !/^https?:\/\/(?:[\w-]+\.)+[a-z]{2,}(?::[1-9]\d{0,4})?(?:\/[\w.-]+)+\/?$/i.test(address) || /\/\.{1,2}(?:\/|$)/.test(address)) return null;
  try {
    const u = new URL(address);
    if (u.hostname.includes("_") || u.hostname.split(".").some(s => s.startsWith("-") || s.endsWith("-") || s.length > 63)) return null;
    const key = createHash("sha256").update(method + " " + u.origin + u.pathname).digest("hex");
    return { method, key, path, line };
  } catch { return null; }
}

function operations(scan: HttpScan, path: string, content: string): void {
  const json = content.trimStart().startsWith("{");
  const spec = parsed(json ? JSON.parse : yaml, content);
  if (!/^3\.[01]\.\d+$/.test(text(spec.openapi)) || !text(obj(spec.info).title) || !text(obj(spec.info).version) || list(spec.servers).length !== 1) return;
  // Bun's parsers otherwise keep the last occurrence of a repeated key. Keep YAML to simple, literal declarations.
  if (json) { if (duplicateKey(content) !== null) return; }
  else {
    const keys = [...content.matchAll(/^[\t -]*["']?(servers|url|paths)["']?\s*:/gm)].map(m => m[1]);
    if (keys.length !== 3 || new Set(keys).size !== 3 || /(^|\s)[&*][\w-]+|<<\s*:|\\/.test(content)) return;
  }
  const server = obj(list(spec.servers)[0]), base = text(server.url).replace(/\/$/, "");
  if (!base || server.variables || /@generated\b|DO NOT EDIT/.test(content.slice(0, 2000))) return;
  const lines = new Map<string, number>();
  for (const [n, row] of content.split("\n").entries()) for (const m of row.matchAll(/(?:^|[{,])\s*["']?(\/[\w./-]+)["']?\s*:/g)) {
    lines.set(m[1]!, lines.has(m[1]!) ? 0 : n + 1);
  }
  let count = 0;
  for (const [route, item] of Object.entries(obj(spec.paths))) {
    const row = obj(item), line = lines.get(route);
    if (!line || row.servers || row.$ref) continue;
    for (const [method, value] of Object.entries(row)) {
      const op = obj(value);
      if (!HTTP_METHOD.test(method.toUpperCase()) || method !== method.toLowerCase() || op.servers || op.$ref || !Object.keys(obj(op.responses)).length) continue;
      if (++count > 256 || scan.operations.length >= 256) { scan.operationsCut = true; return; }
      const hit = httpSite(method.toUpperCase(), base + route, path, line);
      if (hit) scan.operations.push(hit);
    }
  }
}

/** Tag only direct literal call sites. Bun resolves the global name, so imports, parameters and properties cannot impersonate fetch.
 *  No project modules are loaded. Skip macros and escapes, and never evaluate the emitted code. */
function httpRequests(scan: HttpScan, path: string, content: string): void {
  if (!content.includes("fetch") || !content.includes("://") || /\\|macro|__loki_http_|@generated\b|DO NOT EDIT/i.test(content)) return;
  const code = maskCode(content, "ts");
  if (/\b(?:eval|with)\s*\(|\b(?:window|globalThis|self)\b|\bfetch\b(?!\s*\()/.test(code)) return;
  const sites: HttpSite[] = [];
  let start = 0, count = 0, tagged = "";
  for (const m of content.matchAll(/(?<![\w$.?])fetch\s*\(\s*(["'])(https?:\/\/[\w./:-]{1,1024})\1(?:\s*,\s*\{\s*(?:method|"method"|'method')\s*:\s*(["'])([A-Z]+)\3\s*,?\s*\})?\s*,?\s*\)/g)) {
    if (++count > 64) { scan.requestsCut = true; return; }
    if (!code.startsWith("fetch", m.index) || /\bnew\s*$/.test(code.slice(0, m.index))) continue;
    const hit = httpSite(m[4] ?? "GET", m[2]!, path, content.slice(0, m.index).split("\n").length);
    if (!hit) continue;
    tagged += content.slice(start, m.index) + 'fetch("__loki_http_' + sites.length + '")';
    start = m.index + m[0].length;
    sites.push(hit);
  }
  if (!sites.length) return;
  const loader = /\.tsx$/.test(path) ? "tsx" : /\.[cm]?ts$/.test(path) ? "ts" : "jsx";
  const emitted = new Bun.Transpiler({ loader, define: { fetch: "__loki_http_global" } }).transformSync(tagged + content.slice(start));
  for (const m of emitted.matchAll(/\b__loki_http_global\("__loki_http_(\d+)"\)/g)) {
    if (scan.requests.length >= 256) { scan.requestsCut = true; return; }
    scan.requests.push(sites[Number(m[1])]!);
  }
}

/** Batch by object id within a memory bound. Read package identities from the same revision as the imports. */
function collectImports(dir: string, files: Blob[], out: Declared, specs: Set<string>): void {
  const http = out.http!;
  const safe = (path: string): boolean => HTTP_FILE.test(path) && redactSecrets(path) === path;
  const manifestFile = (path: string) => /^(?:package\.json|go\.mod|pyproject\.toml)$/.test(basename(path));
  const take: Blob[] = [];
  for (const f of files) if (manifestFile(f.path)) {
    if (f.bytes > MAX_BYTES) out.unavailable = true;
    else take.push(f);
  }
  let docs = 0, contracts = 0;
  for (const f of files) if (specs.has(f.path) && runtimePath(f.path) && safe(f.path)) {
    if (++contracts > 64 || f.bytes > 262144 || docs + f.bytes > MAX_BYTES) { http.operationsCut = true; continue; }
    docs += f.bytes;
    take.push(f);
  }
  // A large frontend must not crowd all other languages out of the scan.
  const language = (path: string) => path.endsWith(".go") ? "go" : path.endsWith(".py") ? "py" : "npm";
  const missed = (path: string) => {
    const lang = language(path);
    if (!(out.incomplete ??= []).includes(lang)) out.incomplete.push(lang);
    if (lang === "npm") http.requestsCut = true;
  };
  const budgets = { npm: { bytes: 0, count: 0 }, go: { bytes: 0, count: 0 }, py: { bytes: 0, count: 0 } };
  for (const f of files) if (sourceModule(f.path)) {
    const budget = budgets[language(f.path)];
    if (f.bytes > 262144 || budget.count >= 400 || budget.bytes + f.bytes > 8 * 1024 * 1024) { missed(f.path); continue; }
    take.push(f);
    budget.bytes += f.bytes;
    budget.count++;
  }
  const byPackage = new Map<string, Named>();
  for (let i = 0; i < take.length;) {
    const first = i;
    let bytes = 0;
    while (i < take.length && i - first < 400 && bytes + take[i]!.bytes <= 8 * 1024 * 1024) bytes += take[i++]!.bytes;
    const batch = take.slice(first, i);
    const got = safeGitSpawn(dir, ["--no-replace-objects", "cat-file", "--batch"], {
      input: batch.map(f => f.id + "\n").join(""), timeout: 10000, maxBuffer: bytes + batch.length * 96,
    });
    if (got.status !== 0) { out.unavailable = true; return; }
    const data = got.stdout;
    let at = 0;
    for (const f of batch) {
      const end = data.indexOf(10, at), next = end + 1 + f.bytes;
      if (end < 0 || data.toString("ascii", at, end) !== f.id + " blob " + f.bytes || data[next] !== 10) { out.unavailable = true; return; }
      const text = data.toString("utf8", end + 1, next);
      at = next + 1;
      if (manifestFile(f.path)) { manifest(f.path, text, out); continue; }
      if (text.includes("\0")) continue;
      if (specs.has(f.path)) { operations(http, f.path, text); continue; }
      const scan = { go: goImports, py: pythonImports, npm: npmImports }[language(f.path)];
      try { if (scan === npmImports && text.includes("fetch") && safe(f.path)) httpRequests(http, f.path, text); } catch { http.requestsCut = true; }
      try {
        for (const row of scan(f.path, text)) if (!byPackage.has(row.key) || byPackage.get(row.key)!.imported === "possible") byPackage.set(row.key, row);
      } catch { missed(f.path); }
    }
  }
  out.imports = [...byPackage.values()];
}

/** A disconnected, dirty or stale checkout cannot establish an import for the current revision. */
export function cleanHead(dir: string): string | null {
  try {
    const lines = safeGit(dir, ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=no"]).trimEnd().split("\n");
    if (lines.every((s) => s.startsWith("# "))) return /^# branch\.oid ([a-f0-9]{40,64})$/.exec(lines[0]!)?.[1] ?? null;
  } catch { /* no current revision */ }
  return null;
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

/** Workspace suggestions also read untracked manifests at the root. Keep their identities identical to the indexed ones. */
export function rootPackages(dir: string): { provides: string[]; uses: string[] } {
  const out: Declared = { provides: [], uses: [], services: [], catalogueOwner: null };
  for (const path of ["package.json", "go.mod", "pyproject.toml"]) {
    const content = read(dir, path);
    if (content) manifest(path, content, out);
  }
  return { provides: out.provides.map((p) => p.key), uses: out.uses.map((u) => u.key) };
}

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

function workflowFile(into: NonNullable<Declared["workflows"]>, path: string, content: string): void {
  into.calls.push(...callsIn(path, content));
  const promised = promisedBy(path, content);
  if (promised) into.callees[targetOf(path)] = promised;
}

/** The workflows and actions of one checkout at a commit; null when it cannot be read. */
function workflowsAt(dir: string, rev: string): Declared["workflows"] | null {
  const files = rev ? trackedFiles(dir, rev) : null;
  if (!files) return null;
  const out: NonNullable<Declared["workflows"]> = { calls: [], callees: {} };
  try {
    for (const f of files) if ((isWorkflowFile(f.path) || isActionFile(f.path)) && f.bytes <= MAX_BYTES) workflowFile(out, f.path, safeGit(dir, ["--no-replace-objects", "cat-file", "blob", f.id], { timeout: 10000 }));
  } catch { return null; }
  return out;
}

/** What one checkout declares: what it publishes, what it uses, and what a catalogue file says of it. Tracked files only. */
export function declaredBy(dir: string): Declared {
  const out: Declared = { provides: [], uses: [], catalogueOwner: null, services: [], qualified: true, importVersion: 3, imports: [], http: { operations: [], requests: [] }, workflows: { calls: [], callees: {} } };
  const files = trackedFiles(dir);
  if (!files) return { ...out, unavailable: true };
  const specs = new Map<string, string>();
  const generated = new Set<string>();
  const outside: { path: string; line: number; target: string }[] = [];
  for (const { path } of files) {
    const file = basename(path);
    const ext = file.slice(file.lastIndexOf(".") + 1);
    if (/^(requirements[\w.-]*\.txt|Cargo\.toml|pom\.xml)$/.test(file)) {
      manifest(path, read(dir, path) ?? "", out);
    } else if (/^catalog-info\.ya?ml$/.test(file)) {
      catalogue(path, read(dir, path) ?? "", out);
    } else if (isWorkflowFile(path) || isActionFile(path)) {
      workflowFile(out.workflows!, path, read(dir, path) ?? "");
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
  // Always consider the conventional committed documents, including compact JSON and a deleted local copy.
  const contracts = new Set(specs.keys());
  for (const { path } of files) if (/^(?:openapi|swagger)(?:[.-][\w-]+)*\.(?:ya?ml|json)$/i.test(basename(path))) contracts.add(path);
  for (const path of generated) contracts.delete(path);
  collectImports(dir, files, out, contracts);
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
    const meta = obj(obj(d).metadata), name = text(meta.name);
    const namespace = (text(meta.namespace) || "default").toLowerCase();
    const entity = (v: unknown, kind: string, into: Named[]): void => {
      const match = /^(?:([\w.-]+):)?(?:([\w.-]+)\/)?([\w.-]+)$/.exec(text(v));
      if (!match) return;
      const ref = `${match[1] || kind}:${match[2] || namespace}/${match[3]}`.toLowerCase();
      into.push({ key: `service:${ref}`, path, line: lineOf(content, text(v)) });
    };
    if (name && /^[\w.-]+$/.test(name) && /^[\w.-]+$/.test(namespace)) {
      const kind = (text(obj(d).kind) || "component").toLowerCase();
      if (kind === "component") out.services.push(name, `${namespace}/${name}`, `component:${namespace}/${name}`);
      entity(name, kind, out.provides);
    }
    out.catalogueOwner = out.catalogueOwner ?? (OWNER.test(text(spec.owner)) ? text(spec.owner) : null);
    for (const a of list(spec.providesApis)) entity(a, "api", out.provides);
    for (const a of list(spec.dependsOn)) entity(a, "component", out.uses);
    for (const a of list(spec.consumesApis)) entity(a, "api", out.uses);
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
  return target.endsWith(`/${p.path}`) && target.toLowerCase().includes(`/${(repo.identity ?? repo.name).toLowerCase().replace(/^.*\/(?=[^/]+\/[^/]+$)/, "")}/`);
}

/** Names include the database/schema or infrastructure address. Never infer an environment. */
export interface SharedResource {
  kind: "table" | "infrastructure";
  environment: string;
  name: string;
}
export interface ResourceDeclaration extends SharedResource {
  role: "owns" | "uses";
  path: string;
  line: number;
}

function resourceKey(resource: SharedResource): string | null {
  const { kind, environment, name } = obj(resource);
  if (kind !== "table" && kind !== "infrastructure") return null;
  if (![environment, name].every(v => /^\w[\w.:/@+-]{0,255}$/.test(text(v)) && redactSecrets(text(v)) === v)) return null;
  return JSON.stringify([kind, environment, name]);
}

/** Keep one citation per role and member. Incomplete evidence cannot establish a unique owner. */
export function resourceEvidence(change: SharedResource, members: readonly string[], declarations: ReadonlyMap<string, readonly ResourceDeclaration[]>) {
  const key = resourceKey(change);
  if (!key) throw new Error("Expected a resource kind, environment and exact name");
  type Citation = { repo: string; path: string; line: number };
  const owners: Citation[] = [], consumers: Citation[] = [], incomplete: string[] = [];
  for (const repo of members) {
    const rows = declarations.get(repo);
    if (!Array.isArray(rows)) { incomplete.push(repo); continue; }
    const seen = new Set<string>();
    let invalid = false;
    for (const row of rows) {
      const id = resourceKey(row);
      if (!id || (row.role !== "owns" && row.role !== "uses") || !Number.isSafeInteger(row.line) || row.line < 1 ||
          !/^(?:[\w@.-]+\/)*[\w@.-]+$/.test(text(row.path)) || /(^|\/)\.{1,2}(\/|$)/.test(row.path)) {
        invalid = true;
        continue;
      }
      if (id !== key || seen.has(row.role)) continue;
      seen.add(row.role);
      (row.role === "owns" ? owners : consumers).push({ repo, path: row.path, line: row.line });
    }
    if (invalid) incomplete.push(repo);
  }
  const ownership = !owners.length ? "missing" : owners.length > 1 ? "ambiguous" : incomplete.length ? "incomplete" : "declared";
  return { ownership, owner: ownership === "declared" ? owners[0]! : null, owners, consumers, incomplete };
}

/** One call seen in traces, in the form tracing systems export service dependencies: {"parent": "web", "child": "api"}. */
export interface TraceCall {
  parent: string;
  child: string;
  line?: number;
}
export function readTraces(file: string, capture?: (events: unknown) => void): TraceCall[] {
  const input = readFileSync(file, "utf8"), j: unknown = JSON.parse(input);
  const rows = Array.isArray(j) ? j : obj(j).data;
  if (!Array.isArray(rows)) throw new Error("Expected a list of trace rows with parent and child service names");
  if (!Array.isArray(j) && Object.hasOwn(obj(j), "events")) capture?.(obj(j).events);
  const starts = input.matchAll(/"parent"\s*:/g);
  let cursor = 0, line = 1;
  return rows.map((raw) => {
    const row = obj(raw);
    const index = Object.hasOwn(row, "parent") ? starts.next().value?.index : undefined;
    if (index !== undefined) for (; cursor < index; cursor++) if (input[cursor] === "\n") line++;
    return { parent: text(row.parent).trim(), child: text(row.child).trim(), line: index === undefined ? 0 : line };
  });
}

/** A joined delivery observation in a connected export. Kept apart from calls and never used to schedule work. */
export interface EventObservation {
  producer: string; consumer: string; topic: string; project: string;
  producer_commit: string; consumer_commit: string; observed_at: string;
  path: string; row: number;
}
export interface EventExport { path: string; owners: string[]; rows: unknown }
export function eventEvidence(exports: EventExport[], current: (name: string) => string | null | undefined, now: number, ttl: number, unresolved: Edge[]): EventObservation[] {
  const candidates = new Map<string, EventObservation>(), senders = new Map<string, Set<string>>();
  const invalid = new Set<string>(), names = new Map<string, number>();
  for (const { path } of exports) names.set(basename(path), (names.get(basename(path)) ?? 0) + 1);
  for (const { path, rows, owners } of exports) {
    const review = (name: string, row: number) => {
      for (const repo of owners) unresolved.push({ from: repo, to: repo, kind: "unresolved", name: "Event evidence " + name + (row ? " at row " + row : ""), path, line: 0 });
    };
    if (!Array.isArray(rows)) { review("needs a list of deliveries", 0); invalid.add(""); continue; }
    for (const [i, raw] of rows.entries()) {
      const r = obj(raw), row = i + 1;
      const producer = text(r.producer), consumer = text(r.consumer), topic = text(r.topic), project = text(r.project);
      const producer_commit = text(r.producer_commit), consumer_commit = text(r.consumer_commit), observed_at = text(r.observed_at);
      const at = Date.parse(observed_at);
      if (![topic, project].every((s) => /^[\w][\w.-]{0,99}$/.test(s) && redactSecrets(s) === s) || producer === consumer ||
          ![producer, consumer].every((s) => /^[\w.-]+(?:\/[\w.-]+)+$/.test(s)) || (!owners.includes(producer) && !owners.includes(consumer))) {
        invalid.add(topic); review("needs a project, topic and exact producer and consumer from an endpoint's export", row); continue;
      }
      if (!/^[0-9a-f]{40}$/.test(producer_commit) || !/^[0-9a-f]{40}$/.test(consumer_commit) ||
          current(producer) !== producer_commit || current(consumer) !== consumer_commit ||
          !Number.isFinite(at) || new Date(at).toISOString() !== observed_at || at > now || now - at > ttl) {
        invalid.add(topic); review("needs both current commits and a recent UTC observation", row); continue;
      }
      if (!senders.has(topic)) senders.set(topic, new Set());
      senders.get(topic)!.add(project + "/" + producer);
      const id = JSON.stringify([project, topic, producer, consumer, path]);
      const prior = candidates.get(id);
      const label = names.get(basename(path)) === 1 ? basename(path) : owners[0] + "/" + basename(path);
      if (!prior || observed_at > prior.observed_at) candidates.set(id, { producer, consumer, producer_commit, consumer_commit, topic, project, path: redactSecrets(label), observed_at, row });
    }
  }
  return [...candidates.values()].filter((event) => {
    if (!invalid.has("") && !invalid.has(event.topic) && senders.get(event.topic)?.size === 1) return true;
    unresolved.push({ from: event.consumer, to: event.producer, kind: "unresolved", name: "Event direction needs review. Check projects, producers and stale records for this topic", path: event.path, line: 0 });
    return false;
  });
}

interface TraceSource { file: string; repo: string; calls?: readonly TraceCall[] }
/** Preserve the source and the possible target of uncertain evidence. The map exposes it separately from calls. */
export function dependencyEvidence(repos: readonly RepoRef[], traces: readonly TraceSource[], given?: ReadonlyMap<string, Declared>, partial = false, events?: EventExport[]): Edge[] {
  const declared = new Map(repos.map((r) => [r.name, given?.get(r.name) ?? declaredBy(r.dir)]));
  const out = new Map<string, Edge>();
  const add = (e: Edge): void => {
    const key = `${e.from}\0${e.to}\0${e.kind}\0${e.name}\0${e.path}`;
    if ((e.kind === "unresolved" || e.from !== e.to) && !out.has(key)) out.set(key, e);
  };
  // A literal HTTP call is a candidate for review only. Keep it out of the confirmed graph and all automatic workspace selections.
  const routes = new Map<string, { to: RepoRef; operation: HttpSite }[]>();
  for (const to of repos) for (const operation of declared.get(to.name)!.http?.operations ?? []) push(routes, operation.key, { to, operation });
  const provided = new Provided(repos, declared);
  const checked = new Map<string, boolean>();
  const current = (r: RepoRef): boolean => {
    if (!checked.has(r.name)) {
      const head = cleanHead(r.dir);
      checked.set(r.name, !!head && (r.indexed === undefined || head === r.indexed));
    }
    return checked.get(r.name)!;
  };
  const before = new Map<string, Declared["workflows"] | null>();
  const workflowsBefore = (r: RepoRef): Declared["workflows"] | null => {
    if (r.base === undefined) return declared.get(r.name)!.workflows ?? null;
    if (!before.has(r.name)) before.set(r.name, workflowsAt(r.dir, r.base ?? ""));
    return before.get(r.name)!;
  };
  /** The reasons a call already failed for before a program's work. None outside a program, or when the earlier trees cannot be read. */
  const alreadyBroken = (from: RepoRef, to: RepoRef, call: WorkflowCall): string[] => {
    if (from.base === undefined && to.base === undefined) return [];
    const caller = workflowsBefore(from), callee = workflowsBefore(to);
    if (!caller || !callee) return [];
    return caller.calls.filter((c) => c.path === call.path && c.repo === call.repo && c.target === call.target && c.ref === call.ref)
      .flatMap((c) => breaks(c, callee.callees[c.target] ?? null));
  };
  for (const from of repos) {
    const d = declared.get(from.name)!;
    if (d.unavailable) add({ from: from.name, to: from.name, kind: "unresolved", incompleteFor: repos.map(r => r.name), name: "Cannot read the checkout's tracked files", path: "git", line: 0 });
    // An incomplete provider description threatens its own retirement. A client scan
    // only leaves a question about the kinds of interfaces it could have consumed.
    if (d.http?.operationsCut) add({ from: from.name, to: from.name, kind: "unresolved", name: "HTTP scan incomplete. Review this provider's operations", path: "git", line: 0 });
    if (d.http?.requestsCut) add({ from: from.name, to: "", kind: "unresolved",
      incompleteFor: repos.filter(r => declared.get(r.name)!.http?.operations.length).map(r => r.name),
      name: "HTTP scan incomplete. Review remaining clients", path: "git", line: 0 });
    if (d.incomplete) add({ from: from.name, to: "", kind: "unresolved",
      incompleteFor: repos.filter(r => declared.get(r.name)!.provides.some(p => d.incomplete!.some(lang => p.key.startsWith(lang + ":")))).map(r => r.name),
      name: "Source import scan incomplete. Review remaining files", path: "git", line: 0 });
    // A source import supplements declared dependencies. It cannot increase an existing pair's count.
    const confirmed = new Set<string>(), declaredKeys = new Set(d.uses.map((u) => u.key));
    for (const use of [...d.uses, ...(d.imports ?? [])]) {
      const matches = provided.of(use.key);
      for (const { to, hit } of matches) {
        if (to === from) continue;
        const name = hit.key.slice(hit.key.indexOf(":") + 1);
        if (use.imported && (confirmed.has(to.name) || declaredKeys.has(use.key) || !runtimePath(hit.path))) continue;
        const ambiguous = matches.length > 1;
        const review = use.imported && (partial ? "A partial view cannot establish unique import ownership" :
          !current(from) || !current(to) ? "An import needs current, clean checkouts" :
          use.imported === "possible" && !use.key.startsWith("py:") ? "Conditional import needs review" : null);
        if (use.imported && use.key.startsWith("py:") && !review && !ambiguous) {
          add({ from: from.name, to: to.name, kind: "unresolved", python: "module",
            name: `Possible Python caller of ${name}. Check which distribution supplies this module`, path: use.path, line: use.line });
          continue;
        }
        if (!ambiguous && !review) confirmed.add(to.name);
        add({ from: from.name, to: to.name, kind: ambiguous || review ? "unresolved" : kindOf(hit.key), name: review || (ambiguous ? `Several repositories provide ${name}` : name), path: use.path, line: use.line });
      }
    }
    for (const call of d.workflows?.calls ?? []) {
      const own = (r: RepoRef): string => (r.identity ?? r.name).toLowerCase();
      let matches = repos.filter((r) => own(r) === call.repo || own(r).endsWith("/" + call.repo));
      let unsure = matches.length > 1 ? "Several repositories answer to this name" : "";
      if (!matches.length) {
        matches = repos.filter((r) => !own(r).includes("/") && own(r) === call.repo.split("/")[1]);
        if (matches.length) unsure = "The owner of this repository could not be confirmed";
      }
      const named = `${call.target || "the action"}@${call.ref}`;
      for (const to of matches) {
        if (to === from) continue;
        if (unsure) { add({ from: from.name, to: to.name, kind: "unresolved", name: `${unsure}. Check the call of ${named}`, path: call.path, line: call.line }); continue; }
        add({ from: from.name, to: to.name, kind: "workflow", name: named, path: call.path, line: call.line });
        const callee = declared.get(to.name)!;
        let why = fixedRef(call.ref) || (to.moves && call.ref !== to.moves) || callee.unavailable || !callee.workflows ? [] : breaks(call, callee.workflows.callees[call.target] ?? null);
        if (why.length) { const old = alreadyBroken(from, to, call); why = why.filter((w) => !old.includes(w)); }
        if (why.length) add({ from: from.name, to: to.name, kind: "workflow_break", name: `${named}, which would fail: ${why.join("; ")}`, path: call.path, line: call.line });
      }
    }
    for (const request of d.http?.requests ?? []) {
      const matches = routes.get(request.key) ?? [];
      const match = matches[0];
      if (!match || (matches.length === 1 && (from === match.to || confirmed.has(match.to.name)))) continue;
      const { to, operation } = match;
      const reason = partial ? "A partial view cannot establish HTTP operation ownership" :
        matches.length !== 1 ? "Multiple OpenAPI declarations match this HTTP request. Review routing" :
        d.http?.requestsCut || declared.get(to.name)!.http?.operationsCut || !current(from) || !current(to) ? "HTTP evidence needs complete scans and current, clean checkouts" : null;
      if (reason) {
        for (const target of matches) if (target.to !== from) add({ from: from.name, to: target.to.name, kind: "unresolved", name: reason, path: request.path, line: request.line });
        continue;
      }
      add({ from: from.name, to: to.name, kind: "unresolved", http: "literal",
        name: `Possible HTTP ${request.method} consumer. Check the route in ${basename(operation.path)}:${operation.line}`, path: request.path, line: request.line });
    }
  }
  const byService = new Map<string, Set<string>>();
  const qualified = new Set<string>();
  const alias = (id: string, repo: string): void => {
    const key = id.toLowerCase();
    if (!byService.has(key)) byService.set(key, new Set());
    byService.get(key)!.add(repo);
  };
  for (const r of repos) {
    const id = r.identity ?? r.name;
    if (id.includes("/")) qualified.add(id.toLowerCase());
    for (const s of [id, basename(id), ...declared.get(r.name)!.services]) alias(s, r.name);
  }
  // A hidden checkout may publish the same catalogue alias under an entirely different repository name.
  // Never open it to settle the question. Require an exact repository identity for traces in a partial view.
  const files = new Map<string, TraceSource[]>();
  for (const source of traces) push(files, source.file, source);
  for (const [path, sources] of files) {
    const incomplete = (name: string, line: number): void => {
      for (const { repo } of sources) add({ from: repo, to: repo, kind: "unresolved", name, path, line });
    };
    let calls: readonly TraceCall[];
    try {
      calls = sources[0]!.calls ?? readTraces(path, events && ((rows) => {
        if (partial) {
          if (!Array.isArray(rows) || rows.length) for (const { repo } of sources) add({ from: repo, to: repo, kind: "unresolved", name: "Event evidence needs a complete view of the connected sources", path: "event exports", line: 0 });
        } else events.push({ path, owners: sources.map((s) => s.repo), rows });
      }));
    }
    catch {
      incomplete("Cannot read the configured trace file as a list of calls", 0);
      if (events) events.push({ path, owners: [], rows: null });
      continue;
    }
    for (const c of calls) {
      const from = [...(byService.get(c.parent.toLowerCase()) ?? [])];
      const to = [...(byService.get(c.child.toLowerCase()) ?? [])];
      const line = c.line ?? 1;
      const unqualified = partial && (!qualified.has(c.parent.toLowerCase()) || !qualified.has(c.child.toLowerCase()));
      if (!unqualified && from.length === 1 && to.length === 1 && from[0] && to[0]) {
        add({ from: from[0], to: to[0], kind: "trace", name: `${c.parent} to ${c.child}`, path, line });
        continue;
      }
      const reason = !c.parent || !c.child ? "Trace row needs both parent and child service names" :
        unqualified ? "Use owner/name for both trace services. This view cannot establish unique aliases" :
        from.length > 1 || to.length > 1 ? "Ambiguous trace service name. Use owner/name or a unique catalogue name" : "Trace service has no matching connected repository";
      if (to.length) {
        for (const target of to) add({ from: from.length === 1 ? from[0]! : "", to: target, kind: "unresolved", name: reason, path, line });
      } else if (from.length && c.child) {
        for (const caller of from) add({ from: caller, to: "", kind: "unresolved", name: reason, path, line });
      } else if (!c.parent || !c.child) incomplete(reason, line);
    }
  }
  const rows = [...out.values()];
  if (!rows.some(e => e.http || e.python)) return rows;
  const pair = (e: Edge) => e.from + "\0" + e.to;
  const linked = new Set(rows.filter((e) => e.kind !== "unresolved").map(pair));
  return rows.filter((e) => !(e.http || e.python) || !linked.has(pair(e)));
}

/** Confirmed edges only, for callers that do not consume uncertainty. */
export function edgesBetween(repos: readonly RepoRef[], traces: { calls: readonly TraceCall[]; file: string } | null = null, given?: ReadonlyMap<string, Declared>): Edge[] {
  return dependencyEvidence(repos, traces ? [{ ...traces, repo: "" }] : [], given).filter((e) => e.kind !== "unresolved");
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
/** The owners one CODEOWNERS file gives a path (null: the whole repository): the last line that matches, as the code host reads it. */
export function ownersIn(content: string, f: string, path: string | null): Owner[] {
  let hit: Owner[] = [];
  content.split("\n").forEach((raw, i) => {
    const [pattern, ...owners] = raw.replace(/(^|\s)#.*/, "").trim().split(/\s+/);
    if (!pattern) return;
    const matches = path === null ? /^\/?\*{1,2}$/.test(pattern) : pattern === "*" || ownerRe(pattern).test(path);
    if (matches) hit = owners.filter((o) => o.includes("@") && OWNER.test(o)).map((owner) => ({ owner, source: `${f}:${i + 1}`, scope: pattern }));
  });
  return hit;
}
/** Who owns a path (or the whole repository): the CODEOWNERS file of the checkout, else the catalogue's owner. */
export function ownersOf(dir: string, path: string | null = null, catalogueOwner: string | null = null): Owner[] {
  for (const f of OWNER_FILES) {
    const content = read(dir, f);
    if (content !== null) return ownersIn(content, f, path);
  }
  return catalogueOwner ? [{ owner: catalogueOwner, source: "catalog-info.yaml", scope: "*" }] : [];
}

// The system map beyond calls between repositories. These are their own types, so a reader of Edge never sees them, and a reader of the map keeps only the
// kinds it knows (knownMapPart): a kind added later is ignored, not an error.
export const MAP_NODE_KINDS = ["capability", "artifact", "journey", "table", "infrastructure", "pipeline", "repository", "environment", "person", "team", "setting"] as const;
export type MapNodeKind = (typeof MAP_NODE_KINDS)[number];
export const MAP_LINK_KINDS = ["contains", "provides", "uses", "owned_by", "built_from", "deployed_to", "deploys", "declares", "covers"] as const;
export type MapLinkKind = (typeof MAP_LINK_KINDS)[number];
/** Where it was read. line 0 means the source has no line. date is when the source says so (commit or record time), null when unknown. */
export interface MapSource { repo: string; path: string; line: number; date: string | null }
export interface MapNode { id: string; kind: MapNodeKind; name: string; repo: string; source: MapSource; detail?: Record<string, string | null> }
/** `from` and `to` are node ids. */
export interface MapLink { from: string; to: string; kind: MapLinkKind; source: MapSource }
/** Something that could not be read or understood. It is never counted as nothing there. */
export interface MapUnread { repo: string; path: string | null; why: string }
export interface MapPart { nodes: MapNode[]; links: MapLink[]; unread: MapUnread[] }
export const mapId = (kind: MapNodeKind, repo: string, name: string): string => JSON.stringify([kind, repo, name]);
export const repoNode = (repo: string, date: string | null = null): MapNode => ({ id: mapId("repository", repo, repo), kind: "repository", name: repo, repo, source: { repo, path: ".", line: 0, date } });
export function knownMapPart(part: MapPart): MapPart {
  const nodes = part.nodes.filter((n) => (MAP_NODE_KINDS as readonly string[]).includes(n.kind)), ids = new Set(nodes.map((n) => n.id));
  return { nodes, links: part.links.filter((l) => (MAP_LINK_KINDS as readonly string[]).includes(l.kind) && ids.has(l.from) && ids.has(l.to)), unread: part.unread };
}

/** The committed files of a checkout at HEAD, read by object id: no links followed, nothing run. Null when there is no readable commit. */
export interface Committed { paths: string[]; date: string | null; read(path: string): string | null; /** Read many at once, so a large checkout is not one process per file. */ load(paths: readonly string[]): void }
export function committedFiles(dir: string): Committed | null {
  // The one file under .loki/ a repository commits for the system map: the capability list a person declares.
  const files = trackedFiles(dir, "HEAD", ".loki/capabilities.json");
  if (!files) return null;
  const byPath = new Map(files.map((f) => [f.path, f]));
  let date: string | null = null;
  try { date = safeGit(dir, ["log", "-1", "--format=%cI"], { timeout: 10000 }).trim() || null; } catch { /* unknown */ }
  const held = new Map<string, string>();
  /** One `cat-file --batch` for these blobs: "<id> blob <size>\n<bytes>\n" each. What it does not return is read one at a time. */
  const batch = (ids: string[]): void => {
    const r = safeGitSpawn(dir, ["--no-replace-objects", "cat-file", "--batch"], { input: ids.join("\n") + "\n", timeout: 60000 });
    if (r.status !== 0 || !r.stdout) return;
    const out = r.stdout;
    for (let at = 0; at < out.length;) {
      const end = out.indexOf(10, at);
      const m = end < 0 ? null : /^([a-f0-9]+) blob (\d+)$/.exec(out.toString("utf8", at, end));
      if (!m) return;
      const size = Number(m[2]);
      held.set(m[1]!, out.toString("utf8", end + 1, end + 1 + size));
      at = end + size + 2;
    }
  };
  return {
    paths: files.map((f) => f.path), date,
    load(paths) {
      let ids: string[] = [], bytes = 0;
      for (const path of paths) {
        const f = byPath.get(path);
        if (!f || f.bytes > MAX_BYTES || held.has(f.id)) continue;
        ids.push(f.id); bytes += f.bytes;
        if (bytes > 8 * MAX_BYTES) { batch(ids); ids = []; bytes = 0; }
      }
      if (ids.length) batch(ids);
    },
    read(path) {
      const f = byPath.get(path);
      if (!f || f.bytes > MAX_BYTES) return null;
      const known = held.get(f.id);
      if (known !== undefined) return known;
      try { return safeGit(dir, ["--no-replace-objects", "cat-file", "blob", f.id], { timeout: 10000 }); } catch { return null; }
    },
  };
}
