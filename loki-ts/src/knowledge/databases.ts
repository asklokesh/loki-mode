// Tables from the committed migration and schema files of each repository, and the names of the settings it connects with.
// Only names are kept: no setting value, row or line of a file reaches a node or an unread entry. Nothing is connected to or run.
import { MIGRATION_FILE } from "../ship/change.ts";
import { sectionsOf } from "../ship/migrations.ts";
import { redactSecrets } from "../util/redact.ts";
import { isTestSidePath } from "../util/test_file_text.ts";
import { committedFiles, mapId, repoNode, type MapPart, type RepoRef } from "./edges.ts";

export const NOT_RUNTIME = /(^|\/)(?:fixtures?|__fixtures__|mocks?|__mocks__|specs?|testing|examples?|demos?|docs?|samples?)\//i;
const FLYWAY = /(^|\/)db\/migration\/.*\.sql$/i;
const SNAPSHOT = /(^|\/)(?:schema|structure)\.sql$|(^|\/)schema\.rb$|\.prisma$/i;
const GROUP = /^(?:.*?\/)??(?:migrations?|migrate|alembic\/versions)\//i;
const REVERSAL = /(^|[/._-])down\.sql$|(^|\/)(?:down|rollback|revert)\/|(^|\/)U\d[\w.]*__[^/]*\.sql$/i;

