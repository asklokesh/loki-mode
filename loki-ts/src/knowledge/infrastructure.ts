// What the committed files of each repository declare as infrastructure: Terraform, CloudFormation, Helm, Kustomize and plain Kubernetes. Parsing only: no
// tool runs and nothing is rendered or resolved. Variable defaults, chart values and Secret data are never copied into a node. What cannot be read or
// understood is listed in unread.
import { isTestSidePath } from "../util/test_file_text.ts";
import { NOT_RUNTIME } from "./databases.ts";
import { posix } from "node:path";
import { redactSecrets } from "../util/redact.ts";
import { committedFiles, mapId, repoNode, type MapPart, type RepoRef } from "./edges.ts";

type Obj = Record<string, unknown>;
type Detail = Record<string, string | null>;
type Add = (path: string, line: number, address: string, detail: Detail) => void;
type Unread = (path: string, why: string) => void;

const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** A short single line that carries no credential, else null. */
const clean = (v: unknown): string | null =>
  typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v) && !/:\/\/[^/]*@/.test(v) && redactSecrets(v) === v ? v : null;
const lineAt = (s: string, index: number): number => s.slice(0, Math.max(0, index)).split("\n").length;
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const remote = (ref: string): boolean => /:\/\/|^git@|^git::|^(github|bitbucket)\.com\//.test(ref);

/** HCL with comments and the insides of strings and heredocs blanked, offsets and newlines kept. Null when one of them never ends. */
function maskHcl(source: string): string | null {
  const out = source.split("");
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
  };
  /** From an opening quote to the index after the closing one, or -1. Templates may hold strings of their own. */
  const quoted = (start: number): number => {
    for (let i = start + 1; i < source.length; i++) {
      const c = source[i];
      if (c === "\\") i++;
      else if (c === '"') return i + 1;
      else if (c === "\n") return -1;
      else if (source.startsWith("$${", i) || source.startsWith("%%{", i)) i += 2;
      else if (source.startsWith("${", i) || source.startsWith("%{", i)) {
        let depth = 1;
        for (i += 2; i < source.length && depth > 0; i++) {
          if (source[i] === '"') {
            const end = quoted(i);
            if (end < 0) return -1;
            i = end - 1;
          } else if (source[i] === "{") depth++;
          else if (source[i] === "}") depth--;
        }
        if (depth > 0) return -1;
        i--;
      }
    }
    return -1;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '"') {
      const end = quoted(i);
      if (end < 0) return null;
      blank(i + 1, end - 1);
      i = end - 1;
    } else if (c === "#" || source.startsWith("//", i)) {
      const end = source.indexOf("\n", i);
      blank(i, end < 0 ? source.length : end);
      i = end < 0 ? source.length : end;
    } else if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return null;
      blank(i, end + 2);
      i = end + 1;
    } else if (source.startsWith("<<", i)) {
      const open = /^<<-?([A-Za-z_][\w-]*)\r?\n/.exec(source.slice(i, i + 200));
      if (!open) continue;
      const close = new RegExp(`\\n[ \\t]*${open[1]}[ \\t\\r]*(?=\\n|$)`, "g");
      close.lastIndex = i + open[0].length - 1;
      const end = close.exec(source);
      if (!end) return null;
      blank(i, end.index + end[0].length);
      i = end.index + end[0].length - 1;
    }
  }
  return out.join("");
}

interface HclBlock { type: string; labels: string[]; line: number; open: number; close: number }

/** Top level blocks. Null when the braces do not balance. */
function hclBlocks(source: string, masked: string): HclBlock[] | null {
  const blocks: HclBlock[] = [];
  let depth = 0, current: HclBlock | null = null;
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === "{") {
      if (depth++ > 0) continue;
      const start = masked.lastIndexOf("\n", i) + 1;
      const head = /^([ \t]*)([A-Za-z_][\w-]*)((?:[ \t]+(?:"[^"\n]*"|[A-Za-z_][\w-]*))*)[ \t]*$/.exec(masked.slice(start, i));
      if (!head) continue;
      const from = start + head[1]!.length + head[2]!.length;
      const labels = [...source.slice(from, from + head[3]!.length).matchAll(/"([^"\n]*)"|([A-Za-z_][\w-]*)/g)].map((m) => m[1] ?? m[2]!);
      current = { type: head[2]!, labels, line: lineAt(source, start), open: i + 1, close: i + 1 };
    } else if (masked[i] === "}") {
      if (--depth < 0) return null;
      if (depth === 0 && current) {
        current.close = i;
        blocks.push(current);
        current = null;
      }
    }
  }
  return depth === 0 ? blocks : null;
}

