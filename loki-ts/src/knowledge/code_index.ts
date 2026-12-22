// The code index: symbols and references from the adopted SCIP indexers, text from the adopted search engine (docs/ARCHITECTURE.md "Organisation
// Knowledge"). Both are separate programs found on the PATH; none is bundled and none is downloaded here. What is missing is said, with the command that
// installs it, and the question is then answered from git: a text match, called one. No vector search: it stays out until a measurement shows it wins.
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { redactSecrets, stripInvisible } from "../util/redact.ts";
import { repoCodeEnv } from "../util/credential_env.ts";
import { safeGit } from "../util/safe_git.ts";
import { declaredBy, type Declared } from "./edges.ts";
import { parseSymbol, readScip } from "./scip.ts";
import { INDEX_FILE } from "./store.ts";

export interface Hit {
  source_id: string;
  path: string;
  line: number;
  /** The package the symbol belongs to, or "" when it is not known. */
  pkg: string;
  name: string;
  /** symbol: from a symbol index. import: the name in a file that imports the package. text: the word, nothing more. */
  match: "symbol" | "import" | "text";
  snippet?: string;
}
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
export const SEARCH_INDEX = { bin: "zoekt-git-index", query: "zoekt", install: "go install github.com/sourcegraph/zoekt/cmd/zoekt-git-index@latest github.com/sourcegraph/zoekt/cmd/zoekt@latest" };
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
/** The text index of every repository the index service keeps is one folder, so a question over a thousand of them is one search. It is always asked about
 *  named repositories, the ones the asker may read. */
const ALL = "all";

export class CodeIndex {
  readonly db: Database;
  constructor(readonly dir: string, readonly env: NodeJS.ProcessEnv = process.env) {
    if (dir !== ":memory:") mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new Database(dir === ":memory:" ? dir : join(dir, INDEX_FILE), { create: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`create table if not exists occurrences (source_id text not null, pkg text not null, name text not null, tail text not null, path text not null, line integer not null, def integer not null);
      create index if not exists occurrences_name on occurrences (name, def);
      create index if not exists occurrences_symbol on occurrences (pkg, tail, def);
      create index if not exists occurrences_source on occurrences (source_id);
      create table if not exists indexed (source_id text primary key, commit_sha text not null, report text not null, declared text not null);`);
  }

  close(): void {
    this.db.close();
  }

  private run(bin: string, args: string[], cwd: string): { ok: boolean; missing: boolean; out: string; err: string } {
    const r = spawnSync(bin, args, { cwd, env: repoCodeEnv(this.env), encoding: "utf8", timeout: INDEX_TIMEOUT_MS, maxBuffer: MAX_OUTPUT });
    const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    return { ok: r.status === 0, missing, out: r.stdout ?? "", err: (r.stderr ?? "").trim().split("\n").at(-1) ?? "" };
  }

  private shards(sourceId: string, kept = false): string {
    return join(this.dir, "zoekt", kept ? ALL : sourceId);
  }

  report(sourceId: string): IndexReport | null {
    const r = this.db.query("select report from indexed where source_id = ?").get(sourceId) as { report: string } | null;
    return r ? (JSON.parse(r.report) as IndexReport) : null;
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
    return new Map(now.map((r) => [r.source_id, this.read.get(r.source_id)!.declared]));
  }

  /** Index one checkout at its current commit. `scip`: index files a project's own build made, read instead of running an indexer. `since`: read only what
   *  changed after the commit indexed before: an indexer runs only when a file of its language changed (or it did not work the last time), and only the
   *  rows of files whose symbols differ are written. `kept`: a repository of the index service. */
  index(sourceId: string, dir: string, scip: readonly string[] = [], o: { since?: string | null; kept?: boolean } = {}): IndexReport {
    const started = Date.now();
    const commit = safeGit(dir, ["rev-parse", "HEAD"]).trim();
    const files = safeGit(dir, ["ls-files", "-z"]).split("\0").filter(Boolean);
    const before = o.since && scip.length === 0 ? this.report(sourceId) : null;
    const changed = before && before.commit === o.since ? changedFiles(dir, before.commit, commit) : null;
    if (changed !== null && changed.length === 0) return this.unchanged(sourceId, before!, commit);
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
    if (o.kept) safeGit(dir, ["config", "zoekt.name", sourceId]); // the name a hit in the one search comes back under
    const z = this.run(SEARCH_INDEX.bin, ["-index", this.shards(sourceId, o.kept), "-disable_ctags", dir], dir);
    engine.push(z.missing ? { part: "Text search", state: "missing", note: SEARCH_INDEX.install } : { part: "Text search", state: z.ok ? "indexed" : "failed", note: z.ok ? SEARCH_INDEX.bin : z.err });
    const declared = changed !== null && !changed.some((f) => DECLARES.test(f)) ? this.declared(sourceId) ?? declaredBy(dir) : declaredBy(dir);
    const add = this.db.query("insert into occurrences (source_id, pkg, name, tail, path, line, def) values (?, ?, ?, ?, ?, ?, ?)");
    let report: IndexReport = { commit, seconds: 0, engine };
    this.db.transaction(() => {
      const rows = changed === null ? found : this.differing(sourceId, found, reread, new Set(files));
      if (changed === null) this.db.query("delete from occurrences where source_id = ?").run(sourceId);
      for (const f of rows) add.run(sourceId, f.pkg, f.name, f.tail, f.path, f.line, f.def);
      report = { commit, seconds: Math.round((Date.now() - started) / 100) / 10, engine, rows: rows.length, ...(changed === null ? {} : { changed: changed.length }) };
      this.db.query(`insert into indexed (source_id, commit_sha, report, declared) values (?, ?, ?, ?)
        on conflict (source_id) do update set commit_sha = excluded.commit_sha, report = excluded.report, declared = excluded.declared`).run(sourceId, commit, JSON.stringify(report), JSON.stringify(declared));
    })();
    return report;
  }

  /** The checkout moved without changing a file (a merge that took nothing, an empty commit): only the commit is written. */
  private unchanged(sourceId: string, before: IndexReport, commit: string): IndexReport {
    const report: IndexReport = { ...before, commit, seconds: 0, changed: 0, rows: 0 };
    this.db.query("update indexed set commit_sha = ?, report = ? where source_id = ?").run(commit, JSON.stringify(report), sourceId);
    return report;
  }

  /** Of the rows an indexer gave, those of files whose rows are not the ones held; the held rows of those files, and of files that are gone, are removed. */
  private differing<T extends { pkg: string; tail: string; path: string; line: number; def: number }>(sourceId: string, found: readonly T[], reread: readonly Indexer[], files: ReadonlySet<string>): T[] {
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
      if (!files.has(path) || (mine && now.get(path) !== held.get(path))) drop.run(sourceId, path);
    }
    return found.filter((f) => now.get(f.path) !== held.get(f.path));
  }

