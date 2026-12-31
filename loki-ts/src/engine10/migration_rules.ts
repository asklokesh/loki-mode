// Changed database migrations read by rule at verify time, before anything is deployed. New file: ship/migrations.ts proves migrations on a copy of the data
// at deploy time; no module read them at verify time. Reads the base commit and the files on disk; runs nothing and never throws. A later step calls it.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, sep } from "node:path";
import { isDocument, MIGRATION_FILE } from "../ship/change.ts";
import { readAt, sectionsOf } from "../ship/migrations.ts";
import { safeGit } from "../util/safe_git.ts";

export interface MigrationFindings { files: string[]; problems: string[]; notChecked: string[] }

const EFFECT = "not run against a database here: the effect on existing rows, locks and run time is unknown";
/** A dump of the whole schema is rewritten by each migration: it is read for what can lose data, not held to the rules for a migration. */
const SCHEMA_DUMP = /(^|\/)schema\.(prisma|rb|sql)$/i;
/** A file these rules never judge: a dumped schema, a Flyway repeatable file (it runs again when it changes), a package marker or a runner's own file. */
export const neverJudged = (path: string): boolean => SCHEMA_DUMP.test(path) || /^(R__.*|__init__\.py|env\.py|index\.[jt]s)$/.test(basename(path));

const stemOf = (name: string): string => name.slice(0, name.length - extname(name).length);
/** A name that starts with a number or timestamp and a separator: the shape that makes a folder of them a folder of migrations. */
const numbered = (name: string): boolean => /^[VvU]?\d+[._-]/.test(stemOf(name));
/** The leading number of a name without its extension, or null. Several parts only for Flyway's V1_2__x and for a date (2024_01_01_000000_x): other
 *  digits are the description (0006_2024_fix is 6). U is Flyway's undo. */
function versionOf(stem: string): bigint[] | null {
  const m = /^[VvU](\d+(?:[._]\d+)*)(?=__)/.exec(stem) ?? /^((?:19|20)\d\d([._-])\d\d\2\d\d(?:\2\d+)?)(?=$|[._-])/.exec(stem) ?? /^[VvU]?(\d+)(?=$|[._-])/.exec(stem);
  return m ? m[1]!.split(/[._-]/).map((n) => BigInt(n)) : null;
}
const above = (a: readonly bigint[], b: readonly bigint[]): boolean => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0n, y = b[i] ?? 0n;
    if (x !== y) return x > y;
  }
  return false;
};
const same = (a: readonly bigint[], b: readonly bigint[]): boolean => !above(a, b) && !above(b, a);

interface Unit { group: string; unit: string; version: bigint[] | null; down: boolean }
/** Which migration a file is part of: itself (name.up.sql and name.down.sql are one), or the numbered folder that holds it. */
function unitOf(path: string): Unit {
  const name = basename(path), dir = dirname(path);
  const down = /(^|[._-])down\.sql$/i.test(name) || /^U\d/.test(name);
  const stem = stemOf(name).replace(/[._-](up|down)$/i, "");
  const own = versionOf(stemOf(name));
  if (own) return { group: dir, unit: stem, version: own, down };
  const folder = versionOf(basename(dir));
  return folder ? { group: dirname(dir), unit: basename(dir), version: folder, down } : { group: dir, unit: stem, version: null, down };
}

/** Comment and blank lines taken out. A line that tells a migration tool something (-- migrate:down, -- +goose up) stays. */
function code(path: string, text: string): string {
  const ext = extname(path).toLowerCase();
  const line = ext === ".sql" || ext === ".prisma" ? /^--(?!\s*(\+|!|migrate:|up\b|down\b|atlas:|liquibase|changeset|rollback))/i : ext === ".py" || ext === ".rb" ? /^#/ : /^\/\//;
  const blocks = ext === ".sql" || ext === ".js" || ext === ".ts";
  let inBlock = false;
  return text.split("\n").filter((raw) => {
    const t = raw.trim();
    if (inBlock) { const end = t.indexOf("*/"); if (end < 0) return false; inBlock = false; return t.slice(end + 2).trim() !== ""; }
    if (blocks && t.startsWith("/*") && !t.startsWith("/*!")) { const end = t.indexOf("*/", 2); if (end < 0) { inBlock = true; return false; } return t.slice(end + 2).trim() !== ""; }
    return t !== "" && !line.test(t);
  }).map((l) => l.trimEnd()).join("\n");
}

