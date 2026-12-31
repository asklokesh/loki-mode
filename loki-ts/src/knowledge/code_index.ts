// The code index: symbols and references from the adopted SCIP indexers, text from the adopted search engine (docs/ARCHITECTURE.md "Organisation
// Knowledge"). Both are separate programs found on the PATH; none is bundled and none is downloaded here. What is missing is said, with the command that
// installs it. Text search is the built-in index of text_search.ts unless zoekt is on the PATH. No vector search: it stays out until a measurement shows it wins.
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { repoCodeEnv } from "../util/credential_env.ts";
import { safeGit } from "../util/safe_git.ts";
import { declaredBy, sourceModule, type Declared } from "./edges.ts";
import { parseSymbol, readScip } from "./scip.ts";
import { INDEX_FILE } from "./store.ts";
import { builtInSearch, zoektSearch, type Hit, type TextSearch } from "./text_search.ts";
import { escapeRegex } from "../util/regex_escape.ts";

export type { Hit };

interface Indexer {
  language: string;
  bin: string;
  install: string;
  /** A tracked file that says the language is here. */
  marks: RegExp;
  /** The files its rows are about; a change to none of them, and to no mark, leaves the rows as they are. */
  files: RegExp;
  args: (out: string, dir: string, files: readonly string[]) => string[];
  /** A file the indexer writes into the checkout when it is not there; removed again afterwards. */
  leaves?: string;
}
/** The indexers that read a checkout as it is. Those that run the project's own build (Java, C++, Ruby, C#) are run by the project; give Loki the file. */
export const INDEXERS: readonly Indexer[] = [
  { language: "TypeScript and JavaScript", bin: "scip-typescript", install: "npm install -g @sourcegraph/scip-typescript", marks: /(^|\/)package\.json$/, files: /\.[cm]?[jt]sx?$|(^|\/)tsconfig[\w.-]*\.json$/, args: (out, _dir, files) => ["index", "--infer-tsconfig", "--no-progress-bar", "--output", out, ...projects(files)], leaves: "tsconfig.json" },
  { language: "Python", bin: "scip-python", install: "npm install -g @sourcegraph/scip-python", marks: /(^|\/)(pyproject\.toml|setup\.py|requirements[\w.-]*\.txt)$/, files: /\.pyi?$/, args: (out, dir) => ["index", ".", "--quiet", "--project-name", pythonName(dir), "--output", out] },
  { language: "Go", bin: "scip-go", install: "go install github.com/scip-code/scip-go/cmd/scip-go@latest", marks: /(^|\/)go\.mod$/, files: /\.go$|(^|\/)go\.sum$/, args: (out) => ["--output", out] },
];
const RUNTIME_PACKAGES = /^(typescript|bun-types|@types\/.*|python-stdlib)$/;
const INDEX_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT = 64 * 1024 * 1024;

/** The folders with a compiler configuration of their own; none: the repository as one project. */
const projects = (files: readonly string[]): string[] => files.filter((f) => basename(f) === "tsconfig.json").map((f) => dirname(f));

function pythonName(dir: string): string {
  try {
    const j = Bun.TOML.parse(readFileSync(join(dir, "pyproject.toml"), "utf8")) as { project?: { name?: unknown } };
    if (typeof j.project?.name === "string") return j.project.name;
  } catch { /* no project file: the folder's name */ }
  return basename(dir);
}

