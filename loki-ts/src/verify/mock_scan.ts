// The made-up data gate of `loki verify`: finds a list, table or dashboard whose rows come from an array written in the source, a faker call or a
// placeholder, following named and default imports, re-exports and tsconfig paths to the declaration behind the rendered name. New file: it
// replaces a Python script that only the deleted shell verifier called.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { escapeRegex } from "../util/regex_escape.ts";

const EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cts", ".cjs", ".vue", ".svelte"];
const SOURCE_EXT: ReadonlySet<string> = new Set(EXTENSIONS);
const INDEX_EXCLUDED = /(^|\/)(node_modules|\.git|\.loki|\.next|\.cache|dist|build|out|coverage|storybook)(\/|$)|\.d\.(?:ts|mts|cts)$/i;
const RENDER_EXCLUDED = new RegExp(
  "(^|/)(node_modules|\\.git|\\.loki|\\.next|\\.cache|dist|build|out|coverage|__mocks__|__tests__|__fixtures__|fixtures?|mocks?|stories|storybook)(/|$)"
  + "|\\.(test|spec|stories|story|mock|fixture)\\.|\\.d\\.(?:ts|mts|cts)$|(^|/)msw|(^|/)setup", "i");

const NAME = "[A-Za-z_$][\\w$]*";
const DECLARATION = new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s+(${NAME})\\s*(?::[^=;]+)?=\\s*`, "g");
const STATE_DECLARATION = new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s*\\[\\s*(${NAME})[^\\]]*\\]\\s*(?::[^=;]+)?=\\s*`, "g");
const NAMED_IMPORT = /\bimport\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g;
const DEFAULT_IMPORT = new RegExp(`\\bimport\\s+(?!type\\b)(${NAME})\\s+from\\s*["']([^"']+)["']`, "g");
const DEFAULT_EXPORT_NAME = new RegExp(`\\bexport\\s+default\\s+(${NAME})\\s*;?`);
const DEFAULT_EXPORT = /\bexport\s+default\s+/;
const NAMED_REEXPORT = /\bexport\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g;
const STAR_REEXPORT = /\bexport\s*\*\s*from\s*["']([^"']+)["']/g;
const FAKER = /\bfaker\s*\./i;
const PLACEHOLDER = /lorem ipsum|john doe|jane doe|dummy data|example@example|\b(?:mock|fake|dummy|placeholder)(?:Data|Users?|Orders?|Customers?|Rows?|Records?)\b/i;
const words = (s: string): ReadonlySet<string> => new Set(s.split(" "));
const MOCK_WORDS = words("mock fake dummy placeholder sample fixture");
const OPERATIONAL_WORDS = words("user users order orders customer customers account accounts invoice invoices payment payments transaction transactions record records row rows "
  + "ticket tickets message messages notification notifications activity activities event events metric metrics analytics dashboard task tasks note notes product products "
  + "member members project projects job jobs lead leads contact contacts subscription subscriptions deployment deployments build builds");
const STATIC_WORDS = words("feature features benefit benefits plan plans pricing testimonial testimonials story stories comparison comparisons faq faqs navigation nav logo logos "
  + "step steps tier tiers quote quotes");