/** The attributes of the block itself (nested blocks blanked): the literal string, or null when the value is an expression. */
function hclAttributes(source: string, masked: string, block: HclBlock): Map<string, string | null> {
  let depth = 0;
  const own = masked.slice(block.open, block.close).split("").map((c) => {
    if (c === "{") depth++;
    const kept = depth === 0 || c === "\n" ? c : " ";
    if (c === "}") depth--;
    return kept;
  }).join("");
  const out = new Map<string, string | null>();
  for (const m of own.matchAll(/^[ \t]*([A-Za-z_][\w-]*)[ \t]*=(?!=)/gm)) {
    const at = block.open + m.index + m[0].length;
    const literal = /^[ \t]*"((?:[^"\\\n]|\\.)*)"[ \t\r]*(?=\n|\}|#|\/\/|$)/.exec(source.slice(at, block.close));
    out.set(m[1]!, literal && !/(^|[^$])\$\{|(^|[^%])%\{/.test(literal[1]!) ? literal[1]! : null);
  }
  return out;
}

const NAMING = ["name", "identifier", "bucket", "function_name", "cluster_identifier"];

function terraformEntry(path: string, line: number, type: string, labels: readonly string[], attributes: ReadonlyMap<string, string | null>, add: Add, unread: Unread): void {
  if (type !== "resource" && type !== "data" && type !== "module") return;
  if (labels.length !== (type === "module" ? 1 : 2) || labels.some((l) => !clean(l))) return unread(path, `line ${line}: a ${type} block whose labels were not understood`);
  const address = type === "resource" ? labels.join(".") : `${type}.${labels.join(".")}`;
  const detail: Detail = { tool: "terraform", type: type === "module" ? "module" : labels[0]!, block: type, resourceName: null };
  if (attributes.has("count") || attributes.has("for_each")) unread(path, `${address}: count or for_each is not evaluated, so the number of instances is unknown`);
  if (type === "module") {
    detail.moduleSource = clean(attributes.get("source"));
    if (detail.moduleSource === null) unread(path, `${address}: the module source is not a plain value that can be shown`);
    else if (!/^\.\.?\//.test(detail.moduleSource)) unread(path, `${address}: the module is outside these files and was not read`);
  } else {
    const key = NAMING.find((k) => attributes.has(k));
    if (key) {
      detail.resourceName = clean(attributes.get(key));
      if (detail.resourceName === null) unread(path, `${address}: ${key} is not a plain value, so the deployed name is unknown`);
    }
  }
  add(path, line, address, detail);
}

function terraform(path: string, source: string, add: Add, unread: Unread): void {
  const masked = maskHcl(source);
  const blocks = masked === null ? null : hclBlocks(source, masked);
  if (masked === null || blocks === null) return unread(path, "the Terraform file could not be parsed");
  for (const b of blocks) terraformEntry(path, b.line, b.type, b.labels, hclAttributes(source, masked, b), add, unread);
}

function terraformJson(path: string, source: string, add: Add, unread: Unread): void {
  let doc: Obj;
  try { doc = obj(JSON.parse(source)); } catch { return unread(path, "the Terraform JSON file could not be parsed"); }
  const entry = (type: string, labels: string[], body: unknown): void => {
    const attributes = new Map(Object.entries(obj(Array.isArray(body) ? body[0] : body)).map(([k, v]): [string, string | null] => [k, typeof v === "string" && !v.includes("${") ? v : null]));
    terraformEntry(path, lineAt(source, source.indexOf(`"${labels.at(-1)!}"`)), type, labels, attributes, add, unread);
  };
  for (const type of ["resource", "data"]) for (const [kind, named] of Object.entries(obj(doc[type]))) for (const [name, body] of Object.entries(obj(named))) entry(type, [kind, name], body);
  for (const [name, body] of Object.entries(obj(doc.module))) entry("module", [name], body);
}

const UNRESOLVED = "__unresolved__";
/** CloudFormation short forms (!Ref, !Sub ...) become a marker, so a reference is never read as a plain value. */
const untag = (s: string): string =>
  s.replace(/([:\-[,][ \t]+)!(?:Ref|Sub|GetAtt|Join|Select|Split|FindInMap|ImportValue|GetAZs|Base64|Cidr|If|Equals|Not|And|Or|Condition|Transform)\b[ \t]*("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|\[[^\]\n]*\]|[^\s,\]}#|>&][^\s,\]}#]*)?/g,
    (_all, lead: string, value: string | undefined) => (value === undefined ? lead : `${lead}"${UNRESOLVED}"`));

/** Documents of a YAML stream (or one JSON file) with the line each starts on. A document that does not parse has no value. */
function documents(path: string, source: string): { text: string; line: number; value?: unknown }[] {
  if (path.endsWith(".json")) {
    try { return [{ text: source, line: 1, value: JSON.parse(source) }]; } catch { return [{ text: source, line: 1 }]; }
  }
  const chunks: { text: string; line: number }[] = [{ text: "", line: 1 }];
  source.split("\n").forEach((l, i) => {
    if (/^---(\s|$)/.test(l)) chunks.push({ text: "", line: i + 2 });
    else chunks.at(-1)!.text += `${l}\n`;
  });
  return chunks.filter((c) => c.text.trim()).map((c) => {
    try { return { ...c, value: Bun.YAML.parse(untag(c.text)) as unknown }; } catch { return c; }
  });
}

const looksLikeInfrastructure = (s: string): boolean =>
  (/^\s*["']?apiVersion["']?\s*:/m.test(s) && /^\s*["']?kind["']?\s*:/m.test(s)) || /AWSTemplateFormatVersion|AWS::\w+::/.test(s);

function cloudFormation(path: string, doc: { text: string; line: number }, value: Obj, add: Add, unread: Unread): boolean {
  const resources = Object.entries(obj(value.Resources));
  const typed = resources.some(([, r]) => /^(AWS|Custom|Alexa)::/.test(String(obj(r).Type ?? "")));
  if (!typed && value.AWSTemplateFormatVersion === undefined) return false;
  if (value.Transform !== undefined) unread(path, "the template uses a transform, which is not applied");
  if (!resources.length) unread(path, "the template lists no readable resources");
  for (const [id, raw] of resources) {
    const resource = obj(raw), type = clean(resource.Type);
    if (!clean(id) || !type) { unread(path, "a template resource without a readable id and type"); continue; }
    const at = new RegExp(`^[ \\t]*["']?${escape(id)}["']?[ \\t]*:`, "m").exec(doc.text);
    const detail: Detail = { tool: "cloudformation", type, resourceName: null };
    const properties = obj(resource.Properties);
    const key = Object.keys(properties).find((k) => /^(Name|(Table|Bucket|Queue|Topic|Function|Cluster|Service|Stream|Role)Name|DBInstanceIdentifier)$/.test(k));
    if (key) {
      const v = properties[key];
      detail.resourceName = typeof v === "string" && v !== UNRESOLVED && !v.includes("${") ? clean(v) : null;
      if (detail.resourceName === null) unread(path, `${id}: ${key} is not a plain value, so the deployed name is unknown`);
    }
    if (resource.Condition !== undefined) unread(path, `${id}: depends on a condition that is not evaluated`);
    add(path, doc.line + (at ? lineAt(doc.text, at.index) - 1 : 0), id, detail);
  }
  return true;
}

function kubernetes(path: string, line: number, value: Obj, add: Add, unread: Unread): void {
  const { apiVersion, kind } = value;
  if (typeof apiVersion !== "string" || typeof kind !== "string") return;
  if (/^(backstage\.io|skaffold|kustomize\.config\.k8s\.io)\//.test(apiVersion)) return;
  if (kind === "List") {
    for (const item of list(value.items)) kubernetes(path, line, obj(item), add, unread);
    return;
  }
  const metadata = obj(value.metadata), name = clean(metadata.name), type = clean(kind);
  if (!type || !name) return unread(path, `line ${line}: a Kubernetes object without a plain kind and name`);
  const namespace = clean(metadata.namespace);
  // Only these fields are copied: the data of a Secret or ConfigMap stays in the file.
  add(path, line, `${type}/${namespace ? `${namespace}/` : ""}${name}`, { tool: "kubernetes", type, resourceName: name, namespace });
}

function chart(path: string, source: string, add: Add, unread: Unread): void {
  let doc: Obj;
  try { doc = obj(Bun.YAML.parse(source)); } catch { return unread(path, "the Helm chart file could not be parsed"); }
  const name = clean(doc.name);
  if (!name) return unread(path, "the Helm chart has no readable name");
  add(path, lineAt(source, source.search(/^name\s*:/m)), `chart/${name}`, { tool: "helm", type: "chart", resourceName: name, version: clean(String(doc.version ?? "")) });
  unread(path, "Helm templates are not rendered and values are not applied, so what the chart creates is unknown");
  if (list(doc.dependencies).length) unread(path, "chart dependencies were not read");
}

const KUSTOMIZATION = /(^|\/)(kustomization\.ya?ml|Kustomization)$/;

/** A kustomization and the files it applies as patches: a patch is part of an object, not an object of its own. */
function kustomization(path: string, source: string, add: Add, unread: Unread): string[] {
  let doc: Obj;
  try { doc = obj(Bun.YAML.parse(source)); } catch { unread(path, "the kustomization could not be parsed"); return []; }
  const dir = posix.dirname(path);
  add(path, 1, `kustomization/${dir}`, { tool: "kustomize", type: clean(doc.kind) ?? "Kustomization", resourceName: null, namespace: clean(doc.namespace) });
  if ([...list(doc.resources), ...list(doc.bases), ...list(doc.components)].some((r) => typeof r !== "string" || remote(r))) unread(path, "remote resources were not read");
  const patches = [...list(doc.patches), ...list(doc.patchesStrategicMerge), ...list(doc.patchesJson6902)]
    .map((p) => (typeof p === "string" ? p : obj(p).path)).filter((p): p is string => typeof p === "string" && !p.includes("\n"));
  const changes = ["patches", "patchesStrategicMerge", "patchesJson6902", "namePrefix", "nameSuffix", "replacements", "images", "replicas", "transformers"];
  if (changes.some((k) => doc[k] !== undefined)) unread(path, "patches and other changes are not applied, so the built objects may differ from the files");
  if (["configMapGenerator", "secretGenerator", "generators", "helmCharts"].some((k) => doc[k] !== undefined)) unread(path, "generated objects were not built");
  return patches.map((p) => posix.join(dir, p));
}

export function infrastructureMap(repos: readonly RepoRef[]): MapPart {
  const part: MapPart = { nodes: [], links: [], unread: [] };
  for (const repo of repos) {
    const committed = committedFiles(repo.dir);
    const files = committed && { ...committed, paths: committed.paths.filter((p) => !isTestSidePath(p) && !NOT_RUNTIME.test(p)) };
    if (!files) { part.unread.push({ repo: repo.name, path: null, why: "no readable commit" }); continue; }
    const from = repoNode(repo.name, files.date);
    const ids = new Set<string>();
    const unread: Unread = (path, why) => void part.unread.push({ repo: repo.name, path, why });
    const add: Add = (path, line, address, detail) => {
      let id = mapId("infrastructure", repo.name, `${path}#${address}`);
      if (ids.has(id)) id = mapId("infrastructure", repo.name, `${path}#${address}#${line}`);
      if (ids.has(id)) return;
      if (!ids.size) part.nodes.push(from);
      ids.add(id);
      const source = { repo: repo.name, path, line, date: files.date };
      part.nodes.push({ id, kind: "infrastructure", name: address, repo: repo.name, source, detail });
      part.links.push({ from: from.id, to: id, kind: "declares", source });
    };
    const read = (path: string): string | null => {
      const content = files.read(path);
      if (content === null) unread(path, "the file is too large or could not be read");
      return content;
    };
    const charts = files.paths.filter((p) => posix.basename(p) === "Chart.yaml").map(posix.dirname);
    const templated = (p: string): boolean => charts.some((d) => p.startsWith(d === "." ? "templates/" : `${d}/templates/`));
    const patches = new Set<string>();
    files.load(files.paths.filter((p) => /\.(tf|ya?ml|json)$/.test(p)));
    for (const path of files.paths.filter((p) => KUSTOMIZATION.test(p))) {
      const content = read(path);
      if (content !== null) for (const p of kustomization(path, content, add, unread)) patches.add(p);
    }
    for (const path of files.paths) {
      const tf = path.endsWith(".tf"), tfJson = path.endsWith(".tf.json");
      if (!tf && !/\.(ya?ml|json)$/.test(path)) continue;
      if (KUSTOMIZATION.test(path) || templated(path) || patches.has(path) || /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|tsconfig[\w.-]*\.json)$/.test(path)) continue;
      const content = read(path);
      if (content === null) continue;
      if (tf) terraform(path, content, add, unread);
      else if (tfJson) terraformJson(path, content, add, unread);
      else if (posix.basename(path) === "Chart.yaml") chart(path, content, add, unread);
      else {
        for (const doc of documents(path, content)) {
          if (doc.value === undefined) {
            if (looksLikeInfrastructure(doc.text)) unread(path, doc.text.includes("{{") ? `line ${doc.line}: templated, not rendered` : `line ${doc.line}: could not be parsed`);
            continue;
          }
          const value = obj(doc.value);
          if (cloudFormation(path, doc, value, add, unread)) continue;
          const kind = /^kind[ \t]*:/m.exec(doc.text);
          kubernetes(path, doc.line + (kind ? lineAt(doc.text, kind.index) - 1 : 0), value, add, unread);
        }
      }
    }
  }
  return part;
}
