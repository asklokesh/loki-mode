// The code index: symbols and references from the adopted SCIP indexers, text from the adopted search engine (docs/ARCHITECTURE.md "Organisation
// Knowledge"). Both are separate programs found on the PATH; none is bundled and none is downloaded here. What is missing is said, with the command that
// installs it, and the question is then answered from git: a text match, called one. No vector search: it stays out until a measurement shows it wins.
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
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
  args: (out: string, dir: string, files: readonly string[]) => string[];
  /** A file the indexer writes into the checkout when it is not there; removed again afterwards. */
  leaves?: string;
}
/** The indexers that read a checkout as it is. Those that run the project's own build (Java, C++, Ruby, C#) are run by the project; give Loki the file. */
export const INDEXERS: readonly Indexer[] = [
  { language: "TypeScript and JavaScript", bin: "scip-typescript", install: "npm install -g @sourcegraph/scip-typescript", marks: /(^|\/)package\.json$/, args: (out, _dir, files) => ["index", "--infer-tsconfig", "--no-progress-bar", "--output", out, ...projects(files)], leaves: "tsconfig.json" },
  { language: "Python", bin: "scip-python", install: "npm install -g @sourcegraph/scip-python", marks: /(^|\/)(pyproject\.toml|setup\.py|requirements[\w.-]*\.txt)$/, args: (out, dir) => ["index", ".", "--quiet", "--project-name", pythonName(dir), "--output", out] },
  { language: "Go", bin: "scip-go", install: "go install github.com/scip-code/scip-go/cmd/scip-go@latest", marks: /(^|\/)go\.mod$/, args: (out) => ["--output", out] },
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
}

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

  private shards(sourceId: string): string {
    return join(this.dir, "zoekt", sourceId);
  }

  report(sourceId: string): IndexReport | null {
    const r = this.db.query("select report from indexed where source_id = ?").get(sourceId) as { report: string } | null;
    return r ? (JSON.parse(r.report) as IndexReport) : null;
  }

  /** What each checkout declared when it was indexed (edges.ts), so an answer reads no manifest. */
  declared(sourceId: string): Declared | null {
    const r = this.db.query("select declared from indexed where source_id = ?").get(sourceId) as { declared: string } | null;
    return r ? (JSON.parse(r.declared) as Declared) : null;
  }

  /** Index one checkout at its current commit. `scip`: index files a project's own build made, read instead of running an indexer. */
  index(sourceId: string, dir: string, scip: readonly string[] = []): IndexReport {
    const started = Date.now();
    const commit = safeGit(dir, ["rev-parse", "HEAD"]).trim();
    const files = safeGit(dir, ["ls-files", "-z"]).split("\0").filter(Boolean);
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
      const left = ix.leaves === undefined || existsSync(join(dir, ix.leaves)) ? null : join(dir, ix.leaves);
      const r = this.run(ix.bin, ix.args(out, dir, files), dir);
      if (left !== null) rmSync(left, { force: true });
      if (r.missing) engine.push({ part: ix.language, state: "missing", note: ix.install });
      else if (!r.ok || !existsSync(out)) engine.push({ part: ix.language, state: "failed", note: `${ix.bin}: ${r.err || "it wrote no index"}` });
      else {
        try {
          take(out);
          engine.push({ part: ix.language, state: "indexed", note: ix.bin });
        } catch (e) {
          engine.push({ part: ix.language, state: "failed", note: (e as Error).message });
        }
      }
      rmSync(out, { force: true });
    }
    const z = this.run(SEARCH_INDEX.bin, ["-index", this.shards(sourceId), "-disable_ctags", dir], dir);
    engine.push(z.missing ? { part: "Text search", state: "missing", note: SEARCH_INDEX.install } : { part: "Text search", state: z.ok ? "indexed" : "failed", note: z.ok ? SEARCH_INDEX.bin : z.err });
    const report: IndexReport = { commit, seconds: Math.round((Date.now() - started) / 100) / 10, engine };
    const declared = declaredBy(dir);
    const add = this.db.query("insert into occurrences (source_id, pkg, name, tail, path, line, def) values (?, ?, ?, ?, ?, ?, ?)");
    this.db.transaction(() => {
      this.db.query("delete from occurrences where source_id = ?").run(sourceId);
      for (const f of found) add.run(sourceId, f.pkg, f.name, f.tail, f.path, f.line, f.def);
      this.db.query(`insert into indexed (source_id, commit_sha, report, declared) values (?, ?, ?, ?)
        on conflict (source_id) do update set commit_sha = excluded.commit_sha, report = excluded.report, declared = excluded.declared`).run(sourceId, commit, JSON.stringify(report), JSON.stringify(declared));
    })();
    return report;
  }

  remove(sourceId: string): void {
    this.db.query("delete from occurrences where source_id = ?").run(sourceId);
    this.db.query("delete from indexed where source_id = ?").run(sourceId);
    rmSync(this.shards(sourceId), { recursive: true, force: true });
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
function zoektHits(sourceId: string, out: string, query: string): Hit[] {
  return out.split("\n").filter(Boolean).flatMap((l) => {
    const f = JSON.parse(l) as { FileName: string; LineMatches?: { Line: string; LineNumber: number; FileName?: boolean }[] };
    return (f.LineMatches ?? []).filter((x) => !x.FileName).map((x): Hit => ({
      source_id: sourceId, path: f.FileName, line: x.LineNumber, pkg: "", name: query, match: "text", snippet: shown(Buffer.from(x.Line, "base64").toString("utf8")),
    }));
  });
}