/** SQL with its comments and quoted values blanked, line breaks kept. The body between dollar quotes is read as SQL, and so is an executable
 *  comment. A # comment is read only where a line or a statement starts with it, since # is also an operator. An E'' string escapes with a backslash. */
const bare = (sql: string): string =>
  sql.replace(/\/\*!\d*/g, "  ").replace(/(\$(?:[A-Za-z_]\w*)?\$)([\s\S]*?)\1|--[^\n\r]*|(?<=(?:^|[;\n])[ \t]*)#(?![>-])[^\n\r]*|\/\*[\s\S]*?(?:\*\/|$)|\b[Ee]'(?:\\[\s\S]|''|[^'\\])*'|'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (m, tag?: string, body?: string) =>
    tag !== undefined ? ` ${bare(body!)} ` : (m.startsWith('"') ? "q" : /^[Ee]?'/.test(m) ? "''" : "") + m.replace(/[^\n]/g, ""));

/** Splits at commas that are inside no bracket. */
function actions(text: string): string[] {
  const out: string[] = [];
  let depth = 0, from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    else if (text[i] === "," && depth === 0) { out.push(text.slice(from, i)); from = i + 1; }
  }
  return [...out, text.slice(from)];
}

function kindsOf(statement: string): string[] {
  const s = statement.replace(/\s+/g, " ").trim().toUpperCase(), out = new Set<string>();
  if (/\bDROP (FOREIGN |TEMP |TEMPORARY )?TABLE\b/.test(s)) out.add("DROP TABLE");
  if (/\bDROP COLUMN\b/.test(s)) out.add("DROP COLUMN");
  for (const m of s.matchAll(/\bDROP (SCHEMA|DATABASE)\b/g)) out.add(`DROP ${m[1]}`);
  if (/^(BEGIN )?TRUNCATE\b|\b(THEN|ELSE|BEGIN|LOOP) TRUNCATE\b/.test(s)) out.add("TRUNCATE");
  if ((/\bDELETE FROM\b/.test(s) || /^DELETE\b/.test(s)) && !/\bWHERE\b/.test(s)) out.add("DELETE with no WHERE");
  if (/\bSET NOT NULL\b/.test(s)) out.add("SET NOT NULL");
  const alter = /\bALTER TABLE (?:IF EXISTS )?(?:ONLY )?\S+ (.*)$/.exec(s);
  for (const a of alter ? actions(alter[1]!).map((x) => x.trim()) : []) {
    // both databases this reads for let the word COLUMN be left out
    if (/^DROP (?!CONSTRAINT\b|DEFAULT\b|NOT NULL\b|TABLE\b|IDENTITY\b|EXPRESSION\b|INDEX\b|KEY\b|PRIMARY\b|FOREIGN\b|UNIQUE\b|CHECK\b|TRIGGER\b)/.test(a)) out.add("DROP COLUMN");
    if (/^ALTER (?:COLUMN )?\S+ (?:SET DATA )?TYPE\b/.test(a)) out.add("ALTER COLUMN TYPE");
    // MODIFY and CHANGE give the whole new definition: it can narrow the column
    if (/^(?:MODIFY|CHANGE) (?!CONSTRAINT\b|PARTITION\b)/.test(a)) out.add("ALTER COLUMN TYPE");
    if (/^ADD (?!CONSTRAINT\b|PRIMARY\b|FOREIGN\b|UNIQUE\b|CHECK\b|EXCLUDE\b)/.test(a) && /\bNOT NULL\b/.test(a.replace(/\([^()]*\)/g, "")) && !/\b(DEFAULT|GENERATED|SERIAL|BIGSERIAL)\b/.test(a)) out.add("ADD COLUMN NOT NULL with no DEFAULT");
  }
  return [...out];
}

/** The string literals of a program file with the line each starts on; literals joined only by spaces, +, brackets or a backslash are one. */
function literals(path: string, text: string): { line: number; sql: string }[] {
  const ruby = extname(path).toLowerCase() === ".rb", hash = ruby || extname(path).toLowerCase() === ".py";
  const re = new RegExp(`${ruby ? "<<[~-]?['\"]?(\\w+)['\"]?[^\\n]*\\n([\\s\\S]*?)\\n\\s*\\1\\b|" : "(?!)()()|"}"""([\\s\\S]*?)"""|'''([\\s\\S]*?)'''|"((?:\\\\[\\s\\S]|[^"\\\\\\n])*)"|'((?:\\\\[\\s\\S]|[^'\\\\\\n])*)'|\`((?:\\\\[\\s\\S]|[^\`\\\\])*)\`|${hash ? "#[^\\n]*" : "\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/"}`, "g");
  const out: { line: number; sql: string }[] = [];
  let end = -1, at = 0, line = 1;
  /** The line of an offset; offsets only grow, so the file is counted once. */
  const lineOf = (to: number): number => {
    for (let n = text.indexOf("\n", at); n >= 0 && n < to; n = text.indexOf("\n", at)) { line++; at = n + 1; }
    return line;
  };
  for (const m of text.matchAll(re)) {
    const body = m.slice(2, 8).find((g) => g !== undefined);
    if (body === undefined) continue; // a comment
    // a written \n ends a comment and is no new line of the file
    const sql = body.replace(/\\n/g, "\r").replace(/\\(["'])/g, "$1");
    if (end >= 0 && /^[\s+()\\]*[rfbu]{0,2}$/i.test(text.slice(end, m.index))) out[out.length - 1]!.sql += sql;
    else out.push({ line: lineOf(m.index) + (m[2] !== undefined ? 1 : 0), sql });
    end = m.index + m[0].length;
  }
  return out;
}

/** A program file with its comments gone and its strings emptied, line for line. A line that starts inside a string starts with \x01. */
function silent(path: string, text: string): string {
  const ext = extname(path).toLowerCase(), quoted = `"(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'`;
  const re = ext === ".py" ? `"""[\\s\\S]*?"""|'''[\\s\\S]*?'''|${quoted}|#[^\\n]*` : ext === ".rb" ? `${quoted}|#[^\\n]*` : `\`(?:\\\\[\\s\\S]|[^\`\\\\])*\`|${quoted}|\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/`;
  return text.replace(new RegExp(re, "g"), (m) => (/^["'`]/.test(m) ? "''" : "") + m.replace(/[^\n]/g, "").replace(/\n/g, "\n\x01"));
}

/** Where a reversal starts in a program file: Alembic, Rails, Knex, Sequelize and TypeORM. */
const DOWN_START: Record<string, RegExp> = {
  ".py": /^\s*(async\s+)?def downgrade\b/,
  ".rb": /^\s*(def (self\.)?down\b|(\w+\.)?down do\b)/,
  // a constant counts only at the top of the file and only when it holds a function: a local called down is no reversal
  ".js": /^(export\s+)?(const|let|var)\s+down\s*(:[^=\n]+)?=\s*(async\s*)?(function\b|\(|[\w$]+\s*=>)|^\s*((export\s+)?(default\s+)?(async\s+)?function\s+down\b|(export\s+const\s+|exports\.|module\.exports\.)down\b|(public\s+)?(async\s+)?down\s*[(:])/,
};
DOWN_START[".ts"] = DOWN_START[".js"]!;

/** What applying a new migration runs: the reversal is blanked, line numbers kept. */
function upOnly(path: string, text: string): string {
  const ext = extname(path).toLowerCase();
  if (ext === ".sql") {
    const s = sectionsOf(text);
    if (!s) return text;
    // an up section with nothing in it runs nothing: the reversal is still not what applying runs
    return s.up ? "\n".repeat(text.slice(0, text.indexOf(s.up)).split("\n").length - 1) + s.up : "";
  }
  const start = DOWN_START[ext];
  if (!start) return text;
  const lines = text.split("\n");
  let inside = -1; // the indent of the line that opened the reversal
  silent(path, text).split("\n").forEach((l, i) => {
    const indent = l.search(/\S/);
    if (inside >= 0 && indent >= 0 && !l.startsWith("\x01") && indent <= inside) {
      // the line that closes it, or that ends a signature written over several lines
      const closes = indent === inside && /^\s*([)\]}{]|end\b)/.test(l);
      if (closes) lines[i] = "";
      if (!closes || !/([:{]|=>)\s*$/.test(l)) inside = -1;
      if (closes) return;
    }
    if (inside < 0 && start.test(l)) inside = indent;
    if (inside >= 0) lines[i] = "";
  });
  return lines.join("\n");
}

/** Whether a file says how to take itself back: an SQL down section, a Rails change, or a reversal function with something in it. */
function reverses(path: string, text: string | null): boolean {
  if (!text) return false;
  const ext = extname(path).toLowerCase();
  if (ext === ".sql") return !!sectionsOf(text)?.down.trim();
  if (!DOWN_START[ext]) return false;
  if (ext === ".rb" && /^\s*def (self\.)?change\b/m.test(text)) return true;
  const up = upOnly(path, text).split("\n"), taken = text.split("\n").filter((l, i) => up[i] === "" && l.trim() !== "");
  if (taken.length === 1) return !/(\{\s*\}|\bpass|\bdown\b[^;\n]*;\s*end)\s*;?\s*$/.test(taken[0]!);
  return taken.slice(1).some((l) => !/^\s*(pass|end|#.*|\/\/.*|[)\]}{;,]*)\s*$/.test(l));
}

/** The calls of a migration library that drop, remove or empty, by the extension of the file. */
const JS_CALLS: [RegExp, string][] = [[/\.(alter|changeColumn)\s*\(/, "ALTER COLUMN"], [/\.dropTable(IfExists)?\s*\(/, "DROP TABLE"], [/\.(dropColumns?|removeColumn|dropTimestamps)\s*\(/, "DROP COLUMN"], [/\.truncate\s*\(\s*\)/, "TRUNCATE"]];
const ORM_CALLS: Record<string, [RegExp, string][]> = {
  ".py": [[/\b(alter_column|AlterField)\s*\(/, "ALTER COLUMN"], [/\b(drop_table\s*\(|DeleteModel\s*\()/, "DROP TABLE"], [/\b(drop_column\s*\(|RemoveField\s*\()/, "DROP COLUMN"]],
  ".rb": [[/\bchange_column(_null)?\b|\bt\.change\b/, "ALTER COLUMN"], [/\bdrop_(join_)?table\b/, "DROP TABLE"], [/\bremove_(columns?|reference|belongs_to|timestamps)\b|\bt\.remove(_references|_belongs_to|_timestamps)?\b/, "DROP COLUMN"], [/(?<![.\w])truncate(_tables?)?\b|\.truncate_tables?\b/, "TRUNCATE"]],
  ".js": JS_CALLS,
  ".ts": JS_CALLS,
};
const ormLosses = (path: string, text: string): string[] => {
  const calls = ORM_CALLS[extname(path).toLowerCase()];
  return calls ? silent(path, text).split("\n").flatMap((l, i) => calls.filter(([re]) => re.test(l)).map(([, kind]) => `${path}:${i + 1} ${kind}: needs a person`)) : [];
};

/** The tables (Prisma: models) of a schema dump, each with its columns. */
function tablesOf(path: string, text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const ext = extname(path).toLowerCase();
  if (ext === ".prisma") {
    const models = [...text.matchAll(/^\s*model\s+(\w+)\s*\{([\s\S]*?)^\s*\}/gm)];
    const names = new Set(models.map((m) => m[1]!));
    // a field whose type is a model is a relation, not a column
    for (const m of models) out.set(m[1]!, [...m[2]!.matchAll(/^[ \t]*(\w+)[ \t]+(\w+)/gm)].filter((f) => !names.has(f[2]!)).map((f) => f[1]!));
  } else if (ext === ".rb") {
    for (const m of text.matchAll(/^\s*create_table\s+["']([^"']+)["']([\s\S]*?)^\s*end\b/gm)) out.set(m[1]!, [...m[2]!.matchAll(/^\s*t\.(?!index\b|foreign_key\b|\w+_constraint\b)\w+\s+["']([^"']+)["']/gm)].map((c) => c[1]!));
  } else {
    const plain = (name: string): string => name.replace(/[`"[\]]/g, "").toLowerCase();
    for (const statement of text.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, " ").split(";")) {
      const m = /\bCREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]+)\s*\(([\s\S]*)\)/i.exec(statement);
      if (m) out.set(plain(m[1]!), actions(m[2]!).map((c) => c.trim().split(/[\s(]+/)[0]!).filter((c) => c && !/^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|EXCLUDE|KEY|INDEX|FULLTEXT|SPATIAL|LIKE)$/i.test(c)).map(plain));
    }
  }
  return out;
}

/** What a schema dump no longer holds, compared with the base commit. */
function dumpLosses(path: string, before: string, after: string): string[] {
  const now = tablesOf(path, after), table = /\.prisma$/i.test(path) ? "model" : "table";
  return [...tablesOf(path, before)].flatMap(([name, columns]) => {
    const kept = now.get(name);
    return kept ? columns.filter((c) => !kept.includes(c)).map((c) => `${path} removes column ${name}.${c}: needs a person`) : [`${path} removes ${table} ${name}: needs a person`];
  });
}

/** "<file>:<line> <kind>: needs a person" for each statement that can lose data. */
function losses(path: string, text: string): string[] {
  const whole = /\.sql$/i.test(path);
  const out: string[] = [];
  for (const part of whole ? [{ line: 1, sql: text }] : literals(path, text)) {
    let line = part.line;
    for (const statement of bare(part.sql).split(";")) {
      const at = line + (/^\s*/.exec(statement)![0].split("\n").length - 1);
      line += statement.split("\n").length - 1;
      // in a program file only a string that reads as SQL counts, not a sentence that names a command
      if (!whole && !/^\s*(BEGIN\s+)?(ALTER|DROP|TRUNCATE|DELETE|WITH|SET)\b/i.test(statement)) continue;
      for (const kind of kindsOf(statement)) out.push(`${path}:${at} ${kind}: needs a person`);
    }
  }
  return out;
}

/** The parent a migration file names. "unreadable" when it names one in a form that cannot be read here; null when the file declares none. */
type Parent = { kind: "alembic"; id: string; parents: string[] } | { kind: "django"; id: string; deps: [string, string][]; replaces: string[] } | "unreadable" | null;
function parentOf(path: string, text: string): Parent {
  if (extname(path) !== ".py") return null;
  if (/^down_revision\b/m.test(text)) {
    const id = /^revision\b[^=\n]*=\s*["']([\w-]+)["']/m.exec(text)?.[1];
    const value = /^down_revision\b[^=\n]*=\s*(None\b|["'][\w-]+["']|\([^)]*\)|\[[^\]]*\])/m.exec(text)?.[1];
    if (!id || value === undefined) return "unreadable";
    const parents = [...value.matchAll(/["']([\w-]+)["']/g)].map((m) => m[1]!);
    if (value !== "None" && (!parents.length || !/^[\s,()[\]]*$/.test(value.replace(/["'][\w-]+["']/g, "")))) return "unreadable";
    return { kind: "alembic", id, parents };
  }
  if (!/^class Migration\b/m.test(text)) return null;
  const listed = (name: string): string | null => {
    const start = new RegExp(`^\\s+${name}\\s*=\\s*\\[`, "m").exec(text);
    if (!start) return null;
    let depth = 1, i = start.index + start[0].length;
    const from = i;
    for (; i < text.length && depth > 0; i++) depth += text[i] === "[" ? 1 : text[i] === "]" ? -1 : 0;
    return depth === 0 ? text.slice(from, i - 1).replace(/#[^\n]*/g, "") : null;
  };
  const body = listed("dependencies");
  if (body === null) return /^\s+dependencies\b/m.test(text) ? "unreadable" : null;
  const pair = /\(\s*["']([\w.-]+)["']\s*,\s*["'](\w+)["']\s*,?\s*\)/g;
  if (!/^[\s,]*$/.test(body.replace(pair, "").replace(/[\w.]*swappable_dependency\([^()]*\)/g, ""))) return "unreadable";
  return { kind: "django", id: basename(path, ".py"), deps: [...body.matchAll(pair)].map((m) => [m[1]!, m[2]!]), replaces: [...(listed("replaces") ?? "").matchAll(pair)].map((m) => m[2]!) };
}

/** What tells a numbered program file that is a migration from a numbered lesson or example. */
const MIGRATES = /\bdef (self\.)?(up|down|upgrade|downgrade)\b|\b(exports\.|export (async )?(function|const) )(up|down)\b|\b(up|down)\s*\(\s*(knex|queryRunner|queryInterface|db|pgm)\b|\bclass Migration\b|ActiveRecord::Migration|\bdown_revision\b|\bknex\.schema\b|\bqueryRunner\.|\b(const|let|var) (up|down)\b|\b(up|down)\s*:\s*(async\s*)?(\(|function\b)|module\.exports\s*=\s*\{[^}]*\bup\b/;

export function migrationFindings(repoDir: string, baseSha: string, changed: readonly string[]): MigrationFindings {
  const files: string[] = [], problems: string[] = [], notChecked: string[] = [];
  const show = readAt(repoDir, baseSha), texts = new Map<string, string | null>();
  const read = (path: string): string | null => {
    if (!texts.has(path)) texts.set(path, show(path));
    return texts.get(path)!;
  };
  /** A plain file that no link on the way takes out of the repository. Throws when it is not there. */
  const plain = (path: string): boolean => lstatSync(join(repoDir, path)).isFile() && realpathSync(join(repoDir, path)).startsWith(realpathSync(repoDir) + sep);
  const listings = new Map<string, string[] | null>();
  /** Every file below `dir` at the base commit, or null when git could not list it. */
  const listed = (dir: string): string[] | null => {
    if (!listings.has(dir)) {
      try { listings.set(dir, safeGit(repoDir, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", baseSha, "--", ...(dir === "." ? [] : [`${dir}/`])]).split("\0").filter(Boolean)); } catch { listings.set(dir, null); }
    }
    return listings.get(dir)!;
  };

  interface Changed { path: string; unit: Unit; before: string | null; after: string | null; migration: boolean; parent: Parent }
  const rows: Changed[] = [];
  for (const path of [...new Set(changed)].sort()) {
    const named = MIGRATION_FILE.test(path);
    if (!named && isDocument(path)) continue;
    const dir = dirname(path), there = listed(dir);
    if (there === null) {
      if (named || /\.sql$/i.test(path) || numbered(basename(path))) { files.push(path); notChecked.push(`${path}: the base commit could not be read, so it was not checked`); }
      continue;
    }
    if (!named && there.filter((p) => dirname(p) === dir && numbered(basename(p)) && !isDocument(p)).length < 3) continue;
    // only a language these words are known for is left out by them: a numbered PHP, Java or XML migration is still judged
    if (!named && /\.(py|rb|js|ts)$/i.test(path)) {
      let now = "";
      try { if (plain(path)) now = readFileSync(join(repoDir, path), "utf8"); } catch { /* a deleted file is read at the base commit */ }
      if (!MIGRATES.test(now) && !(there.includes(path) && MIGRATES.test(read(path) ?? ""))) continue;
    }
    files.push(path);
    const existed = there.includes(path);
    const before = existed ? read(path) : null;
    if (existed && before === null) { notChecked.push(`${path}: its text at the base commit could not be read, so it was not checked`); continue; }
    let after: string | null = null;
    try {
      if (!plain(path)) { notChecked.push(`${path}: it is not a plain file, so it was not checked`); continue; }
      after = readFileSync(join(repoDir, path), "utf8");
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") { notChecked.push(`${path}: it could not be read, so it was not checked`); continue; }
    }
    const unit = unitOf(path), parent = parentOf(path, after ?? before ?? "");
    const migration = !neverJudged(path) && (named || unit.version !== null || /\.sql$/i.test(path) || parent !== null);
    rows.push({ path, unit, before, after, migration, parent });
  }

  for (const r of rows) {
    if (r.migration && r.before !== null && (r.after === null || code(r.path, r.before) !== code(r.path, r.after))) problems.push(`${r.path} ${r.after === null ? "deletes" : "edits"} a migration that exists at the base commit: databases that already ran it will not get this change`);
  }

  // new files: their number and their reversal, against the migrations of the same folder at the base commit
  const added = rows.filter((r) => r.migration && r.before === null && r.after !== null);
  const counted: Changed[] = [];
  /** Two Django migrations with one number are in order when a new one depends on both: a merge. */
  const merged = (a: Changed, b: Changed): boolean => added.some((m) => { const p = m.parent; return !!p && p !== "unreadable" && p.kind === "django" && [a, b].every((x) => p.deps.some((d) => d[1] === stemOf(basename(x.path)))); });
  for (const r of added) {
    const { group, unit, version, down } = r.unit;
    // Alembic names its files by their revision, not by a number: they are still held to the reversal rule
    const alembic = !!r.parent && r.parent !== "unreadable" && r.parent.kind === "alembic";
    if ((!version && !alembic) || down) continue;
    const base = (listed(group) ?? []).map((path) => ({ path, u: unitOf(path) })).filter((x) => x.u.group === group && (x.u.version || (alembic && x.path.endsWith(".py") && /^down_revision\b/m.test(read(x.path) ?? ""))) && !isDocument(x.path));
    if (base.some((x) => x.u.unit === unit)) continue;
    // a file that names its parent (Alembic) is ordered by that, not by its name
    if (!alembic && version) {
      const head = base.filter((x) => !x.u.down).reduce<bigint[] | null>((a, x) => (!a || above(x.u.version!, a) ? x.u.version : a), null);
      if (head && !above(version, head)) problems.push(`${r.path} has a number that is not above every migration of ${group} at the base commit`);
      const twin = counted.find((o) => o.unit.group === group && o.unit.unit !== unit && same(o.unit.version!, version) && !merged(o, r));
      if (twin) problems.push(`${r.path} and ${twin.path} are two new migrations with one number`);
      counted.push(r);
    }
    const undo = (a: bigint[] | null, b: bigint[] | null): boolean => !!a && !!b && same(a, b);
    if (reverses(r.path, r.after) || added.some((o) => o.unit.group === group && o.unit.down && (o.unit.unit === unit || (basename(o.path).startsWith("U") && undo(o.unit.version, version))))) continue;
    const ups = base.filter((x) => !x.u.down);
    const has = (x: (typeof base)[number]): boolean => base.some((o) => o.u.down && (o.u.unit === x.u.unit || (basename(o.path).startsWith("U") && undo(o.u.version, x.u.version)))) || reverses(x.path, read(x.path));
    if (ups.length && ups.every(has)) problems.push(`${r.path} has no reversal, and every migration of ${group} at the base commit has one`);
  }

  // files that name their parent: the new ones follow the head at the base commit and leave one head
  const groups = new Set(added.filter((r) => r.parent !== null).map((r) => dirname(r.path)));
  for (const dir of [...groups].sort()) {
    const fresh = added.filter((r) => dirname(r.path) === dir && r.parent !== null);
    const nodes = new Map<string, Exclude<Parent, "unreadable" | null>>();
    let unread: string | null = null;
    for (const path of (listed(dir) ?? []).filter((p) => dirname(p) === dir && p.endsWith(".py"))) {
      const text = read(path), p = text === null ? "unreadable" : parentOf(path, text);
      if (p === "unreadable") unread ??= path;
      else if (p) nodes.set(p.id, p);
    }
    for (const r of fresh) if (r.parent === "unreadable") unread ??= r.path;
    if (unread !== null) { notChecked.push(`${unread}: the parent it names could not be read, so the order of ${dir} was not checked`); continue; }
    const before = new Set(nodes.keys());
    for (const r of fresh) { const p = r.parent as Exclude<Parent, "unreadable" | null>; nodes.set(p.id, p); }
    // Django names a parent as (app, name). The app is the folder above, unless the files here call themselves something else (a custom label)
    const labels = [...nodes.values()].flatMap((n) => (n.kind === "django" ? n.deps.filter((d) => nodes.has(d[1])).map((d) => d[0]) : []));
    const folder = basename(dirname(dir)), uses = (a: string): number => labels.filter((l) => l === a).length;
    const app = labels.includes(folder) ? folder : [...labels].sort((a, b) => uses(b) - uses(a))[0] ?? folder;
    const squashed = new Map<string, string>();
    for (const n of nodes.values()) if (n.kind === "django" && n.replaces.length) squashed.set(n.id, n.replaces.at(-1)!);
    const parentsOf = (id: string): string[] => {
      const n = nodes.get(id)!;
      return (n.kind === "alembic" ? n.parents : n.deps.filter(([a, name]) => a === app && !name.startsWith("__")).map(([, name]) => name)).map((p) => squashed.get(p) ?? p);
    };
    const headsOf = (ids: readonly string[]): string[] => {
      const used = new Set(ids.flatMap(parentsOf));
      return ids.filter((id) => !used.has(id) && !squashed.has(id));
    };
    const baseHeads = headsOf([...before]), all = headsOf([...nodes.keys()]);
    for (const r of fresh) {
      const id = (r.parent as Exclude<Parent, "unreadable" | null>).id;
      const wrong = parentsOf(id).find((p) => before.has(p) && !baseHeads.includes(p));
      if (wrong !== undefined) problems.push(`${r.path} names ${wrong} as its parent, which is not the head of ${dir} at the base commit`);
    }
    if (all.length > 1) problems.push(`${fresh[0]!.path} leaves ${all.length} heads in ${dir}: ${all.sort().join(", ")}`);
  }

  for (const r of rows) {
    if (r.after === null) continue;
    // applying a new migration does not run its reversal
    const added = r.migration && r.before === null;
    if (added && r.unit.down) continue;
    const text = added ? upOnly(r.path, r.after) : r.after;
    notChecked.push(...losses(r.path, text));
    if (r.migration) notChecked.push(...ormLosses(r.path, text));
    else if (SCHEMA_DUMP.test(r.path) && r.before !== null) notChecked.push(...dumpLosses(r.path, r.before, r.after));
  }
  if (files.length) notChecked.unshift(EFFECT);
  return { files, problems, notChecked };
}
