// The text search of the code index, behind one contract. The built-in SQLite FTS5 trigram index is the open default: it runs anywhere, is filled for the
// changed files only, and answers one question over every repository the asker may read in one query. zoekt is the other member of the contract: an outside
// program, used when it is on the PATH. docs/ARCHITECTURE.md "Organisation Knowledge".
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets, stripInvisible } from "../util/redact.ts";
import { repoCodeEnv } from "../util/credential_env.ts";
import { safeGit } from "../util/safe_git.ts";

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
export interface TextSearch {
  readonly name: string;
  available(): boolean;
  /** Reads a checkout into the index. `changed`: only these files (a file that is gone is removed); null: every tracked file. */
  index(sourceId: string, dir: string, changed: readonly string[] | null): void;
  remove(sourceId: string): void;
  /** Where the words occur, in the repositories `ids` only. null: the engine did not answer. */
  search(ids: readonly string[], query: string, limit: number): Hit[] | null;
}

export const SEARCH_INDEX = { bin: "zoekt-git-index", query: "zoekt", install: "go install github.com/sourcegraph/zoekt/cmd/zoekt-git-index@latest github.com/sourcegraph/zoekt/cmd/zoekt@latest" };
export const MAX_FILE_BYTES = 512 * 1024;
const PER_FILE = 20;
const MAX_OUTPUT = 64 * 1024 * 1024;

/** One line of code as an answer shows it: a credential somebody committed is not passed on. */
export const shown = (line: string): string => redactSecrets(stripInvisible(line)).trim().slice(0, 200);

/** The text of a file worth indexing, or null for a binary file, one over the size limit, or one that is not there. */
function readable(dir: string, path: string): string | null {
  try {
    const file = join(dir, path);
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    const buf = readFileSync(file);
    return buf.subarray(0, 8000).includes(0) ? null : buf.toString("utf8");
  } catch {
    return null;
  }
}

export function builtInSearch(db: Database): TextSearch {
  db.exec(`create virtual table if not exists text_files using fts5(source_id unindexed, path unindexed, body, tokenize = 'trigram');
    create table if not exists text_rows (source_id text not null, path text not null, row integer not null, primary key (source_id, path));`);
  const drop = (sourceId: string, path: string): void => {
    const r = db.query("select row from text_rows where source_id = ? and path = ?").get(sourceId, path) as { row: number } | null;
    if (!r) return;
    db.query("delete from text_files where rowid = ?").run(r.row);
    db.query("delete from text_rows where source_id = ? and path = ?").run(sourceId, path);
  };
  const remove = (sourceId: string): void => {
    db.query("delete from text_files where rowid in (select row from text_rows where source_id = ?)").run(sourceId);
    db.query("delete from text_rows where source_id = ?").run(sourceId);
  };
  return {
    name: "built-in",
    available: () => true,
    index(sourceId, dir, changed) {
      const paths = changed ?? safeGit(dir, ["ls-files", "-z"]).split("\0").filter(Boolean);
      db.transaction(() => {
        if (changed === null) remove(sourceId);
        else for (const p of paths) drop(sourceId, p);
        const add = db.query("insert into text_files (source_id, path, body) values (?, ?, ?)");
        const note = db.query("insert into text_rows (source_id, path, row) values (?, ?, ?)");
        for (const p of paths) {
          const body = readable(dir, p);
          if (body === null) continue;
          const r = add.run(sourceId, p, body);
          note.run(sourceId, p, Number(r.lastInsertRowid));
        }
      })();
    },
    remove,
    search(ids, query, limit) {
      if (ids.length === 0) return [];
      const needle = query.toLowerCase();
      // a word of under three letters has no trigram: the table is read through
      const rows = (needle.length >= 3
        ? db.query("select source_id, path, body from text_files where body match ? and source_id in (select value from json_each(?)) limit ?").all(`"${query.replace(/"/g, '""')}"`, JSON.stringify(ids), limit * 4)
        : db.query("select source_id, path, body from text_files where source_id in (select value from json_each(?)) and instr(lower(body), ?) > 0 limit ?").all(JSON.stringify(ids), needle, limit * 4)) as { source_id: string; path: string; body: string }[];
      const out: Hit[] = [];
      for (const r of rows) {
        let n = 0;
        const lines = r.body.split("\n");
        for (let i = 0; i < lines.length && n < PER_FILE && out.length < limit; i++) {
          if (!lines[i]!.toLowerCase().includes(needle)) continue;
          out.push({ source_id: r.source_id, path: r.path, line: i + 1, pkg: "", name: query, match: "text", snippet: shown(lines[i]!) });
          n++;
        }
        if (out.length >= limit) break;
      }
      return out;
    },
  };
}