const SETTING_FILE = /(^|\/)\.env(?:\.[\w.-]+)?$|\.(?:env|ya?ml|properties|toml|ini)$/i;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|go|java|kt|php|cs|rs|prisma)$/i;
const ENGINE = "DATABASE|DB|POSTGRES|POSTGRESQL|PG|MYSQL|MARIADB|MONGO|MONGODB|REDIS|MSSQL|SQLSERVER|ORACLE|SQLITE|JDBC|CLICKHOUSE|CASSANDRA|SNOWFLAKE";
const CONNECTION = new RegExp(`^(?:PG(?:HOST|PORT|USER|DATABASE|PASSWORD)|(?:[A-Z0-9]+_)*(?:${ENGINE})(?:_[A-Z0-9]+)*_(?:URL|URI|DSN|HOST|PORT|USER|USERNAME|PASSWORD|PASS|NAME|DATABASE|DB|CONNECTION|CONNECTION_STRING|CONN_STR))$`, "i");
/** A name read from the environment in code, or a ${NAME} reference. */
const ENV_READ = /(?:process\.env\.|process\.env\[\s*["'`]|import\.meta\.env\.|os\.environ(?:\.get\(|\[)\s*["']|\b(?:os\.getenv|os\.Getenv|os\.LookupEnv|System\.getenv|Environment\.GetEnvironmentVariable|getenv|env)\(\s*["']|\bENV(?:\[|\.fetch\()\s*["']|\$\{)([A-Za-z_]\w*)/g;
/** The key of a line in a settings file. What follows the separator is never captured. */
const SETTING_KEY = /^[ \t]*(?:-[ \t]+)?(?:export[ \t]+)?["']?([A-Za-z_][\w.-]*)["']?[ \t]*[:=]/gm;

const PART = '(?:"[^"\\n]+"|`[^`\\n]+`|\\[[^\\]\\n]+\\]|[A-Za-z_\\u0080-\\uffff][\\w$\\u0080-\\uffff]*)';
const NAME = `${PART}(?:\\s*\\.\\s*${PART}){0,2}`;
const DDL = /\b(create(?:\s+or\s+replace)?(?:\s+(?:global|local))?(?:\s+(temp|temporary|unlogged|foreign|external|virtual))?\s+table(?:\s+if\s+not\s+exists)?|drop(?:\s+(temp|temporary|foreign))?\s+table(?:\s+if\s+exists)?|alter\s+table(?:\s+if\s+exists)?(?:\s+only)?|rename\s+table|drop\s+schema|sp_rename)(?![\w$])/gi;

interface Place { path: string; line: number }
interface Table extends Place { name: string; format: string; from?: string; unsure?: boolean }
type Op = Place & { format: string } & ({ op: "create" | "drop"; name: string } | { op: "rename"; name: string; to: string });
type Note = (path: string | null, why: string) => void;

const lineAt = (text: string, at: number): number => {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0 && i < at; i = text.indexOf("\n", i + 1)) n++;
  return n;
};

/** An identifier as a name, or null when it is not one that can be shown. */
function tableName(raw: string): string | null {
  const parts = [...raw.matchAll(new RegExp(PART, "g"))].map((m) => (/^["`\[]/.test(m[0]) ? m[0].slice(1, -1) : m[0].toLowerCase()));
  if (parts.length > 1 && (parts[0] === "public" || parts[0] === "dbo")) parts.shift();
  const name = parts.join(".");
  return /^[\w$ .\u0080-\uffff-]{1,128}$/.test(name) && redactSecrets(name) === name ? name : null;
}

/** Comments, strings and dollar-quoted bodies blanked, keeping every position. */
function maskSql(sql: string): { code: string; bodies: string[]; open: boolean } {
  const escapes = sql.includes("`");
  const out = sql.split(""), bodies: string[] = [];
  let open = false;
  const blank = (from: number, to: number) => { for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " "; };
  const until = (mark: string, from: number): number => {
    const i = sql.indexOf(mark, from);
    if (i < 0) { open = true; return sql.length; }
    return i + mark.length;
  };
  for (let i = 0; i < sql.length;) {
    const c = sql[i]!, two = sql.slice(i, i + 2);
    let end = i + 1;
    if (two === "--" || (c === "#" && /(^|\n)[ \t]*$/.test(sql.slice(Math.max(0, i - 80), i)))) {
      const n = sql.indexOf("\n", i);
      blank(i, (end = n < 0 ? sql.length : n));
    } else if (two === "/*") blank(i, (end = until("*/", i + 2)));
    else if (c === "'") {
      const backslash = escapes || /(^|[^\w$])e$/i.test(sql.slice(Math.max(0, i - 2), i));
      for (; end < sql.length; end++) {
        if (backslash && sql[end] === "\\") end++;
        else if (sql[end] === "'") { if (sql[end + 1] === "'") end++; else break; }
      }
      if (end >= sql.length) open = true;
      blank(i + 1, Math.min(end, sql.length));
      end++;
    } else if (c === '"' || c === "`") end = until(c, i + 1);
    else if (c === "$" && !/[\w$]/.test(sql[i - 1] ?? "")) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 70))?.[0];
      if (tag) { end = until(tag, i + tag.length); bodies.push(sql.slice(i, end)); blank(i, end); }
    }
    i = end;
  }
  return { code: out.join(""), bodies, open };
}

/** The table statements of one SQL text, in the order written. `before` is how many lines of the file precede the text. */
function sqlOps(path: string, sql: string, before: number, note: Note): Op[] {
  const masked = maskSql(sql), ops: Op[] = [];
  let code = masked.code;
  if (masked.open) note(path, "a quote or comment is not closed, so statements may be missing");
  if (masked.bodies.some((b) => /\b(?:create|drop|alter|rename)\b[\s\S]{0,60}?\btable\b/i.test(b)))
    note(path, "table statements inside a function or block body are not read");
  const routine = /\bcreate\s+(?:or\s+(?:replace|alter)\s+)?(?:definer\s*=\s*\S+\s+)?(?:procedure|proc|function|trigger)\b[\s\S]*?\bbegin\b/i.exec(code);
  if (routine) { code = code.slice(0, routine.index); note(path, "a stored routine starts here; it and what follows it are not read"); }
  const nameAt = new RegExp(`\\s*(${NAME})(?![\\w$.{}:])`, "y");
  const read = (at: number): { name: string; end: number } | null => {
    nameAt.lastIndex = at;
    const m = nameAt.exec(code);
    const name = m && tableName(m[1]!);
    return name ? { name, end: nameAt.lastIndex } : null;
  };
  for (const m of code.matchAll(DDL)) {
    const verb = m[1]!.toLowerCase().split(/\s+/), line = before + lineAt(code, m.index), at = m.index + m[0].length;
    const base = { path, line, format: "sql" };
    const lost = () => note(path, `the table statement on line ${line} is not understood`);
    if (verb[0] === "sp_rename" || (verb[0] === "drop" && verb[1] === "schema")) { lost(); continue; }
    // A publication's table list and a temporary table change no table of the database.
    if (/^temp/i.test(m[2] ?? m[3] ?? "") || /\balter\s+publication\b/i.test(code.slice(code.lastIndexOf(";", m.index) + 1, m.index))) continue;
    const first = read(at);
    if (!first) { lost(); continue; }
    if (verb[0] === "create") ops.push({ ...base, op: "create", name: first.name });
    else if (verb[0] === "drop") {
      ops.push({ ...base, op: "drop", name: first.name });
      let end = first.end;
      for (let comma = /\s*,/y; ; ) {
        comma.lastIndex = end;
        if (!comma.test(code)) break;
        const next = read(comma.lastIndex);
        if (!next) { lost(); break; }
        ops.push({ ...base, op: "drop", name: next.name });
        end = next.end;
      }
    } else {
      const stop = code.indexOf(";", at);
      const rest = code.slice(first.end, stop < 0 ? code.length : stop).split(/\b(?:alter|create|drop)\s+table\b/i)[0]!;
      if (verb[0] === "rename") {
        const to = new RegExp(`^\\s+to\\s+(${NAME})\\s*$`, "i").exec(rest);
        const name = to && tableName(to[1]!);
        if (name) ops.push({ ...base, op: "rename", name: first.name, to: name });
        else lost();
        continue;
      }
      const to = new RegExp(`\\brename\\s+to\\s+(${NAME})`, "i").exec(rest);
      const name = to && tableName(to[1]!);
      if (name) ops.push({ ...base, op: "rename", name: first.name, to: name });
      else if (to || /\bset\s+schema\b/i.test(rest) || /\brename(?:\s+as)?\s+(?!(?:column|constraint|index|key|value)\b)[^\s,]+\s*(?:,|$)/i.test(rest)) lost();
    }
  }
  return ops;
}

function upOps(path: string, text: string, note: Note): Op[] {
  const halves = sectionsOf(text);
  if (halves) return sqlOps(path, halves.up, lineAt(text, text.indexOf(halves.up)) - 1, note);
  if (/^--\s*(?:migrate:down|\+goose\s+down|down\s*$)/im.test(text)) { note(path, "the up and down sections are not understood"); return []; }
  return sqlOps(path, text, 0, note);
}

function prismaOps(path: string, text: string, note: Note): Op[] {
  const code = text.replace(/\/\/.*$/gm, "");
  if (/\bprovider\s*=\s*"mongodb"/.test(code)) { note(path, "a document database schema, which has no tables"); return []; }
  return [...code.matchAll(/^[ \t]*model[ \t]+(\w+)[ \t]*\{([\s\S]*?)^[ \t]*\}/gm)].flatMap((m): Op[] => {
    const mapped = /@@map\(\s*(?:name\s*:\s*)?"([^"\n]+)"/.exec(m[2]!)?.[1] ?? m[1]!;
    const schema = /@@schema\(\s*"(\w+)"/.exec(m[2]!)?.[1];
    const name = tableName(schema ? `"${schema}"."${mapped}"` : `"${mapped}"`);
    if (!name) { note(path, "a model has a table name that is not understood"); return []; }
    return [{ op: "create", path, line: lineAt(code, m.index), name, format: "prisma" }];
  });
}

function railsOps(path: string, text: string, note: Note): Op[] {
  return [...text.matchAll(/^[ \t]*create_table\b[ \t(]*(?:(["'])([\w.]+)\1|:(\w+))?/gm)].flatMap((m): Op[] => {
    const line = lineAt(text, m.index), name = tableName(`"${m[2] ?? m[3] ?? ""}"`);
    if (!name) { note(path, `the table statement on line ${line} is not understood`); return []; }
    return [{ op: "create", path, line, name, format: "rails schema" }];
  });
}

/** Applies one folder's statements in order. When the order is not known, a drop or rename removes nothing and marks the table unsure. */
function replay(ops: readonly Op[], ordered: boolean, dir: string, note: Note): { tables: Map<string, Table>; gone: Set<string> } {
  const tables = new Map<string, Table>(), gone = new Set<string>();
  let unsure = false;
  for (const o of ops) {
    if (o.op === "create") {
      gone.delete(o.name);
      tables.set(o.name, { name: o.name, path: o.path, line: o.line, format: o.format });
      continue;
    }
    const had = tables.get(o.name);
    if (!ordered) { unsure = true; if (had) had.unsure = true; }
    else { tables.delete(o.name); gone.add(o.name); }
    if (o.op === "rename") {
      gone.delete(o.to);
      tables.set(o.to, { name: o.to, path: o.path, line: o.line, format: o.format, from: o.name, ...(ordered ? {} : { unsure: true }) });
    }
  }
  if (unsure) note(dir, "the order of these migrations is not known, so dropped or renamed tables may still be listed");
  return { tables, gone };
}

export function databaseMap(repos: readonly RepoRef[]): MapPart {
  const out: MapPart = { nodes: [], links: [], unread: [] };
  for (const repo of repos) {
    const seen = new Set<string>();
    const note: Note = (path, why) => {
      const key = JSON.stringify([path, why]);
      if (!seen.has(key)) { seen.add(key); out.unread.push({ repo: repo.name, path, why }); }
    };
    const committed = committedFiles(repo.dir);
    if (!committed) { note(null, "no readable commit"); continue; }
    const paths = committed.paths.filter((p) => !isTestSidePath(p) && !NOT_RUNTIME.test(p));
    const all = new Set(committed.paths);
    committed.load(paths);
    const read = (p: string): string | null => {
      const text = committed.read(p);
      if (text === null) note(p, "too large or unreadable");
      return text;
    };

    const settings = new Map<string, Place>();
    const setting = (raw: string, path: string, content: string, at: number) => {
      if (raw.length <= 128 && !settings.has(raw) && redactSecrets(raw) === raw) settings.set(raw, { path, line: lineAt(content, at) });
    };
    const groups = new Map<string, string[]>(), snapshots: string[] = [];
    for (const p of paths) {
      if (SNAPSHOT.test(p)) snapshots.push(p);
      else if (MIGRATION_FILE.test(p) || FLYWAY.test(p)) {
        const dir = GROUP.exec(p)?.[0] ?? p.slice(0, p.lastIndexOf("/") + 1);
        (groups.get(dir) ?? groups.set(dir, []).get(dir)!).push(p);
      }
      const isSettings = SETTING_FILE.test(p), isJson = /(^|\/)appsettings(?:\.[\w-]+)?\.json$/i.test(p);
      if (!isSettings && !isJson && !CODE_FILE.test(p)) continue;
      const text = read(p);
      if (text === null) continue;
      for (const m of text.matchAll(ENV_READ)) if (CONNECTION.test(m[1]!)) setting(m[1]!, p, text, m.index);
      if (isSettings) for (const m of text.matchAll(SETTING_KEY)) {
        if (CONNECTION.test(m[1]!) || /^spring\.(?:datasource|data\.\w+|r2dbc)\.(?:[\w-]+\.)?(?:url|jdbc-url|uri|host|port|username|password|database)$/.test(m[1]!)) setting(m[1]!, p, text, m.index);
      }
      if (isJson) {
        try {
          const found: unknown = (JSON.parse(text.replace(/^\uFEFF/, "")) as Record<string, unknown> | null)?.["ConnectionStrings"];
          if (found && typeof found === "object") for (const key of Object.keys(found)) if (/^[\w.-]+$/.test(key)) setting(`ConnectionStrings.${key}`, p, text, Math.max(0, text.indexOf(`"${key}"`)));
        } catch { note(p, "not plain JSON, so connection names were not read"); }
      }
    }

    const states: { tables: Map<string, Table>; gone: Set<string> }[] = [];
    for (const [dir, files] of groups) {
      const parent = dir.replace(/[^/]+\/$/, "");
      const sql = files.filter((p) => /\.sql$/i.test(p) && !REVERSAL.test(p));
      const other = files.filter((p) => !/\.sql$/i.test(p) && !/(^|\/)__init__\.py$/.test(p));
      // A committed Rails schema says what these migrations build.
      if (other.length && !(other.every((p) => p.endsWith(".rb")) && (all.has(`${parent}schema.rb`) || all.has(`${parent}structure.sql`))))
        note(dir, `${other.length} migration file(s) in a format that is not read`);
      // Flyway runs its repeatable files after the versioned ones.
      const key = (p: string) => p.slice(dir.length).replace(/^R__/, "\uffff");
      sql.sort((a, b) => key(a).localeCompare(key(b), "en", { numeric: true }));
      const ops = sql.flatMap((p) => { const text = read(p); return text === null ? [] : upOps(p, text, note); });
      const ordered = sql.every((p) => /^(?:[vV]?\d|R__)/.test(p.slice(dir.length)));
      states.push(replay(ops, ordered, dir, note));
    }
    for (const p of snapshots) {
      const text = read(p);
      if (text === null) continue;
      const ops = p.endsWith(".prisma") ? prismaOps(p, text, note) : p.endsWith(".rb") ? railsOps(p, text, note) : upOps(p, text, note);
      states.push(replay(ops, true, p, note));
    }

    const tables = new Map<string, Table>();
    for (const s of states) for (const [name, t] of s.tables) if (!tables.has(name) || t.from) tables.set(name, t);
    for (const s of states) for (const name of s.gone) {
      const t = tables.get(name);
      if (t && !s.tables.has(name)) { t.unsure = true; note(t.path, `table ${name} is listed here but dropped or renamed elsewhere`); }
    }
    if (settings.size && !tables.size) note(null, "a database connection is named, but no table definition was read");
    if (!settings.size && !tables.size) continue;

    const home = repoNode(repo.name, committed.date);
    out.nodes.push(home);
    const source = (at: Place) => ({ repo: repo.name, path: at.path, line: at.line, date: committed.date });
    for (const t of tables.values()) {
      const id = mapId("table", repo.name, t.name);
      out.nodes.push({ id, kind: "table", name: t.name, repo: repo.name, source: source(t),
        detail: { format: t.format, state: t.unsure ? "unknown" : "defined", renamed_from: t.from ?? null } });
      out.links.push({ from: home.id, to: id, kind: "declares", source: source(t) });
    }
    for (const [name, at] of settings) {
      const id = mapId("setting", repo.name, name);
      out.nodes.push({ id, kind: "setting", name, repo: repo.name, source: source(at) });
      out.links.push({ from: home.id, to: id, kind: "uses", source: source(at) });
    }
  }
  return out;
}