export interface EngineLine {
  part: string;
  state: "indexed" | "missing" | "failed";
  note: string;
  /** The commit the text was read at, when it is not the commit of the report: the next sync reads everything. */
  at?: string;
}
export interface IndexReport {
  commit: string;
  seconds: number;
  engine: EngineLine[];
  /** How many files changed since the commit indexed before; absent when everything was read. */
  changed?: number;
  /** Rows of the symbol index written this time. */
  rows?: number;
}
/** What a repository declares is read from these (edges.ts declaredBy). */
const DECLARES = /(^|\/)(package\.json|go\.mod|pyproject\.toml|requirements[\w.-]*\.txt|Cargo\.toml|pom\.xml|\.orvalrc(\.\w+)?|orval\.config\.\w+|openapi-ts\.config\.\w+)$|\.(proto|ya?ml|json)$/;
/** Files that differ between two commits, or null when the older one is not known here any more (a rewritten history): everything is read then. */
function changedFiles(dir: string, from: string, to: string): string[] | null {
  if (from === to) return [];
  try {
    return safeGit(dir, ["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean);
  } catch {
    return null;
  }
}
export class CodeIndex {
  readonly db: Database;
  constructor(readonly dir: string, readonly env: NodeJS.ProcessEnv = process.env) {
    if (dir !== ":memory:") mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new Database(dir === ":memory:" ? dir : join(dir, INDEX_FILE), { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    this.db.exec(`create table if not exists occurrences (source_id text not null, pkg text not null, name text not null, tail text not null, path text not null, line integer not null, def integer not null);
      create index if not exists occurrences_name on occurrences (name, def);
      create index if not exists occurrences_symbol on occurrences (pkg, tail, def);
      create index if not exists occurrences_source on occurrences (source_id);
      create table if not exists indexed (source_id text primary key, commit_sha text not null, report text not null, declared text not null);`);
    this.builtIn = builtInSearch(this.db);
    this.zoekt = zoektSearch(dir, env);
  }

  /** The built-in text index is always filled; zoekt too when it is on the PATH, and it then answers. */
  readonly builtIn: TextSearch;
  readonly zoekt: TextSearch;
  get search(): TextSearch {
    return this.zoekt.available() ? this.zoekt : this.builtIn;
  }

  /** The words through the engine that answers, else through the built-in index, which always holds them. */
  find(ids: readonly string[], query: string, limit: number): Hit[] {
    return this.search.search(ids, query, limit) ?? this.builtIn.search(ids, query, limit) ?? [];
  }

  close(): void {
    this.db.close();
  }

  private run(bin: string, args: string[], cwd: string): { ok: boolean; missing: boolean; out: string; err: string } {
    const r = spawnSync(bin, args, { cwd, env: repoCodeEnv(this.env), encoding: "utf8", timeout: INDEX_TIMEOUT_MS, maxBuffer: MAX_OUTPUT });
    const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    return { ok: r.status === 0, missing, out: r.stdout ?? "", err: (r.stderr ?? "").trim().split("\n").at(-1) ?? "" };
  }

  report(sourceId: string): IndexReport | null {
    const r = this.db.query("select report from indexed where source_id = ?").get(sourceId) as { report: string } | null;
    return r ? (JSON.parse(r.report) as IndexReport) : null;
  }

  /** The reports of many repositories in one query. */
  reports(ids: readonly string[]): Map<string, IndexReport> {
    const rows = this.db.query("select source_id, report from indexed where source_id in (select value from json_each(?))").all(JSON.stringify(ids)) as { source_id: string; report: string }[];
    return new Map(rows.map((r) => [r.source_id, JSON.parse(r.report) as IndexReport]));
  }

  private readonly read = new Map<string, { commit: string; declared: Declared }>();
  /** What each checkout declared when it was indexed (edges.ts), so an answer reads no manifest. Kept in memory until the checkout is indexed again. */
  declared(sourceId: string): Declared | null {
    return this.declaredBy([sourceId]).get(sourceId) ?? null;
  }
  declaredBy(ids: readonly string[]): Map<string, Declared> {
    const now = this.db.query("select source_id, commit_sha from indexed where source_id in (select value from json_each(?))").all(JSON.stringify(ids)) as { source_id: string; commit_sha: string }[];
    const old = now.filter((r) => this.read.get(r.source_id)?.commit !== r.commit_sha);
    const one = this.db.query("select declared from indexed where source_id = ?");
    for (const r of old) this.read.set(r.source_id, { commit: r.commit_sha, declared: JSON.parse((one.get(r.source_id) as { declared: string }).declared) as Declared });
    // Older rows missed Go and Python callers (before 2) and outputs read with brackets (before 3). Read the checkout until the next sync replaces the row.
    return new Map(now.flatMap((r) => {
      const d = this.read.get(r.source_id)!.declared;
      return d.importVersion === 3 && d.qualified && Array.isArray(d.imports) && Array.isArray(d.http?.operations) && Array.isArray(d.http?.requests) && Array.isArray(d.workflows?.calls) ? [[r.source_id, d] as const] : [];
    }));
  }

  /** The built-in text index holds this repository; one that was indexed before text search was built in is not in it yet. */
  textHeld(report: IndexReport | null): boolean {
    return report?.engine.some((e) => e.part === "Text search" && e.state === "indexed" && e.note.startsWith(this.builtIn.name)) === true;
  }
  /** Reads the text of a repository that is not held yet, its symbols and its commit left as they are. False when it could not be. A checkout that moved
   *  since it was indexed is read as it is now, and its report says at which commit: what changed since the commit of the report would miss a file that was added,
   *  or changed, and is back as it was. */
  fillText(sourceId: string, dir: string): boolean {
    const report = this.report(sourceId);
    if (!report) return false;
    try {
      const head = safeGit(dir, ["rev-parse", "HEAD"]).trim(), read = this.textIndex(sourceId, dir, null);
      if (read.state !== "indexed") return false;
      const line: EngineLine = head === report.commit ? read : { ...read, at: head };
      const now: IndexReport = { ...report, engine: [...report.engine.filter((e) => e.part !== line.part), line] };
      this.db.query("update indexed set report = ? where source_id = ? and commit_sha = ?").run(JSON.stringify(now), sourceId, report.commit);
      return true;
    } catch {
      return false;
    }
  }

  /** Index one checkout at its current commit. `scip`: index files a project's own build made, read instead of running an indexer. `since`: read only what
   *  changed after the commit indexed before: an indexer runs only when a file of its language changed (or it did not work the last time), and only the
   *  rows of files whose symbols differ are written. */
  index(sourceId: string, dir: string, scip: readonly string[] = [], o: { since?: string | null } = {}): IndexReport {
    const started = Date.now();
    const commit = safeGit(dir, ["rev-parse", "HEAD"]).trim();
    const files = safeGit(dir, ["ls-files", "-z"]).split("\0").filter(Boolean);
    const before = o.since && scip.length === 0 ? this.report(sourceId) : null;
    // an index made before the text index was built in, or whose text was read at another commit, is read whole once
    const changed = before && this.textHeld(before) && !before.engine.some((e) => e.at) && before.commit === o.since ? changedFiles(dir, before.commit, commit) : null;
    if (changed !== null && changed.length === 0 && this.declared(sourceId)) return this.unchanged(sourceId, before!, commit);
    const still = (ix: Indexer): EngineLine | undefined => (changed === null || changed.some((f) => ix.files.test(f) || ix.marks.test(f)) ? undefined : before!.engine.find((e) => e.part === ix.language && e.state === "indexed"));
    const reread: Indexer[] = [];
    const engine: EngineLine[] = [];
    const found: { pkg: string; name: string; tail: string; path: string; line: number; def: number }[] = [];
    const take = (file: string): void => {
      const seen = new Set<string>();
      for (const doc of readScip(readFileSync(file))) {
        for (const o of doc.occurrences) {
          const s = parseSymbol(o.symbol);
          if (!s || RUNTIME_PACKAGES.test(s.pkg) || /[)\]]$/.test(s.tail)) continue;
          const key = `${doc.path}\0${o.line}\0${o.definition}\0${s.pkg}\0${s.tail}`;
          if (seen.has(key)) continue;
          seen.add(key);
          found.push({ ...s, path: doc.path, line: o.line, def: o.definition ? 1 : 0 });
        }
      }
    };
    for (const file of scip) {
      try {
        take(file);
        engine.push({ part: basename(file), state: "indexed", note: "a SCIP file you gave" });
      } catch (e) {
        engine.push({ part: basename(file), state: "failed", note: (e as Error).message });
      }
    }
    const out = join(this.dir, `${sourceId}.scip`);
    for (const ix of scip.length > 0 ? [] : INDEXERS.filter((i) => files.some((f) => i.marks.test(f)))) {
      const asBefore = still(ix);
      if (asBefore) {
        engine.push(asBefore);
        continue;
      }
      const left = ix.leaves === undefined || existsSync(join(dir, ix.leaves)) ? null : join(dir, ix.leaves);
      const r = this.run(ix.bin, ix.args(out, dir, files), dir);
      if (left !== null) rmSync(left, { force: true });
      if (r.missing) engine.push({ part: ix.language, state: "missing", note: ix.install });
      else if (!r.ok || !existsSync(out)) engine.push({ part: ix.language, state: "failed", note: `${ix.bin}: ${r.err || "it wrote no index"}` });
      else {
        try {
          take(out);
          reread.push(ix);
          engine.push({ part: ix.language, state: "indexed", note: ix.bin });
        } catch (e) {
          engine.push({ part: ix.language, state: "failed", note: (e as Error).message });
        }
      }
      rmSync(out, { force: true });
    }
    engine.push(this.textIndex(sourceId, dir, changed));
    const declared = changed !== null && !changed.some((f) => DECLARES.test(f) || sourceModule(f)) ? this.declared(sourceId) ?? declaredBy(dir) : declaredBy(dir);
    const add = this.db.query("insert into occurrences (source_id, pkg, name, tail, path, line, def) values (?, ?, ?, ?, ?, ?, ?)");
    let report: IndexReport = { commit, seconds: 0, engine };
    this.db.transaction(() => {
      const rows = changed === null ? found : this.differing(sourceId, found, reread, new Set(files), new Set(changed));
      if (changed === null) this.db.query("delete from occurrences where source_id = ?").run(sourceId);
      for (const f of rows) add.run(sourceId, f.pkg, f.name, f.tail, f.path, f.line, f.def);
      report = { commit, seconds: Math.round((Date.now() - started) / 100) / 10, engine, rows: rows.length, ...(changed === null ? {} : { changed: changed.length }) };
      this.db.query(`insert into indexed (source_id, commit_sha, report, declared) values (?, ?, ?, ?)
        on conflict (source_id) do update set commit_sha = excluded.commit_sha, report = excluded.report, declared = excluded.declared`).run(sourceId, commit, JSON.stringify(report), JSON.stringify(declared));
    })();
    this.read.set(sourceId, { commit, declared });
    return report;
  }

  /** Fills the built-in text index for the changed files (all when `changed` is null), and zoekt too when it is here. */
  private textIndex(sourceId: string, dir: string, changed: readonly string[] | null): EngineLine {
    try {
      if (changed === null) this.zoekt.remove(sourceId); // read whole: nothing of an earlier index stays behind
      this.builtIn.index(sourceId, dir, changed);
    } catch (e) {
      return { part: "Text search", state: "failed", note: (e as Error).message };
    }
    if (!this.zoekt.available()) {
      this.zoekt.remove(sourceId); // what zoekt held of it is now older than the built-in index
      return { part: "Text search", state: "indexed", note: this.builtIn.name };
    }
    try {
      this.zoekt.index(sourceId, dir, changed);
      return { part: "Text search", state: "indexed", note: `${this.builtIn.name}, ${this.zoekt.name}` };
    } catch (e) {
      this.zoekt.remove(sourceId); // and so is what it held before this read failed
      return { part: "Text search", state: "indexed", note: `${this.builtIn.name}; ${this.zoekt.name} failed: ${(e as Error).message}` };
    }
  }

  /** The checkout moved without changing a file (a merge that took nothing, an empty commit): only the commit is written. */
  private unchanged(sourceId: string, before: IndexReport, commit: string): IndexReport {
    const report: IndexReport = { ...before, commit, seconds: 0, changed: 0, rows: 0 };
    this.db.query("update indexed set commit_sha = ?, report = ? where source_id = ?").run(commit, JSON.stringify(report), sourceId);
    return report;
  }

  /** Of the rows an indexer gave, those of files whose rows are not the ones held; the held rows of those files, of files that are gone and of changed files nothing read again are removed. */
  private differing<T extends { pkg: string; tail: string; path: string; line: number; def: number }>(sourceId: string, found: readonly T[], reread: readonly Indexer[], files: ReadonlySet<string>, changed: ReadonlySet<string>): T[] {
    const key = (r: { pkg: string; tail: string; line: number; def: number }): string => `${r.line}\0${r.def}\0${r.pkg}\0${r.tail}`;
    const mark = (rows: Iterable<{ path: string } & Parameters<typeof key>[0]>): Map<string, string> => {
      const by = new Map<string, string[]>();
      for (const r of rows) by.set(r.path, [...(by.get(r.path) ?? []), key(r)]);
      return new Map([...by].map(([p, keys]) => [p, keys.sort().join("\n")]));
    };
    const held = mark(this.db.query("select path, line, def, pkg, tail from occurrences where source_id = ?").all(sourceId) as { path: string; line: number; def: number; pkg: string; tail: string }[]);
    const now = mark(found);
    const drop = this.db.query("delete from occurrences where source_id = ? and path = ?");
    for (const path of held.keys()) {
      const mine = reread.some((ix) => ix.files.test(path));
      // a changed file whose indexer failed or is missing: its rows name lines that are no longer there
      if (!files.has(path) || (mine ? now.get(path) !== held.get(path) : changed.has(path))) drop.run(sourceId, path);
    }
    return found.filter((f) => now.get(f.path) !== held.get(f.path));
  }

  remove(sourceId: string): void {
    this.db.query("delete from occurrences where source_id = ?").run(sourceId);
    this.db.query("delete from indexed where source_id = ?").run(sourceId);
    this.builtIn.remove(sourceId);
    this.zoekt.remove(sourceId);
  }

  private rows(sql: string, ids: readonly string[], ...args: (string | number)[]): Hit[] {
    const r = this.db.query(sql.replace("$IDS", "select value from json_each(?)")).all(JSON.stringify(ids), ...args) as Omit<Hit, "match">[];
    return r.map((h) => ({ ...h, match: "symbol" }));
  }

  definitions(ids: readonly string[], name: string, limit: number): Hit[] {
    return this.rows("select distinct source_id, path, line, pkg, name from occurrences where source_id in ($IDS) and name = ? and def = 1 order by source_id, path, line limit ?", ids, name, limit);
  }

  /** Every place, in every repository given, that refers to a symbol of this name. Two packages may each have one: a row says which it means. */
  references(ids: readonly string[], name: string, limit: number): Hit[] {
    return this.rows("select distinct source_id, path, line, pkg, name from occurrences where source_id in ($IDS) and name = ? and def = 0 order by pkg, source_id, path, line limit ?", ids, name, limit);
  }

  /** The word in the files that import a package, for repositories with no symbol index of that package. `pkgs`: each repository and the package it imports.
   *  Two text searches over all of them, not one for each. */
  importsOf(pkgs: ReadonlyMap<string, string>, name: string, limit: number): Hit[] {
    const files = new Map<string, Set<string>>();
    for (const pkg of new Set(pkgs.values())) {
      const ids = [...pkgs].filter(([, p]) => p === pkg).map(([id]) => id);
      for (const word of new Set([pkg, pkg.replaceAll("-", "_")])) {
        for (const h of this.find(ids, word, IMPORT_FILES)) {
          if (/(^|\/)(package\.json|[^/]*lock[^/]*)$/.test(h.path)) continue;
          if (!files.has(h.source_id)) files.set(h.source_id, new Set());
          files.get(h.source_id)!.add(h.path);
        }
      }
    }
    const word = new RegExp(`(^|[^\\w])${escapeRegex(name)}($|[^\\w])`);
    const out: Hit[] = [];
    for (const h of this.find([...pkgs.keys()], name, MAX_NAME_HITS)) {
      if (!files.get(h.source_id)?.has(h.path) || !word.test(h.snippet ?? "")) continue;
      out.push({ ...h, match: "import", pkg: pkgs.get(h.source_id)! });
    }
    return out.slice(0, limit);
  }
}
const IMPORT_FILES = 5000;
const MAX_NAME_HITS = 5000;