const ASKED_AT_ONCE = 1500;
const SEARCH_TIMEOUT_MS = 20_000;
/** zoekt: the one folder of shards of every repository, found on the PATH of `env`. */
export function zoektSearch(dir: string, env: NodeJS.ProcessEnv): TextSearch {
  const shards = join(dir, "zoekt", "all");
  const has = (): boolean => Bun.which(SEARCH_INDEX.bin, { PATH: env.PATH ?? "" }) !== null && Bun.which(SEARCH_INDEX.query, { PATH: env.PATH ?? "" }) !== null;
  return {
    name: "zoekt",
    available: has,
    index(sourceId, at) {
      safeGit(at, ["config", "zoekt.name", sourceId]); // the name a hit in the one search comes back under
      const r = spawnSync(SEARCH_INDEX.bin, ["-index", shards, "-disable_ctags", at], { cwd: at, env: repoCodeEnv(env), encoding: "utf8", timeout: 30 * 60_000, maxBuffer: MAX_OUTPUT });
      if (r.error || r.status !== 0) throw new Error(`${SEARCH_INDEX.bin}: ${(r.stderr ?? "").trim().split("\n").at(-1) || "it wrote no index"}`);
    },
    remove(sourceId) {
      rmSync(join(dir, "zoekt", sourceId), { recursive: true, force: true }); // the folder of its own that a connected checkout had before
      for (const f of existsSync(shards) ? readdirSync(shards).filter((x) => x.startsWith(`${sourceId}_`)) : []) rmSync(join(shards, f), { force: true });
    },
    search(ids, query, limit) {
      if (ids.length === 0) return [];
      if (!existsSync(shards)) return null;
      // a repository with no shard was read where zoekt was not: zoekt would answer as if it held nothing, so it does not answer
      const held = new Set(readdirSync(shards).filter((f) => f.endsWith(".zoekt")).map((f) => f.slice(0, f.lastIndexOf("_v"))));
      if (ids.some((id) => !held.has(id))) return null;
      const quoted = `"${query.replace(/[\\"]/g, "\\$&")}"`;
      const out: Hit[] = [];
      for (let i = 0; i < ids.length && out.length < limit; i += ASKED_AT_ONCE) {
        const some = ids.slice(i, i + ASKED_AT_ONCE);
        const r = spawnSync(SEARCH_INDEX.query, ["-index_dir", shards, "-jsonl", `(${some.map((id) => `repo:^${id}$`).join(" or ")}) ${quoted}`], { env: repoCodeEnv(env), encoding: "utf8", timeout: SEARCH_TIMEOUT_MS, maxBuffer: MAX_OUTPUT });
        if (r.error || r.status !== 0) return null;
        out.push(...zoektHits(r.stdout, query).filter((h) => some.includes(h.source_id)));
      }
      return out.slice(0, limit);
    },
  };
}
function zoektHits(out: string, query: string): Hit[] {
  return out.split("\n").filter(Boolean).flatMap((l) => {
    const f = JSON.parse(l) as { FileName: string; Repository?: string; LineMatches?: { Line: string; LineNumber: number; FileName?: boolean }[] };
    return (f.LineMatches ?? []).filter((x) => !x.FileName).map((x): Hit => ({
      source_id: f.Repository ?? "", path: f.FileName, line: x.LineNumber, pkg: "", name: query, match: "text", snippet: shown(Buffer.from(x.Line, "base64").toString("utf8")),
    }));
  });
}

/** What every engine must do the same way, asked of a fresh instance on a repository folder that is a git checkout with at least one text file.
 *  Returns what went wrong, one sentence each; [] means it conforms. */
export function textSearchConformance(make: () => TextSearch, repoDir: string): string[] {
  const bad: string[] = [];
  const s = make();
  if (!s.available()) return [`${s.name}: not available here`];
  const word = "conformanceword" + String(Date.now() % 100000);
  const file = join(repoDir, "conformance-text.txt");
  let committed = false;
  try {
    writeFileSync(file, `first line\nthe ${word} is here\n`);
    safeGit(repoDir, ["add", "conformance-text.txt"]);
    safeGit(repoDir, ["-c", "user.name=loki", "-c", "user.email=loki@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "conformance"]); // an engine may read commits only
    committed = true;
    s.index("conf-a", repoDir, null);
    const hit = s.search(["conf-a"], word, 10);
    if (hit === null || !hit.some((h) => h.path === "conformance-text.txt" && h.line === 2 && h.source_id === "conf-a")) bad.push(`${s.name}: a word in a file was not found at its line`);
    if ((s.search(["conf-b"], word, 10) ?? []).length > 0) bad.push(`${s.name}: a repository that was not asked about answered`);
    if ((s.search([], word, 10) ?? []).length > 0) bad.push(`${s.name}: an empty list of repositories answered`);
    if ((s.search(["conf-a"], "no-such-word-" + word, 10) ?? []).length > 0) bad.push(`${s.name}: a word that is not there was found`);
    s.remove("conf-a");
    if ((s.search(["conf-a"], word, 10) ?? []).length > 0) bad.push(`${s.name}: a removed repository still answers`);
  } catch (e) {
    bad.push(`${s.name}: ${(e as Error).message}`);
  } finally {
    rmSync(file, { force: true });
    try { if (committed) safeGit(repoDir, ["reset", "-q", "--soft", "HEAD~1"]); safeGit(repoDir, ["rm", "-q", "--cached", "--ignore-unmatch", "conformance-text.txt"]); } catch { /* not tracked */ }
  }
  return bad;
}