  remove(sourceId: string): void {
    this.db.query("delete from occurrences where source_id = ?").run(sourceId);
    this.db.query("delete from indexed where source_id = ?").run(sourceId);
    rmSync(this.shards(sourceId), { recursive: true, force: true });
    const all = this.shards("", true);
    for (const f of existsSync(all) ? readdirSync(all).filter((x) => x.startsWith(`${sourceId}_`)) : []) rmSync(join(all, f), { force: true });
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

  /** The word in the files of a repository that import a package, for a repository with no symbol index of that package. */
  importsOf(sourceId: string, dir: string, pkg: string, name: string, limit: number): Hit[] {
    const importing = gitGrep(dir, ["-l", "-F", "-e", pkg, "-e", pkg.replaceAll("-", "_"), "--", ":!*.lock", ":!*lock.json", ":!*package.json"]);
    if (importing.length === 0) return [];
    return gitGrep(dir, ["-n", "-w", "-F", "-e", name, "--", ...importing.slice(0, 500)]).flatMap((l) => grepHit(sourceId, l, name, "import", pkg)).slice(0, limit);
  }

  text(sourceId: string, dir: string, query: string, limit: number): { hits: Hit[]; engine: "zoekt" | "git" } {
    const shards = this.shards(sourceId);
    if (existsSync(shards)) {
      const r = this.run(SEARCH_INDEX.query, ["-index_dir", shards, "-jsonl", `"${query.replace(/[\\"]/g, "\\$&")}"`], dir);
      if (r.ok) return { hits: zoektHits(sourceId, r.out, query).slice(0, limit), engine: "zoekt" };
    }
    return { hits: gitGrep(dir, ["-n", "-I", "-i", "-F", "-e", query]).flatMap((l) => grepHit(sourceId, l, query, "text", "")).slice(0, limit), engine: "git" };
  }
}

/** One text search over many repositories of the index service. `ids` are the ones the asker may read; no other is asked about. null: the search engine
 *  is not here, or did not answer. */
export function searchKept(index: CodeIndex, ids: readonly string[], query: string, limit: number): Hit[] | null {
  const at = join(index.dir, "zoekt", ALL);
  if (ids.length === 0) return [];
  if (!existsSync(at)) return null;
  const quoted = `"${query.replace(/[\\"]/g, "\\$&")}"`;
  const out: Hit[] = [];
  for (let i = 0; i < ids.length && out.length < limit; i += ASKED_AT_ONCE) {
    const some = ids.slice(i, i + ASKED_AT_ONCE);
    const r = spawnSync(SEARCH_INDEX.query, ["-index_dir", at, "-jsonl", `(${some.map((id) => `repo:^${id}$`).join(" or ")}) ${quoted}`], { env: repoCodeEnv(index.env), encoding: "utf8", timeout: SEARCH_TIMEOUT_MS, maxBuffer: MAX_OUTPUT });
    if (r.error || r.status !== 0) return null;
    out.push(...zoektHits(null, r.stdout, query).filter((h) => some.includes(h.source_id)));
  }
  return out.slice(0, limit);
}
const ASKED_AT_ONCE = 1500;
const SEARCH_TIMEOUT_MS = 20_000;

function gitGrep(dir: string, args: string[]): string[] {
  try {
    return safeGit(dir, ["grep", "--no-color", "--max-count=20", ...args]).split("\n").filter(Boolean);
  } catch {
    return []; // git grep exits 1 when nothing matches
  }
}
/** One line of code as an answer shows it: a credential somebody committed is not passed on. */
const shown = (line: string): string => redactSecrets(stripInvisible(line)).trim().slice(0, 200);
function grepHit(sourceId: string, line: string, name: string, match: Hit["match"], pkg: string): Hit[] {
  const m = /^(.+?):(\d+):(.*)$/.exec(line);
  return m ? [{ source_id: sourceId, path: m[1]!, line: Number(m[2]), pkg, name, match, snippet: shown(m[3]!) }] : [];
}
/** sourceId null: each hit names its repository itself. */
function zoektHits(sourceId: string | null, out: string, query: string): Hit[] {
  return out.split("\n").filter(Boolean).flatMap((l) => {
    const f = JSON.parse(l) as { FileName: string; Repository?: string; LineMatches?: { Line: string; LineNumber: number; FileName?: boolean }[] };
    return (f.LineMatches ?? []).filter((x) => !x.FileName).map((x): Hit => ({
      source_id: sourceId ?? f.Repository ?? "", path: f.FileName, line: x.LineNumber, pkg: "", name: query, match: "text", snippet: shown(Buffer.from(x.Line, "base64").toString("utf8")),
    }));
  });
}
