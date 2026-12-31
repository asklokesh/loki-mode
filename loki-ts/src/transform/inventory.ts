// transform/inventory.ts: what the old system is made of, read from one commit of it: units, entry points, data stores, dependencies.
// Reading only: no model, no build, nothing run. What it could not read it names (not_read), so a gap never looks like an empty answer.
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { listRepoFiles } from "../engine10/repomap.ts";
import { type Estate, readEstate } from "../estate/index.ts";
import { MAX_BYTES } from "../estate/types.ts";
import { buildTestMap } from "../engine10/testmap.ts";
import { importTargets } from "../features/dependents.ts";
import { excludedPaths } from "../project_model/linguist.ts";
import { posix, readJsResolve } from "../util/js_resolve.ts";
import { redactSecrets } from "../util/redact.ts";
import { pyprojectRuntimeRequirements, setupCfgRuntimeRequirements, setupPyRuntimeRequirements } from "../util/python.ts";
import { type Link, unitsInOrder } from "./cluster.ts";

const LANGUAGE: Readonly<Record<string, string>> = {
  ".py": "Python", ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript", ".ts": "TypeScript", ".tsx": "TypeScript",
  ".java": "Java", ".kt": "Kotlin", ".scala": "Scala", ".rb": "Ruby", ".php": "PHP", ".pl": "Perl", ".pm": "Perl", ".sh": "Shell", ".bash": "Shell",
  ".c": "C", ".h": "C", ".cc": "C++", ".cpp": "C++", ".hpp": "C++", ".cob": "COBOL", ".cbl": "COBOL", ".cpy": "COBOL", ".go": "Go", ".cs": "C#",
  ".vb": "Visual Basic", ".bas": "Visual Basic", ".rs": "Rust", ".f": "Fortran", ".f90": "Fortran", ".sql": "SQL", ".groovy": "Groovy", ".tcl": "Tcl",
};
const CONFIG_RE = /\.(ya?ml|toml|ini|cfg|conf|properties|xml|json|env)$|(^|\/)(\.env[^/]*|Dockerfile[^/]*|Procfile|crontab)$/i;

export interface InventoryUnit { files: string[]; lines: number; uses: number[] }
export interface EntryPoint { path: string; how: string }
export interface DataStore { kind: string; places: number; seen_at: string[] }
export interface Dependency { ecosystem: string; name: string; version: string; declared_in: string }
/** One system a reader in estate/ knows. A count is null when nothing was found and something was not read: unknown, which is not 0. */
export interface SystemSummary { kind: string; units: number | null; links: number | null; uncertain_links: number | null; fields: number | null; unread: number }
export interface Inventory {
  schema: "loki.inventory/1";
  /** When it was read, and the commit it describes. */
  at: string;
  commit: string;
  files: number;
  languages: Record<string, number>;
  /** Files that import each other in a circle are one unit; `uses` are indexes into this list, and a unit comes after what it uses. */
  units: InventoryUnit[];
  entry_points: EntryPoint[];
  data_stores: DataStore[];
  tables: string[];
  dependencies: Dependency[];
  tests: string[];
  /** Absent when no reader knows any file here. */
  systems?: SystemSummary[];
  not_read: string[];
}

const SHEBANG_LANGUAGE: readonly [RegExp, string][] = [[/python/, "Python"], [/perl/, "Perl"], [/ruby/, "Ruby"], [/node/, "JavaScript"], [/\b(?:ba|da|k)?sh\b/, "Shell"]];
/** By extension, else (a file with no extension) by its first line. */
export function languageOf(rel: string, text: () => string): string | null {
  const ext = extname(rel).toLowerCase();
  if (ext) return LANGUAGE[ext] ?? null;
  const first = /^#!(.*)/.exec(text())?.[1];
  return first === undefined ? null : SHEBANG_LANGUAGE.find(([re]) => re.test(first))?.[1] ?? null;
}

/** A file's text, or why it is not read as text. */
const load = (root: string, rel: string): { text: string; why?: string } => {
  try {
    if (statSync(join(root, rel)).size > MAX_BYTES) return { text: "", why: `larger than ${MAX_BYTES} bytes` };
    const raw = readFileSync(join(root, rel));
    return raw.includes(0) ? { text: "", why: "holds a NUL byte" } : { text: raw.toString("utf8") };
  } catch {
    return { text: "" }; // a link to nowhere
  }
};
const read = (root: string, rel: string): string => load(root, rel).text;