const JSX_TAG = /<[A-Za-z][A-Za-z0-9_.:-]*\b/;
const COLLECTION_PROP = new RegExp(`<(?:DataGrid|Table|List|Grid)\\b[^>]*\\b(?:rows|dataSource|items|data)\\s*=\\s*\\{\\s*(${NAME})[^{}]{0,500}\\}`, "gis");
const VUE_LOOP = new RegExp(`\\bv-for\\s*=\\s*["'][^"']*\\bin\\s+(${NAME})[^"']*["']`, "gi");
const SVELTE_LOOP = new RegExp(`\\{#each\\s+(${NAME})\\s+as\\b`, "gi");
const INLINE_MAP = /\[\s*\{(.{0,4000}?)\}\s*(?:,\s*\{.{0,4000}?\}\s*)*\]\s*\.map\s*\(/gs;
const OPERATIONAL_FIELD = /\b(?:id|email|role|status|amount|total|customer|order|user|invoice|payment|transaction)\s*:/gi;
const STRONG_FIELD = /\b(?:email|role|amount|total|customer|order|user|invoice|payment|transaction)\s*:/i;
const STATIC_FIELD = /\b(?:feature|title|description|benefit|plan|price|quote|question|answer|logo|step|tier)\s*:/i;
const NEXT_STATEMENT = /^\s*(?:(?:export\s+)?(?:const|let|var|function|class)\b|import\b|export\s+(?:default|\{|\*))/;

interface Declaration {
  file: string;
  name: string;
  expression: string;
  line: number;
}
type Sources = Map<string, string>;
type Declarations = Map<string, Map<string, Declaration>>;
export interface MockHit {
  file: string;
  line: number;
  snippet: string;
  reason: string;
  render_file: string;
}

const lineAt = (source: string, index: number): number => source.slice(0, index).split("\n").length;
const nameWords = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean).map((t) => t.toLowerCase());
const anyIn = (tokens: string[], set: ReadonlySet<string>): boolean => tokens.some((t) => set.has(t));
const isQuote = (c: string | undefined): boolean => c === "\"" || c === "'" || c === "`";

/** The end of a comment that starts at `i`, or -1 when none does. */
function commentEnd(source: string, i: number, limit: number): number {
  if (source[i] !== "/") return -1;
  if (source[i + 1] === "/") {
    const nl = source.indexOf("\n", i + 2);
    return nl < 0 || nl > limit ? limit : nl;
  }
  if (source[i + 1] === "*") {
    const close = source.indexOf("*/", i + 2);
    return close < 0 || close + 2 > limit ? limit : close + 2;
  }
  return -1;
}
/** One past the closing quote of the string that opens at `i`. */
function stringEnd(source: string, i: number, limit: number): number {
  const quote = source[i];
  let at = i + 1;
  while (at < limit) {
    if (source[at] === "\\") at += 2;
    else if (source[at] === quote) return at + 1;
    else if (source[at] === "\n" && quote !== "`") return i + 1; // an apostrophe in JSX text opens no string
    else at++;
  }
  return limit;
}

/** What is written after `=`, up to the semicolon or line that ends the statement. */
function initializer(source: string, start: number): string {
  const limit = Math.min(source.length, start + 50_000);
  let depth = 0;
  let i = start;
  while (i < limit) {
    const c = source[i]!;
    if (isQuote(c)) {
      i = stringEnd(source, i, limit);
      continue;
    }
    const past = commentEnd(source, i, limit);
    if (past >= 0) {
      i = past;
      continue;
    }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && depth > 0) depth--;
    else if (c === ";" && depth === 0) return source.slice(start, i);
    else if (c === "\n" && depth === 0 && NEXT_STATEMENT.test(source.slice(i + 1, limit))) return source.slice(start, i);
    i++;
  }
  return source.slice(start, limit);
}

function declarationsOf(file: string, source: string): Map<string, Declaration> {
  const found = new Map<string, Declaration>();
  for (const re of [DECLARATION, STATE_DECLARATION])
    for (const m of source.matchAll(re))
      found.set(m[1]!, { file, name: m[1]!, expression: initializer(source, m.index + m[0].length), line: lineAt(source, m.index) });
  return found;
}