// ---- links between files ----

/** Per language: the words that name another file. A `::`, `\` or `.` in a name is a folder step. JavaScript, TypeScript and Python go through features/dependents.ts. */
const LINK_WORDS: Readonly<Record<string, RegExp>> = {
  Java: /^\s*import\s+(?:static\s+)?([\w.]+)/gm,
  Kotlin: /^\s*import\s+([\w.]+)/gm,
  Scala: /^\s*import\s+([\w.]+)/gm,
  Groovy: /^\s*import\s+(?:static\s+)?([\w.]+)/gm,
  Ruby: /^\s*(?:require|require_relative|load)\s*\(?\s*['"]([^'"]+)['"]/gm,
  PHP: /\b(?:require|include)(?:_once)?\b[^'";\n]*['"]\/?([^'"]+)['"]|^\s*use\s+([\w\\]+)/gm,
  Perl: /^\s*(?:use|require|do)\s+['"]?([A-Za-z_][\w:./]*)/gm,
  Shell: /^\s*(?:\.|source)\s+["']?(?:\$[^/\s]*\/)?([\w./-]+)/gm,
  C: /^\s*#\s*include\s+"([^"]+)"/gm,
  "C++": /^\s*#\s*include\s+"([^"]+)"/gm,
  COBOL: /\b(?:CALL\s+['"]|COPY\s+['"]?)([\w-]+)/gi,
  Go: /^\s*(?:import\s+)?(?:\w+\s+)?"([\w.\-/]+)"\s*$/gm,
};
const PACKAGE_NAMES = new Set(["Java", "Kotlin", "Scala", "Groovy"]); // a name is always a package path: shop.util.Text.pad ends in no file extension
const VIA_IMPORTS = new Set(["Python", "JavaScript", "TypeScript"]);

const stem = (p: string): string => p.slice(0, p.length - extname(p).length);

function linkFinder(root: string, sources: ReadonlyMap<string, string>): (rel: string, text: string) => string[] {
  const js = readJsResolve(root);
  const bySuffix = new Map<string, string[]>(); // the last name of a path, lower case, to every file that ends in it
  for (const f of sources.keys()) {
    const last = basename(stem(f)).toLowerCase();
    bySuffix.set(last, [...(bySuffix.get(last) ?? []), f]);
  }
  const named = (rel: string, found: string): string[] => {
    const word = found.replace(/\.$/, ""); // the package of an import that ends in .*
    const dotted = PACKAGE_NAMES.has(sources.get(rel)!) || (!word.includes("/") && !/\.\w{1,4}$/.test(word));
    let path = word.replace(/::|\\/g, "/");
    if (dotted) path = path.replace(/\./g, "/");
    const near = posix(join(dirname(rel), path));
    for (const p of [near, posix(path)]) if (sources.has(p)) return [p];
    const tail = stem(posix(path.replace(/^(\.\.?\/)+/, ""))) || path;
    for (let t = tail; t; t = t.includes("/") ? dirname(t) : "") { // Class.member and Outer.Inner name the file one or two steps up
      const hits = (bySuffix.get(basename(t).toLowerCase()) ?? []).filter((f) => {
        const s = stem(f).toLowerCase();
        return s === t.toLowerCase() || s.endsWith(`/${t.toLowerCase()}`);
      });
      if (hits.length > 0) return [hits.find((f) => dirname(f) === dirname(rel)) ?? hits[0]!];
      if (!dotted) break;
    }
    // A package named as a whole: a Go import path ends in its folder, a Java package is the end of its folder.
    if (sources.get(rel) === "Go") return [...sources.keys()].filter((f) => dirname(f) !== "." && `/${path}`.endsWith(`/${dirname(f)}`));
    return dotted ? [...sources.keys()].filter((f) => `/${dirname(f)}`.endsWith(`/${path}`)) : [];
  };
  return (rel, text) => {
    const language = sources.get(rel)!;
    if (VIA_IMPORTS.has(language)) return importTargets(extname(rel) ? rel : `${rel}.py`, text, js).filter((t) => sources.has(t));
    const words = LINK_WORDS[language];
    return words ? [...text.matchAll(words)].flatMap((m) => named(rel, (m[1] ?? m[2])!)) : [];
  };
}

/** A start line or a package address is copied into the record, and can hold a password. */
const withoutSecrets = (s: string): string => redactSecrets(s).replace(/(\s--?(?:password|passwd|pwd|token|secret|api-?key)\s+|\bmysql\w*\b[^\n]*?\s-p)(?=\S)[^\s\]]+/gi, "$1[REDACTED]");

// ---- entry points ----

const MAIN_WORDS: readonly [string, RegExp][] = [
  ["Python", /^if\s+__name__\s*==\s*['"]__main__['"]/m],
  ["Java", /\bpublic\s+static\s+void\s+main\s*\(/],
  ["Kotlin", /^fun\s+main\s*\(/m],
  ["Go", /^func\s+main\s*\(\s*\)/m],
  ["C", /^\s*(?:int|void)\s+main\s*\(/m],
  ["C++", /^\s*(?:int|void)\s+main\s*\(/m],
  ["C#", /\bstatic\s+(?:async\s+)?(?:void|int|Task)\s+Main\s*\(/],
  ["Rust", /^\s*fn\s+main\s*\(/m],
];

function entryPoints(root: string, sources: ReadonlyMap<string, string>, files: readonly string[]): EntryPoint[] {
  const out: EntryPoint[] = [];
  for (const [rel, language] of sources) {
    const text = read(root, rel);
    if (text.startsWith("#!")) out.push({ path: rel, how: `script: ${text.slice(2, text.indexOf("\n") >>> 0).trim()}` });
    else if (MAIN_WORDS.some(([l, re]) => l === language && re.test(text))) out.push({ path: rel, how: "main" });
    else if (language === "COBOL" && /\bPROCEDURE\s+DIVISION\s*\./i.test(text)) out.push({ path: rel, how: "main program" });
    else if (language === "Perl" && rel.endsWith(".pl")) out.push({ path: rel, how: "script" });
    else if (language === "PHP" && basename(rel) === "index.php") out.push({ path: rel, how: "web page" });
  }
  for (const rel of files) {
    const name = basename(rel);
    const text = /^(package\.json|Procfile|Dockerfile.*|setup\.(py|cfg)|pyproject\.toml|crontab)$/.test(name) ? read(root, rel) : "";
    if (!text) continue;
    if (name === "package.json") {
      const pkg = jsonOf(text) as { scripts?: Record<string, string>; bin?: string | Record<string, string>; main?: string };
      if (pkg.scripts?.["start"]) out.push({ path: rel, how: `npm start: ${pkg.scripts["start"]}` });
      for (const b of typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {})) out.push({ path: rel, how: `command: ${b}` });
    } else if (name === "Procfile") {
      for (const m of text.matchAll(/^(\w+):\s*(.+)$/gm)) out.push({ path: rel, how: `${m[1]}: ${m[2]}` });
    } else if (name.startsWith("Dockerfile")) {
      for (const m of text.matchAll(/^(?:CMD|ENTRYPOINT)\s+(.+)$/gm)) out.push({ path: rel, how: `container: ${m[1]}` });
    } else if (name === "crontab") {
      for (const m of text.matchAll(/^\s*(?:[\d*/,-]+\s+){5}(.+)$/gm)) out.push({ path: rel, how: `cron: ${m[1]}` });
    } else {
      for (const m of text.matchAll(/^\s*['"]?([\w.-]+)['"]?\s*=\s*['"]?([\w.]+:[\w.]+)['"]?/gm)) out.push({ path: rel, how: `command ${m[1]}: ${m[2]}` });
    }
  }
  return out;
}

// ---- data stores ----

const STORES: readonly [string, RegExp][] = [
  ["PostgreSQL", /\bpostgres(?:ql)?:\/\/|jdbc:postgresql:|\bpsycopg2?\b|\bpg_connect\b|(?:require\(|from\s+)['"]pg['"]|image:\s*\S*\bpostgres\b|dbi:Pg:/i],
  ["MySQL or MariaDB", /\bmysql:\/\/|jdbc:(?:mysql|mariadb):|\bMySQLdb\b|\bpymysql\b|\bmysqli?_connect\b|(?:require\(|from\s+)['"]mysql2?['"]|image:\s*\S*\b(?:mysql|mariadb)\b|dbi:mysql:/i],
  ["SQL Server", /jdbc:sqlserver:|\bpymssql\b|\bSqlConnection\b|(?:require\(|from\s+)['"]mssql['"]|image:\s*\S*mssql/i],
  ["Oracle", /jdbc:oracle:|\bcx_Oracle\b|\boracledb\b|\boci_connect\b|dbi:Oracle:/i],
  ["SQLite", /jdbc:sqlite:|\bsqlite3?\b|dbi:SQLite:/i],
  ["ODBC database", /\bpyodbc\b|\bodbc_connect\b|dbi:ODBC:/i],
  ["DB2 or embedded SQL", /jdbc:db2:|\bEXEC\s+SQL\b/i],
  ["MongoDB", /\bmongodb(?:\+srv)?:\/\/|\bpymongo\b|\bMongoClient\b|(?:require\(|from\s+)['"]mongoose['"]|image:\s*\S*\bmongo\b/i],
  ["Redis", /\brediss?:\/\/|^\s*(?:import|from)\s+redis\b|(?:require\(|from\s+)['"](?:io)?redis['"]|image:\s*\S*\bredis\b/i],
  ["Memcached", /\bmemcached?\b/i],
  ["Elasticsearch", /\belasticsearch\b/i],
  ["DynamoDB", /\bdynamodb\b/i],
  ["S3 storage", /\bs3:\/\/|(?:client|resource)\(\s*['"]s3['"]|\bS3Client\b/],
  ["DBM or shelve file", /^\s*import\s+(?:shelve|dbm|anydbm)\b|\bDB_File\b/],
  ["COBOL data file", /\bSELECT\s+[\w-]+\s+ASSIGN\s+TO\b/i],
];
const TABLE_RE = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([\w.]+)/gi;

/** Only the kind and the place are recorded. The line itself is not: a connection string can hold a password. */
function dataStores(root: string, files: readonly string[]): { stores: DataStore[]; tables: string[] } {
  const found = new Map<string, DataStore>();
  const tables = new Set<string>();
  const add = (kind: string, where: string): void => {
    const s = found.get(kind) ?? { kind, places: 0, seen_at: [] };
    s.places++;
    if (s.seen_at.length < 3) s.seen_at.push(where);
    found.set(kind, s);
  };
  for (const rel of files) {
    if (/\.(sqlite3?|db|mdb)$/i.test(rel)) add(rel.toLowerCase().endsWith(".mdb") ? "Access file" : "SQLite", rel);
    const text = read(root, rel);
    for (const m of text.matchAll(TABLE_RE)) tables.add(m[1]!);
    text.split("\n").forEach((line, i) => {
      for (const [kind, re] of STORES) if (re.test(line)) add(kind, `${rel}:${i + 1}`);
    });
  }
  return { stores: [...found.values()].sort((a, b) => a.kind.localeCompare(b.kind)), tables: [...tables].sort() };
}

// ---- dependencies ----

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}
const pairs = (text: string, re: RegExp): [string, string][] => [...text.matchAll(re)].map((m) => [m[1]!, (m[2] ?? "").trim()]);
const spec = (line: string): [string, string] => {
  const m = /^\s*([A-Za-z0-9][\w.-]*)(?:\[[^\]]*\])?\s*([^;#]*)/.exec(line);
  return [m?.[1] ?? "", (m?.[2] ?? "").trim()];
};
const keysOf = (o: unknown): [string, string][] => Object.entries((o ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]);
const MANIFESTS: readonly [RegExp, string, (text: string) => [string, string][]][] = [
  [/^requirements[^/]*\.txt$/, "Python", (t) => t.split("\n").filter((l) => /^\s*[A-Za-z0-9]/.test(l)).map(spec)],
  [/^pyproject\.toml$/, "Python", (t) => (pyprojectRuntimeRequirements(t) ?? []).map(spec)],
  [/^setup\.py$/, "Python", (t) => (setupPyRuntimeRequirements(t) ?? []).map(spec)],
  [/^setup\.cfg$/, "Python", (t) => (setupCfgRuntimeRequirements(t) ?? []).map(spec)],
  [/^package\.json$/, "npm", (t) => keysOf((jsonOf(t) as { dependencies?: unknown }).dependencies)],
  [/^composer\.json$/, "Composer", (t) => keysOf((jsonOf(t) as { require?: unknown }).require)],
  [/^pom\.xml$/, "Maven", (t) => [...t.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)].map((m) => {
    const part = (tag: string): string => new RegExp(`<${tag}>([^<]*)`).exec(m[1]!)?.[1] ?? "";
    return [`${part("groupId")}:${part("artifactId")}`, part("version")];
  })],
  [/^build\.gradle(\.kts)?$/, "Maven", (t) => pairs(t, /\b(?:implementation|compile|api|runtimeOnly|compileOnly)\s*\(?\s*['"]([^:'"]+:[^:'"]+):?([^'"]*)['"]/g)],
  [/^go\.mod$/, "Go", (t) => pairs(t, /^\s*(?:require\s+)?([\w.-]+\.[\w.-]+\/\S+)\s+(v\S+)/gm)],
  [/^Gemfile$/, "RubyGems", (t) => pairs(t, /^\s*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/gm)],
  [/^Cargo\.toml$/, "Cargo", (t) => pairs(/^\[dependencies\]([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(t)?.[1] ?? "", /^([\w-]+)\s*=\s*(.+)$/gm)],
  [/\.csproj$/, "NuGet", (t) => pairs(t, /<PackageReference\s+Include="([^"]+)"(?:\s+Version="([^"]+)")?/g)],
  [/^cpanfile$/, "CPAN", (t) => pairs(t, /^\s*requires\s+['"]([^'"]+)['"](?:\s*(?:=>|,)\s*['"]?([\w.>= ]+))?/gm)],
];

function dependencies(root: string, files: readonly string[]): Dependency[] {
  return files.flatMap((rel) => {
    const rule = MANIFESTS.find(([re]) => re.test(basename(rel)));
    if (!rule) return [];
    return rule[2](read(root, rel)).filter(([name]) => name !== "").map(([name, version]) => ({ ecosystem: rule[1], name, version: withoutSecrets(version), declared_in: rel }));
  });
}

/** One row per system and reason, however many places share it. */
function unreadRows(estate: Estate["systems"]): string[] {
  const groups = new Map<string, { kind: string; why: string; places: Set<string> }>();
  for (const { kind, facts } of estate) {
    for (const u of facts.unread) {
      const key = `${kind}\0${u.why.replace(/^\d+ /, "")}`; // a reason can start with its own count
      const group = groups.get(key) ?? { kind, why: u.why, places: new Set<string>() };
      group.places.add(`${u.file}${u.line === null ? "" : `:${u.line}`}`);
      groups.set(key, group);
    }
  }
  return [...groups.values()].map(({ kind, why, places }) => {
    const [first, ...rest] = places;
    if (rest.length === 0) return `${kind}: ${first}: ${why}`;
    return `${kind}: ${why.replace(/^\d+ /, "")}: ${places.size} places, for example ${[first, ...rest.slice(0, 2)].join(", ")}`;
  });
}

/** Reads `root`, a clean checkout of `commit`. */
export function takeInventory(root: string, commit: string, now: Date = new Date()): Inventory {
  const all = listRepoFiles(root, Infinity).files;
  const skip = excludedPaths(root, all);
  const files = all.filter((f) => !skip.has(f));
  const languages: Record<string, number> = {};
  const language = new Map<string, string>();
  for (const f of files) {
    const l = languageOf(f, () => read(root, f));
    if (l === null) continue;
    language.set(f, l);
    languages[l] = (languages[l] ?? 0) + 1;
  }
  const tests = new Set(buildTestMap(root).tests.map((t) => t.path));
  const isTest = (f: string): boolean => tests.has(f) || /(^|\/)(tests?|spec|__tests__)\//i.test(f) || /(^|\/)(test_[^/]+|conftest)\.py$/.test(f);
  const sources = new Map([...language].filter(([f, l]) => l !== "SQL" && !isTest(f)));
  const find = linkFinder(root, sources);
  const lines = new Map<string, number>();
  const links: Link[] = [];
  for (const rel of sources.keys()) {
    const text = read(root, rel);
    lines.set(rel, text.split("\n").filter((l) => l.trim() !== "").length);
    for (const to of new Set(find(rel, text))) if (to !== rel) links.push([rel, to]);
  }
  const units = unitsInOrder([...sources.keys()], links).map((u) => ({ ...u, lines: u.files.reduce((n, f) => n + lines.get(f)!, 0) }));
  const { stores, tables } = dataStores(root, files.filter((f) => !isTest(f) && (language.has(f) || CONFIG_RE.test(f) || /\.(sqlite3?|db|mdb)$/i.test(f))));
  const blind = Object.keys(languages).filter((l) => l !== "SQL" && !VIA_IMPORTS.has(l) && !LINK_WORDS[l]);
  const estate = readEstate(root, files.filter((f) => !isTest(f))).systems;
  const systems: SystemSummary[] = estate.map(({ kind, facts }) => {
    // Nothing found and something not read (a reader that stopped, or could not read its files): the counts are unknown.
    const blind = facts.unread.length > 0 && facts.units.length + facts.links.length + facts.fields.length === 0;
    const count = (n: number): number | null => (blind ? null : n);
    return { kind, units: count(facts.units.length), links: count(facts.links.length), uncertain_links: count(facts.links.filter((l) => !l.certain).length), fields: count(facts.fields.length), unread: facts.unread.length };
  });
  return {
    schema: "loki.inventory/1", at: now.toISOString(), commit, files: all.length, languages, units,
    entry_points: entryPoints(root, sources, files).map((e) => ({ ...e, how: withoutSecrets(e.how) })), data_stores: stores, tables, dependencies: dependencies(root, files),
    tests: files.filter(isTest),
    ...(systems.length > 0 ? { systems } : {}),
    not_read: [
      ...(skip.size > 0 ? [`${skip.size} vendored, generated or documentation file(s)`] : []),
      ...blind.map((l) => `links between ${l} files`),
      ...(languages["Java"] ? ["Java classes that use each other in one package with no import"] : []),
      ...unreadRows(estate).map(withoutSecrets),
      ...files.filter((f) => !isTest(f) && (LANGUAGE[extname(f).toLowerCase()] !== undefined || CONFIG_RE.test(f) || MANIFESTS.some(([re]) => re.test(basename(f))))).flatMap((f) => {
        const { why } = load(root, f);
        return why ? [`${f}: ${why}`] : [];
      }),
    ],
  };
}

const some = (items: readonly string[], n = 12): string[] => [...items.slice(0, n).map((x) => `  ${x}`), ...(items.length > n ? [`  and ${items.length - n} more (inventory.json)`] : [])];
/** The inventory as a person reads it. */
export function inventoryText(inv: Inventory): string {
  const langs = Object.entries(inv.languages).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(", ");
  const total = inv.units.reduce((n, u) => n + u.lines, 0);
  return [
    `Inventory of commit ${inv.commit.slice(0, 12)}, read ${inv.at}`,
    `${inv.files} files: ${langs || "no source files"}`,
    `Units: ${inv.units.length} (${total} lines)`,
    `Entry points: ${inv.entry_points.length}`,
    ...some(inv.entry_points.map((e) => `${e.path} (${e.how})`)),
    `Data stores: ${inv.data_stores.length}${inv.tables.length ? `, tables: ${inv.tables.slice(0, 12).join(", ")}${inv.tables.length > 12 ? ` and ${inv.tables.length - 12} more` : ""}` : ""}`,
    ...some(inv.data_stores.map((s) => `${s.kind}: ${s.places} place(s), ${s.seen_at.join(", ")}`)),
    `Dependencies: ${inv.dependencies.length}`,
    ...some(inv.dependencies.map((d) => `${d.name} ${d.version} (${d.ecosystem}, ${d.declared_in})`.replace(/ {2,}/g, " "))),
    `Tests: ${inv.tests.length} file(s)`,
    ...(inv.systems ?? []).map((s) => (s.units === null ? `System ${s.kind}: not read` : `System ${s.kind}: ${s.units} unit(s), ${s.links} link(s) (${s.uncertain_links} uncertain), ${s.fields} field(s), ${s.unread} not read`)),
    ...(inv.not_read.length ? [`Not read: ${inv.not_read.join("; ")}`] : []),
  ].join("\n");
}