function mockReason(d: Declaration): string {
  const tokens = nameWords(d.name);
  const fixed = anyIn(tokens, STATIC_WORDS);
  if (!fixed && anyIn(tokens, MOCK_WORDS)) return "explicit_mock_collection";
  if (FAKER.test(d.expression)) return "faker_collection";
  if (PLACEHOLDER.test(d.expression)) return "placeholder_collection";
  if (fixed) return "";
  const inline = /^\s*(?:(?:useState|ref|reactive|readonly|\$state)(?:<[^>]{1,500}>)?\s*\(\s*)?\[\s*\{/.test(d.expression);
  const operational = anyIn(tokens, OPERATIONAL_WORDS);
  const fields = (d.expression.match(OPERATIONAL_FIELD) ?? []).length >= 2 && STRONG_FIELD.test(d.expression);
  if (inline && (operational || fields)) return "inline_operational_collection";
  if (operational && /^\s*Array\.from\s*\(/.test(d.expression) && /=>\s*\(?\s*\{/.test(d.expression)) return "generated_operational_collection";
  return "";
}

/** Comments and strings as blanks, every position and line kept. */
function codeOnly(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const past = isQuote(source[i]) ? stringEnd(source, i, source.length) : commentEnd(source, i, source.length);
    if (past < 0) {
      out += source[i];
      i++;
      continue;
    }
    const end = Math.min(past, source.length);
    out += source.slice(i, end).replace(/[^\n]/g, " ");
    i = end;
  }
  return out;
}

function balanced(source: string, opening: number): string {
  if (source[opening] !== "(") return "";
  let depth = 0;
  for (let i = opening; i < Math.min(source.length, opening + 50_000); i++) {
    if (source[i] === "(") depth++;
    else if (source[i] === ")") {
      depth--;
      if (depth === 0) return source.slice(opening, i + 1);
    }
  }
  return "";
}

/** `rows.map(renderRow)`, where renderRow returns markup. */
function callbackRendersJsx(source: string, call: string): boolean {
  const name = new RegExp(`^\\(\\s*(${NAME})\\s*(?:,|\\))`).exec(call)?.[1];
  if (!name) return false;
  const d = declarationsOf("", source).get(name);
  if (d && d.expression.includes("=>") && JSX_TAG.test(d.expression)) return true;
  return new RegExp(`\\bfunction\\s+${escapeRegex(name)}\\s*\\([^)]*\\)\\s*\\{.{0,5000}?\\breturn\\s+(<[A-Za-z][A-Za-z0-9_.:-]*\\b)`, "s").test(source);
}

/** The index before the opening parenthesis that matches the one at `i`. */
function beforeParens(source: string, i: number): number {
  let depth = 0;
  for (let at = i; at >= 0; at--) {
    if (source[at] === ")") depth++;
    else if (source[at] === "(") {
      depth--;
      if (depth === 0) return at - 1;
    }
  }
  return -1;
}

/** The first name of `orders.filter(...).map`, read back from the dot of `.map` in code with its strings blanked. */
function mapRoot(source: string, dot: number): string {
  const space = (i: number): number => {
    let at = i;
    while (at >= 0 && /\s/.test(source[at]!)) at--;
    return at;
  };
  let i = dot - 1;
  let candidate = "";
  while (i >= 0) {
    i = space(i);
    if (source[i] === ")") i = space(beforeParens(source, i));
    const end = i + 1;
    while (i >= 0 && /[\p{L}\p{N}_$]/u.test(source[i]!)) i--;
    if (end === i + 1) return candidate;
    candidate = source.slice(i + 1, end);
    i = space(i);
    if (source[i] === "?") i--;
    if (source[i] !== ".") return candidate;
    i--;
  }
  return candidate;
}

function renderedNames(source: string): Set<string> {
  const out = new Set<string>();
  const code = codeOnly(source);
  for (const m of code.matchAll(/(?:\?\.|\.)\s*map\s*\(/g)) {
    const call = balanced(code, m.index + m[0].length - 1);
    if (!JSX_TAG.test(call) && !callbackRendersJsx(code, call)) continue;
    const root = mapRoot(code, m.index);
    if (root) out.add(root);
  }
  for (const m of code.matchAll(COLLECTION_PROP)) out.add(m[1]!);
  for (const re of [VUE_LOOP, SVELTE_LOOP])
    for (const m of source.matchAll(re)) out.add(m[1]!);
  return out;
}

const splitAs = (binding: string): [string, string] => {
  const m = /^(.*?)\s+as\s+(.*)$/s.exec(binding.trim());
  return m ? [m[1]!.trim(), m[2]!.trim()] : [binding.trim(), binding.trim()];
};

function importsOf(source: string): Map<string, { module: string; name: string }> {
  const out = new Map<string, { module: string; name: string }>();
  const plain = new RegExp(`^${NAME}$`);
  for (const m of source.matchAll(NAMED_IMPORT))
    for (const binding of m[1]!.split(",")) {
      const [name, local] = splitAs(binding);
      if (plain.test(name) && plain.test(local)) out.set(local, { module: m[2]!, name });
    }
  for (const m of source.matchAll(DEFAULT_IMPORT)) out.set(m[1]!, { module: m[2]!, name: "default" });
  return out;
}

function jsonc(path: string): Record<string, unknown> {
  try {
    const text = readFileSync(path, "utf8").replace(/\/\*.*?\*\//gs, "").replace(/(^|\s)\/\/.*$/gm, "$1").replace(/,\s*([}\]])/g, "$1");
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  }
  catch {
    return {};
  }
}

function moduleBases(root: string, importer: string, module: string): string[] {
  if (module.startsWith(".")) return [join(root, dirname(importer), module)];
  const out: string[] = [];
  for (const config of ["tsconfig.json", "jsconfig.json"]) {
    const compiler = jsonc(join(root, config))["compilerOptions"] as { baseUrl?: unknown; paths?: unknown } | undefined;
    if (!compiler || typeof compiler !== "object" || !compiler.paths || typeof compiler.paths !== "object") continue;
    const base = join(root, typeof compiler.baseUrl === "string" ? compiler.baseUrl : ".");
    for (const [pattern, targets] of Object.entries(compiler.paths)) {
      if (!Array.isArray(targets)) continue;
      const star = pattern.indexOf("*");
      let rest = "";
      if (star >= 0) {
        const head = pattern.slice(0, star);
        const tail = pattern.slice(star + 1);
        if (!module.startsWith(head) || !module.endsWith(tail)) continue;
        rest = module.slice(head.length, module.length - tail.length);
      }
      else if (module !== pattern) continue;
      for (const t of targets) if (typeof t === "string") out.push(join(base, t.replaceAll("*", rest)));
    }
  }
  if (out.length === 0 && /^[@~]\//.test(module)) out.push(join(root, "src", module.slice(2)));
  return out;
}

function resolveModule(root: string, importer: string, module: string): string {
  for (const base of moduleBases(root, importer, module))
    for (const at of [base, ...EXTENSIONS.map((e) => base + e), ...EXTENSIONS.map((e) => join(base, `index${e}`))]) {
      try {
        const real = realpathSync(at);
        const rel = relative(root, real);
        if (!rel.startsWith("..") && statSync(real).isFile() && SOURCE_EXT.has(extname(real).toLowerCase())) return rel;
      }
      catch {
        // no such file
      }
    }
  return "";
}

/** Every source file under the folder: a folder's own files first, then its folders, each in name order; links are not followed. */
function sourceFiles(tree: string): Sources {
  const out: Sources = new Map();
  const visit = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    }
    catch {
      return;
    }
    for (const e of entries) {
      const rel = prefix + e.name;
      if (!e.isFile() || !SOURCE_EXT.has(extname(e.name).toLowerCase()) || INDEX_EXCLUDED.test(rel)) continue;
      try {
        out.set(rel, readFileSync(join(dir, e.name), "utf8"));
      }
      catch {
        // unreadable: not scanned, and the count says so
      }
    }
    for (const e of entries) if (e.isDirectory() && !INDEX_EXCLUDED.test(`${prefix}${e.name}/`)) visit(join(dir, e.name), `${prefix}${e.name}/`);
  };
  visit(tree, "");
  return out;
}

class Tracer {
  constructor(private readonly root: string, private readonly sources: Sources, private readonly declared: Declarations) {}

  private exported(file: string, name: string, local: string, seen: Set<string>, trace: Set<string>): Declaration | null {
    const key = `${file}\0${name}`;
    if (!file || seen.has(key) || seen.size >= 12) return null;
    seen.add(key);
    trace.add(file);
    const source = this.sources.get(file) ?? "";
    const own = this.declared.get(file);
    if (name !== "default") {
      const direct = own?.get(name);
      if (direct) return direct;
    }
    else {
      const direct = own?.get(DEFAULT_EXPORT_NAME.exec(source)?.[1] ?? "");
      if (direct) return direct;
      const at = DEFAULT_EXPORT.exec(source);
      if (at) return { file, name: local, expression: initializer(source, at.index + at[0].length), line: lineAt(source, at.index) };
    }
    const follow = (module: string, wanted: string): Declaration | null => {
      const branch = new Set(trace);
      const got = this.exported(resolveModule(this.root, file, module), wanted, local, seen, branch);
      if (got) for (const f of branch) trace.add(f);
      return got;
    };
    for (const m of source.matchAll(NAMED_REEXPORT))
      for (const binding of m[1]!.split(",")) {
        const [original, as] = splitAs(binding);
        const got = as === name ? follow(m[2]!, original) : null;
        if (got) return got;
      }
    if (name === "default") return null;
    for (const m of source.matchAll(STAR_REEXPORT)) {
      const got = follow(m[1]!, name);
      if (got) return got;
    }
    return null;
  }

  /** The declaration behind a name used in `file`; `trace` collects every file the answer went through. */
  symbol(file: string, name: string, trace: Set<string>): Declaration | null {
    const direct = this.declared.get(file)?.get(name);
    if (direct) {
      trace.add(file);
      return direct;
    }
    const from = importsOf(this.sources.get(file) ?? "").get(name);
    if (!from) return null;
    const branch = new Set(trace);
    const got = this.exported(resolveModule(this.root, file, from.module), from.name, name, new Set(), branch);
    if (got) for (const f of branch) trace.add(f);
    return got;
  }

  /** The made-up data a declaration comes to, through `orders.filter(...)` and `useMemo(() => orders...)`. */
  mock(d: Declaration, trace: Set<string>, seen = new Set<string>()): { backing: Declaration; reason: string } | null {
    const key = `${d.file}\0${d.name}`;
    if (seen.has(key) || seen.size >= 12) return null;
    seen.add(key);
    trace.add(d.file);
    const reason = mockReason(d);
    if (reason) return { backing: d, reason };
    const from = referencedName(d.expression);
    const upstream = from ? this.symbol(d.file, from, trace) : null;
    return upstream ? this.mock(upstream, trace, seen) : null;
  }
}

function referencedName(expression: string): string {
  const direct = new RegExp(`^\\s*(${NAME})\\s*(?:\\?\\.)?\\.`).exec(expression)?.[1];
  if (direct && !["Array", "Object", "Math", "JSON"].includes(direct)) return direct;
  return new RegExp(`^\\s*(?:useMemo|computed)\\s*\\(\\s*(?:\\([^)]*\\)|${NAME})\\s*=>\\s*\\(?\\s*(${NAME})\\s*(?:\\?\\.|\\.|\\[)`).exec(expression)?.[1] ?? "";
}

/** How many changed source files there are, and the first made-up collection the change renders or declares. */
export function scanMockData(files: readonly string[], tree: string): { scanned: number; hit: MockHit | null } {
  const root = realpathSync(resolve(tree));
  const changed = new Set(files.filter((f) => SOURCE_EXT.has(extname(f).toLowerCase()) && !INDEX_EXCLUDED.test(f)));
  const sources = sourceFiles(root);
  const scanned = [...changed].filter((f) => sources.has(f)).length;
  const declared: Declarations = new Map([...sources].map(([f, s]) => [f, declarationsOf(f, s)]));
  const tracer = new Tracer(root, sources, declared);
  for (const [file, source] of sources) {
    if (RENDER_EXCLUDED.test(file)) continue;
    for (const name of [...renderedNames(source)].sort()) {
      const trace = new Set([file]);
      const d = tracer.symbol(file, name, trace);
      const bound = d ? tracer.mock(d, trace) : null;
      if (!bound || ![...trace].some((f) => changed.has(f))) continue;
      return { scanned, hit: { file: bound.backing.file, line: bound.backing.line, snippet: bound.backing.name.slice(0, 80), reason: bound.reason, render_file: file } };
    }
    if (!changed.has(file)) continue;
    const code = codeOnly(source);
    for (const m of code.matchAll(INLINE_MAP)) {
      const at = m.index + m[0].indexOf("{") + 1;
      const body = source.slice(at, at + m[1]!.length);
      const fields = (body.match(OPERATIONAL_FIELD) ?? []).length >= 2 && STRONG_FIELD.test(body) && !STATIC_FIELD.test(body);
      if (!JSX_TAG.test(balanced(code, m.index + m[0].length - 1))) continue;
      if (fields || FAKER.test(body) || PLACEHOLDER.test(body))
        return { scanned, hit: { file, line: lineAt(source, m.index), snippet: "inline array map", reason: "direct_inline_operational_collection", render_file: file } };
    }
  }
  return { scanned, hit: null };
}

/** One digest over the changed files as they are now, so the note below can be tied to what was read. */
function changedDigest(files: readonly string[], tree: string): string {
  const h = createHash("sha256");
  for (const rel of [...new Set(files)].sort()) {
    h.update(`${rel}\0`);
    const at = join(tree, rel);
    try {
      const st = lstatSync(at);
      if (st.isSymbolicLink()) h.update("symlink\0").update(readlinkSync(at));
      else if (st.isFile()) h.update("file\0").update(createHash("sha256").update(readFileSync(at)).digest());
      else h.update("missing\0");
    }
    catch (e) {
      h.update((e as NodeJS.ErrnoException).code === "ENOENT" ? "missing\0" : "unreadable\0");
    }
    h.update("\0");
  }
  return h.digest("hex");
}

/** The scan with its note at `out` (.loki/verification/nomock-scan.json). The note is for people to read: nothing trusts it later. */
export function mockScanGate(files: readonly string[], tree: string, out: string, baseSha: string): { scanned: number; hit: MockHit | null } {
  const { scanned, hit } = scanMockData(files, tree);
  const note = {
    schema_version: 2,
    scanned,
    hit: hit !== null,
    file: hit?.file ?? "",
    line: hit?.line ?? 0,
    snippet: hit?.snippet ?? "",
    reason: hit?.reason ?? "",
    render_file: hit?.render_file ?? "",
    base_sha: baseSha,
    source_digest: changedDigest(files, tree),
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(`${out}.tmp`, JSON.stringify(note, null, 2));
  renameSync(`${out}.tmp`, out);
  return { scanned, hit };
}
