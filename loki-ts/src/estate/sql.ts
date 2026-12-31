// Reads database code kept as SQL files (PL/SQL, T-SQL, Db2, Postgres) into EstateFacts.
// A token walker, not a parser: comments never become tokens, and strings and quoted
// names carry no keyword text (Tok.u is ""), so neither can be mistaken for a statement.
//
// Ids: dotted names; unquoted parts upper-cased, quoted parts kept as written when case matters.
// A column link is "TABLE.COLUMN". Trigger ids start "trigger:". A table change is a unit
// "TABLE#after-insert": table runs change, change runs trigger. A synonym "includes" its target.
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { EstateFacts, EstateLink, EstateReader, EstateUnit } from "./types.ts";

type Dialect = "oracle" | "tsql" | "postgres" | "db2" | "mysql" | "unknown";
interface Tok {
  k: "w" | "q" | "s" | "n" | "p" | "v" | "t" | "d"; // word, quoted name, string, number, punct, variable, terminator, directive
  v: string;
  u: string; // upper-cased for words and punct, "" otherwise
  line: number;
}
interface Name { id: string; parts: string[]; text: string; end: number; line: number }
interface Query {
  verb: string;
  depth: number;
  parent: Query | null;
  tables: string[];
  alias: Map<string, string | null>; // null: CTE, derived table or temp table, so no columns
  state: "" | "from" | "set";
  expect: "" | "reads" | "writes";
  write: WriteRef | null;
  opaque: boolean; // reads something whose columns are not known: derived table, CTE, function
}
interface Frame {
  id: string;
  base: number; // block depth when the frame opened
  began: boolean;
  ends: "block" | "batch" | "stmt" | "container"; // container: package or compound trigger
  pkg: string;
  table: string; // trigger table
  rows: Map<string, string>; // NEW, OLD, inserted, deleted -> table
}
interface ColumnRef { q: Query | null; rows: Map<string, string>; parts: string[]; from: string; file: string; line: number; certain: boolean }
interface WriteRef { q: Query; target: Name; cols: { name: string; line: number }[]; from: string; file: string; certain: boolean }
interface CallRef { parts: string[]; sure: boolean; from: string; pkg: string; file: string; line: number; certain: boolean }
interface State {
  facts: EstateFacts;
  units: Map<string, EstateUnit>;
  columns: Map<string, Set<string>>;
  listed: Set<string>; // tables a CREATE TABLE gave a column list; ALTER alone never lists all
  cols: ColumnRef[];
  writes: WriteRef[];
  calls: CallRef[];
  links: EstateLink[];
}

const EXTENSIONS = /\.(sql|pls|pks|pkb|plsql|plb|prc|fnc|trg|vw|syn|tab|spc|bdy|tsql|db2|pgsql|psql|ddl|dml)$/i;
const BY_EXTENSION: [RegExp, Dialect][] = [
  [/\.(pls|pks|pkb|plsql|plb|spc|bdy)$/i, "oracle"],
  [/\.tsql$/i, "tsql"],
  [/\.(pgsql|psql)$/i, "postgres"],
  [/\.db2$/i, "db2"],
];
const words = (s: string): Set<string> => new Set(s.split(" "));
const NOT_ALIAS = words(
  "WHERE ON JOIN INNER LEFT RIGHT FULL CROSS OUTER NATURAL GROUP ORDER HAVING UNION MINUS EXCEPT INTERSECT SET VALUES SELECT WITH FOR WHEN THEN ELSE END USING AND OR NOT LOOP BEGIN RETURNING LIMIT OFFSET FETCH OPTION PIVOT UNPIVOT APPLY CONNECT START PARTITION SAMPLE TABLESAMPLE INTO WINDOW QUALIFY OUTPUT FROM INSERT UPDATE DELETE MERGE IF WHILE DECLARE EXEC EXECUTE RETURN PRINT GO DO LOG BULK OVERRIDING DEFAULT",
);
const NOT_COLUMN = words(
  "SELECT FROM WHERE AND OR NOT NULL IS IN AS ON BY ASC DESC CASE WHEN THEN ELSE END DISTINCT ALL ANY SOME EXISTS BETWEEN LIKE ILIKE UNION GROUP ORDER HAVING JOIN INNER LEFT RIGHT FULL OUTER CROSS VALUES SET INTO UPDATE INSERT DELETE MERGE USING MATCHED TRUE FALSE SYSDATE SYSTIMESTAMP CURRENT_DATE CURRENT_TIMESTAMP USER ROWNUM LEVEL",
);
const NOT_CALL = words(
  "IF ELSIF ELSEIF WHILE FOR IN AND OR NOT ON AS IS BY VALUES SELECT FROM WHERE CASE WHEN THEN ELSE END EXISTS ANY ALL SOME OVER WITHIN INTO INSERT UPDATE DELETE MERGE SET RETURN RETURNS USING TABLE INDEX KEY PRIMARY FOREIGN UNIQUE CHECK REFERENCES PIVOT UNPIVOT APPLY JOIN UNION INTERSECT EXCEPT MINUS LOOP BEGIN DECLARE EXCEPTION RAISE NULL COMMIT ROLLBACK SAVEPOINT EXIT CONTINUE GOTO OPEN CLOSE FETCH FORALL PIPE LOCK PRAGMA CURSOR TYPE SUBTYPE PROCEDURE FUNCTION PACKAGE TRIGGER VIEW RAISE_APPLICATION_ERROR EXECUTE IMMEDIATE CALL PERFORM PRINT THROW RAISERROR WAITFOR BREAK LEAVE ITERATE SIGNAL RESIGNAL GET REPEAT UNTIL DO VARCHAR VARCHAR2 NVARCHAR CHAR NCHAR NUMBER DECIMAL NUMERIC FLOAT INT INTEGER BIGINT RAW TIMESTAMP MATERIALIZED",
);
// Top-level first words that are understood, or are safe to pass over.
const KNOWN = words(
  "CREATE ALTER DROP SELECT INSERT UPDATE DELETE MERGE WITH TRUNCATE GRANT REVOKE DENY COMMENT LABEL SET USE COMMIT ROLLBACK SAVEPOINT DECLARE BEGIN END IF ELSE WHILE PRINT RAISERROR THROW RETURN EXEC EXECUTE CALL PRAGMA LOCK ANALYZE VACUUM CONNECT DISCONNECT EXIT QUIT FOR FETCH OPEN CLOSE DEALLOCATE DO NULL PERFORM RAISE EXCEPTION CASE PREPARE VALUES",
);
// After ADD and a comma: words that start another action but can also be a column's name, and the types that show it is one.
const ACTION_OR_COLUMN = /^(ENGINE|AUTO_INCREMENT|CHARSET|ROW_FORMAT|MODIFY|CHANGE|RENAME|ENABLE|DISABLE|OWNER|RESET|VALIDATE|ATTACH|DETACH|INHERIT|NO|CLUSTER|REPLICA|FORCE|ALGORITHM|LOCK)$/;
const COLUMN_TYPE = /^(TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|SERIAL|BIGSERIAL|DECIMAL|NUMERIC|NUMBER|FLOAT|REAL|DOUBLE|MONEY|BIT|BOOL|BOOLEAN|CHAR|NCHAR|VARCHAR|VARCHAR2|NVARCHAR|NVARCHAR2|CHARACTER|TEXT|NTEXT|TINYTEXT|MEDIUMTEXT|LONGTEXT|CLOB|NCLOB|BLOB|BYTEA|BINARY|VARBINARY|DATE|TIME|DATETIME|DATETIME2|TIMESTAMP|TIMESTAMPTZ|INTERVAL|UUID|UNIQUEIDENTIFIER|JSON|JSONB|XML|ENUM)$/;
const AFTER_TYPE = /^([(,;]|NOT|NULL|DEFAULT|CONSTRAINT|PRIMARY|REFERENCES|UNIQUE|CHECK|COLLATE|COMMENT|IDENTITY|GENERATED|UNSIGNED|PRECISION|VARYING|WITH|WITHOUT)$/;
// T-SQL needs no semicolons, so one of these opening a line ends a skipped statement,
// unless the word before shows it belongs to a clause (ON DELETE, FOR UPDATE, GRANT SELECT).
const TSQL_VERBS = words("SELECT INSERT UPDATE DELETE MERGE EXEC EXECUTE TRUNCATE BEGIN IF WHILE DECLARE SET PRINT ALTER DROP");
const CLAUSE_LEAD = words(", ON FOR AFTER OF GRANT DENY REVOKE");
const SILENT_OBJECTS = words("INDEX SEQUENCE SCHEMA ROLE USER TABLESPACE EXTENSION DATABASE TYPE DOMAIN STATISTICS VARIABLE");

// ---------------------------------------------------------------- lexer

function lex(src: string, dialect: Dialect, firstLine: number, bad: (line: number, why: string) => void, marks = new Set<string>()): Tok[] {
  const out: Tok[] = [];
  const n = src.length;
  const nests = dialect === "tsql" || dialect === "postgres";
  let i = 0;
  let line = firstLine;
  let atLineStart = true;
  let depth = 0;
  let terminator = "";
  const count = (from: number, to: number): void => {
    for (let j = from; j < to; j++) if (src.charCodeAt(j) === 10) line++;
  };
  const push = (k: Tok["k"], v: string, at: number, u = k === "w" || k === "p" ? v.toUpperCase() : ""): void => {
    out.push({ k, v, u, line: at });
    atLineStart = false;
  };
  const eol = (from: number): number => {
    const j = src.indexOf("\n", from);
    return j === -1 ? n : j;
  };
  // Reads up to the closing mark; a doubled mark is one literal mark.
  const delimited = (from: number, close: string, backslash: boolean): { v: string; end: number } | null => {
    let v = "";
    let start = from;
    for (let j = from; j < n; j++) {
      const c = src[j];
      if (backslash && c === "\\") j++;
      else if (c === close) {
        if (src[j + 1] === close) {
          v += src.slice(start, j + 1);
          start = j + 2;
          j++;
        } else return { v: v + src.slice(start, j), end: j + 1 };
      }
    }
    return null;
  };
  const sticky = (re: RegExp): string => {
    re.lastIndex = i;
    return re.exec(src)?.[0] ?? "";
  };

  while (i < n) {
    const c = src[i] as string;
    if (c === "\n") {
      line++;
      i++;
      atLineStart = true;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\uFEFF") {
      i++;
      continue;
    }
    if (atLineStart) {
      // Client tool lines: GO, /, psql, sqlcmd and SQL*Plus commands.
      const prev = out[out.length - 1];
      const boundary = !prev || prev.k === "t" || prev.k === "d" || prev.u === ";";
      const rest = (src.slice(i, i + 400).split("\n", 1)[0] as string).trimEnd();
      if (depth === 0 && (/^GO(\s+\d+)?\s*(--.*)?$/i.test(rest) || rest === "/")) {
        push("t", rest === "/" ? "/" : "GO", line);
        i = eol(i);
        continue;
      }
      const include =
        /^\\(?:i|ir|include|include_relative)\s+(\S+)/.exec(rest) ??
        /^:r\s+(.+)$/i.exec(rest) ??
        (dialect !== "tsql" && boundary ? /^(?:@@?|START\s+(?=\S*[./\\]))\s*([^\s;=(),]+)\s*;?$/i.exec(rest) : null);
      if (include) {
        push("d", (include[1] as string).replace(/^["']|["']$/g, ""), line, "INCLUDE");
        i = eol(i);
        continue;
      }
      if (
        c === "\\" ||
        /^:(setvar|on|connect)\b/i.test(rest) ||
        (boundary && dialect !== "tsql" &&
          /^(PROMPT|REM|REMARK|SPOOL|WHENEVER|DEFINE|UNDEFINE|SHOW|COLUMN|ACCEPT|CLEAR|TTITLE|BTITLE|DELIMITER|SET\s+(SERVEROUTPUT|DEFINE|ECHO|FEEDBACK|VERIFY|HEADING|PAGESIZE|LINESIZE|TIMING|SCAN|SQLBLANKLINES|TERMOUT|TRIMSPOOL))\b/i.test(rest) &&
          !rest.endsWith(","))
      ) {
        if (/^DELIMITER\b/i.test(rest)) marks.add("DELIMITER");
        i = eol(i);
        continue;
      }
    }
    if (terminator && c === terminator && depth === 0) {
      push("t", c, line);
      i++;
      continue;
    }
    if (c === "-" && src[i + 1] === "-") {
      const end = eol(i);
      const set = /^--#SET\s+TERMINATOR\s+(\S)/i.exec(src.slice(i, Math.min(end, i + 80)));
      if (set) {
        terminator = set[1] === ";" ? "" : (set[1] as string);
        marks.add("DB2");
      }
      i = end;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      let level = 1;
      let j = i + 2;
      while (j < n && level > 0) {
        if (src[j] === "*" && src[j + 1] === "/") {
          level--;
          j += 2;
        } else if (nests && src[j] === "/" && src[j + 1] === "*") {
          level++;
          j += 2;
        } else j++;
      }
      if (level > 0) bad(line, "comment is never closed; the rest of the file was not read");
      count(i, j);
      i = j;
      continue;
    }
    // Strings, including N'', E'', X'', B'' and Oracle q'[...]'.
    const prefix = sticky(/(?:[nN]?[qQ]'|[nNeExXbB]?')/y);
    if (prefix) {
      const at = line;
      let v: string | null = null;
      let end = n;
      if (/q'$/i.test(prefix) && prefix.length > 1) {
        const open = src[i + prefix.length] ?? "";
        const close = ({ "[": "]", "{": "}", "(": ")", "<": ">" } as Record<string, string>)[open] ?? open;
        const j = src.indexOf(`${close}'`, i + prefix.length + 1);
        if (j !== -1) {
          v = src.slice(i + prefix.length + 1, j);
          end = j + 2;
        }
      } else {
        const d = delimited(i + prefix.length, "'", dialect === "mysql" || /^e/i.test(prefix));
        if (d) ({ v, end } = d);
      }
      if (v === null) bad(at, "string is never closed; the rest of the file was not read");
      push("s", v ?? "", at);
      count(i, end);
      i = end;
      continue;
    }
    if (c === '"' || c === "`" || (c === "[" && dialect !== "postgres" && dialect !== "oracle" && src[i + 1] !== "]" && !/^\[\s*\d*\s*\]/.test(src.slice(i, i + 24)))) {
      const at = line;
      const d = delimited(i + 1, c === "[" ? "]" : c, false);
      if (!d) bad(at, "quoted name is never closed; the rest of the file was not read");
      if (c === "`") marks.add("BACKTICK");
      if (c === "[") marks.add("BRACKET");
      push("q", d?.v ?? "", at);
      count(i, d?.end ?? n);
      i = d?.end ?? n;
      continue;
    }
    if (c === "$") {
      const tag = sticky(/\$(?:[A-Za-z_]\w*)?\$/y);
      if (tag) {
        const at = line;
        const j = src.indexOf(tag, i + tag.length);
        if (j === -1) bad(at, "dollar-quoted text is never closed; the rest of the file was not read");
        marks.add("DOLLAR");
        push("s", j === -1 ? "" : src.slice(i + tag.length, j), at);
        const end = j === -1 ? n : j + tag.length;
        count(i, end);
        i = end;
        continue;
      }
    }
    const word = sticky(/[\p{L}_#][\p{L}\p{M}\p{N}_$#]*/uy);
    if (word) {
      push("w", word, line);
      i += word.length;
      continue;
    }
    const variable = sticky(/@@?[\p{L}\p{N}_$#]+/uy);
    if (variable && dialect !== "oracle") {
      push("v", variable, line);
      i += variable.length;
      continue;
    }
    if (c === ":" && /[A-Za-z]/.test(src[i + 1] ?? "") && /^:(new|old)\b/i.test(src.slice(i, i + 5))) {
      i++; // :NEW and :OLD read as the words NEW and OLD
      marks.add("BINDROW");
      continue;
    }
    const num = sticky(/\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y);
    if (num) {
      push("n", num, line);
      i += num.length;
      continue;
    }
    const punct = sticky(/:=|::|\|\||<>|<=|>=|!=|=>|<<|>>|\.\./y) || c;
    // pg_dump: the lines after COPY ... FROM stdin; up to \. are data, not SQL.
    if (punct === ";" && depth === 0) {
      let k = out.length;
      while (k > 0 && out[k - 1]?.u !== ";" && out[k - 1]?.k !== "t" && out[k - 1]?.k !== "d") k--;
      if (out[k]?.u === "COPY" && out.some((t, x) => x > k && t.u === "STDIN" && out[x - 1]?.u === "FROM")) {
        const done = /^\\\.[ \t\r]*$/gm;
        done.lastIndex = eol(i);
        if (done.exec(src)) {
          push("p", punct, line); // the statement still ends here, so the next one is not read as this COPY
          count(i, done.lastIndex);
          i = done.lastIndex;
          continue;
        }
      }
    }
    if (punct === "(") depth++;
    if (punct === ")" && depth > 0) depth--;
    push("p", punct, line);
    i += punct.length;
  }
  return out;
}

// Markers are counted once each, over tokens, so comments and strings cannot vote.
const MARKERS = new Map<string, Dialect>(
  (
    [
      ["oracle", "VARCHAR2 PACKAGE PLS_INTEGER ROWTYPE NOCOPY NVL SYSDATE DBMS_OUTPUT DBMS_SQL"],
      ["tsql", "NVARCHAR NOCOUNT PROC SP_EXECUTESQL DATETIME2 GETDATE NOLOCK UNIQUEIDENTIFIER"],
      ["postgres", "PLPGSQL SERIAL BIGSERIAL TIMESTAMPTZ PERFORM"],
      ["db2", "DB2SQL SYSIBM SYSPROC CCSID"],
    ] as [Dialect, string][]
  ).flatMap(([d, list]) => list.split(" ").map((w): [string, Dialect] => [w, d])),
);

function dialectOf(toks: Tok[], marks: Set<string>, file: string): Dialect {
  for (const [re, d] of BY_EXTENSION) if (re.test(file)) return d;
  if (marks.has("BACKTICK") || marks.has("DELIMITER")) return "mysql";
  const seen = new Map<string, Dialect>();
  const mark = (key: string, d: Dialect): void => void seen.set(key, d);
  if (marks.has("BINDROW")) mark(":new", "oracle");
  if (marks.has("BRACKET")) mark("[]", "tsql");
  if (marks.has("DB2")) mark("terminator", "db2"), mark("terminator2", "db2");
  if (marks.has("DOLLAR")) mark("$$", "postgres");
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i] as Tok;
    const next = toks[i + 1];
    const word = t.k === "w" ? MARKERS.get(t.u) : undefined;
    if (word) mark(t.u, word);
    else if (t.k === "v") mark("@var", "tsql");
    else if (t.k === "t" && t.v === "GO") mark("GO", "tsql");
    else if (t.k === "t" && t.v === "/") mark("slash", "oracle");
    else if (t.u === "::") mark("::", "postgres");
    else if (t.u === "%" && (next?.u === "TYPE" || next?.u === "ROWTYPE")) mark("%type", "oracle");
    else if (t.u === "OR" && next?.u === "ALTER") mark("or alter", "tsql");
    else if (t.u === "EXECUTE" && next?.u === "IMMEDIATE") mark("immediate", "oracle");
    else if (t.u === "LANGUAGE" && next?.u === "SQL") mark("language sql", "db2");
    else if (t.u === "NUMBER" && next?.u === "(") mark("number", "oracle");
    else if (t.u === "EXCEPTION" && next?.u === "WHEN") mark("exception", "oracle");
  }
  // PL/pgSQL shares many words with PL/SQL, so dollar quoting settles it.
  if (marks.has("DOLLAR") || seen.has("PLPGSQL")) return "postgres";
  const score = new Map<Dialect, number>();
  for (const d of seen.values()) score.set(d, (score.get(d) ?? 0) + 1);
  const [first, second] = [...score].sort((a, b) => b[1] - a[1]);
  if (!first || (second && second[1] === first[1])) return "unknown";
  return first[0];
}

// ---------------------------------------------------------------- walker

function fold(t: Tok, dialect: Dialect): string {
  if (t.k !== "q") return t.v.toUpperCase();
  if (dialect === "tsql" || (dialect === "postgres" && t.v === t.v.toLowerCase())) return t.v.toUpperCase();
  return /[.#]/.test(t.v) ? `"${t.v}"` : t.v;
}

function walk(st: State, toks: Tok[], file: string, dialect: Dialect, ctx: { owner: string; certain: boolean; nested: number; frame?: Frame }): void {
  const top = !ctx.owner;
  const frames: Frame[] = ctx.frame ? [ctx.frame] : [];
  const blocks: ("b" | "c")[] = [];
  const parens: { derived: boolean; cte: boolean; raised: Query | null }[] = [];
  const ctes = new Set<string>();
  let q: Query | null = null;
  const noRows = new Map<string, string>();

  // Matching parentheses, found once.
  const close = new Int32Array(toks.length).fill(-1);
  const open: number[] = [];
  for (let i = 0; i < toks.length; i++) {
    const u = (toks[i] as Tok).u;
    if (u === "(") open.push(i);
    else if (u === ")") {
      const o = open.pop();
      if (o !== undefined) close[o] = i;
    }
  }

  const at = (i: number): Tok => toks[i] ?? { k: "t", v: "", u: "", line: toks[toks.length - 1]?.line ?? 1 };
  const U = (i: number): string => at(i).u;
  const after = (i: number): number => ((close[i] ?? -1) >= 0 ? (close[i] as number) + 1 : i + 1);
  const unread = (line: number, why: string): void => void st.facts.unread.push({ file, line, why });
  const frame = (): Frame | undefined => frames[frames.length - 1];
  const rows = (): Map<string, string> => frame()?.rows ?? noRows;
  const owner = (): string => {
    const f = frame();
    if (f) return f.id;
    if (ctx.owner) return ctx.owner;
    if (!st.units.has(file)) st.units.set(file, { id: file, kind: "script", name: file, file, line: 1 });
    return file;
  };
  const link = (from: string, to: string, kind: EstateLink["kind"], line: number, certain = ctx.certain): void =>
    void st.links.push({ from, to, kind, file, line, certain });
  const unit = (id: string, kind: string, name: string, line: number, replace = false): void => {
    if (replace || !st.units.has(id)) st.units.set(id, { id, kind, name, file, line });
  };

  const readName = (i: number): Name | null => {
    const first = toks[i];
    if (!first || (first.k !== "w" && first.k !== "q")) return null;
    const parts = [fold(first, dialect)];
    let text = first.v;
    let j = i + 1;
    while (U(j) === "." || U(j) === "..") {
      const t = at(j + 1);
      if (t.k !== "w" && t.k !== "q") break;
      parts.push(fold(t, dialect));
      text += `.${t.v}`;
      j += 2;
    }
    if (dialect === "oracle" && U(j) === "@" && at(j + 1).k === "w") {
      parts[parts.length - 1] += `@${U(j + 1)}`;
      text += `@${at(j + 1).v}`;
      j += 2;
    }
    return { id: parts.join("."), parts, text, end: j, line: first.line };
  };
  const isTemp = (nm: Name): boolean => (nm.parts[nm.parts.length - 1] as string).startsWith("#");
  const local = (nm: Name): boolean => isTemp(nm) || (nm.parts.length === 1 && ctes.has(nm.id)) || nm.id === "DUAL" || nm.id === "SYSIBM.SYSDUMMY1";

  const endQuery = (): void => {
    q = null;
  };
  const newQuery = (verb: string, parent: Query | null): Query => {
    q = { verb, depth: parens.length, parent, tables: [], alias: new Map(), state: "", expect: "", write: null, opaque: false };
    return q;
  };
  const reset = (): void => {
    frames.length = ctx.frame ? 1 : 0;
    blocks.length = 0;
    parens.length = 0;
    ctes.clear();
    endQuery();
  };

  // Reads "[AS] alias" at i for a table already recorded; returns the next index.
  const takeAlias = (i: number, query: Query, table: string | null): number => {
    let j = U(i) === "AS" ? i + 1 : i;
    const t = at(j);
    if (t.k === "q" || (t.k === "w" && !NOT_ALIAS.has(t.u))) {
      query.alias.set(fold(t, dialect), table);
      j++;
    }
    return j;
  };

  // A table named in a FROM, JOIN or USING position.
  const source = (i: number, query: Query): number => {
    let j = i;
    while (U(j) === "ONLY" || U(j) === "LATERAL") j++;
    const nm = readName(j);
    query.expect = "";
    if (!nm) return at(j).k === "v" ? takeAlias(j + 1, query, null) : j;
    if (NOT_ALIAS.has(U(j))) return j;
    if (U(nm.end) === "(") {
      if (/^(OPENQUERY|OPENROWSET|OPENDATASOURCE)$/.test(nm.id)) unread(nm.line, `${nm.id} reaches another server; its query was not read`);
      else if (nm.id !== "TABLE") st.calls.push({ parts: nm.parts, sure: false, from: owner(), pkg: frame()?.pkg ?? "", file, line: nm.line, certain: ctx.certain });
      query.opaque = true;
      return takeAlias(after(nm.end), query, null);
    }
    const row = nm.parts.length === 1 ? rows().get(nm.id) : undefined;
    const table = row ?? (local(nm) ? null : nm.id);
    if (table) {
      query.tables.push(table);
      link(owner(), table, "reads", nm.line);
      query.alias.set(nm.parts[nm.parts.length - 1] as string, table);
    } else if (nm.id !== "DUAL" && nm.id !== "SYSIBM.SYSDUMMY1") {
      query.alias.set(nm.id, null);
      query.opaque = true;
    }
    return takeAlias(nm.end, query, table);
  };

  const columnList = (i: number): { cols: { name: string; line: number }[]; end: number } => {
    const cols: { name: string; line: number }[] = [];
    const end = after(i);
    for (let j = i + 1; j < end - 1; j++) {
      const nm = readName(j);
      if (nm) {
        cols.push({ name: nm.parts[nm.parts.length - 1] as string, line: nm.line });
        j = nm.end - 1;
      }
    }
    return { cols, end };
  };

  // The object of INSERT, UPDATE, DELETE, MERGE, TRUNCATE or SELECT INTO.
  const target = (i: number, query: Query): number => {
    let j = i;
    if (U(j) === "TOP") j = after(j + 1);
    while (U(j) === "ONLY" || U(j) === "TABLE") j++;
    query.expect = "";
    const nm = readName(j);
    if (!nm) return j; // table variable
    const write: WriteRef = { q: query, target: nm, cols: [], from: owner(), file, certain: ctx.certain };
    st.writes.push(write);
    query.write = write;
    if (!local(nm)) query.alias.set(nm.parts[nm.parts.length - 1] as string, nm.id);
    let k = takeAlias(nm.end, query, local(nm) ? null : nm.id);
    if ((query.verb === "INSERT" || query.verb === "MERGE") && U(k) === "(" && U(k + 1) !== "SELECT" && U(k + 1) !== "WITH") {
      const list = columnList(k);
      for (const c of list.cols) write.cols.push(c);
      k = list.end;
    }
    return k;
  };

  // Dynamic SQL: read the literal parts, mark everything from them uncertain.
  const dynamic = (i: number, line: number): number => {
    let text = "";
    let built = false;
    let literal = false;
    let depth = 0;
    let j = i;
    for (; j < toks.length; j++) {
      const t = at(j);
      if (t.k === "t" || (depth === 0 && (t.u === ";" || t.u === "," || t.u === "INTO" || t.u === "USING" || t.u === "END"))) break;
      if (t.u === "(") depth++;
      else if (t.u === ")") {
        if (depth === 0) break;
        depth--;
      } else if (t.k === "s") {
        text += t.v;
        literal = true;
      } else if (t.u !== "+" && t.u !== "|" && t.u !== "||") {
        text += " __DYN__ ";
        built = true;
        if (dialect === "tsql" && at(j + 1).u !== "+" && t.k === "v") {
          j++;
          break;
        }
      }
    }
    if (built || !literal) unread(line, "dynamic SQL built at run time; only its literal text could be read");
    if (literal && ctx.nested < 3) {
      const inner = lex(text, dialect, line, () => {});
      for (const t of inner) t.line = line;
      walk(st, inner, file, dialect, { owner: owner(), certain: false, nested: ctx.nested + 1 });
    }
    return j;
  };

  const skipStatement = (i: number): number => {
    let j = i + 1;
    let depth = 0;
    for (; j < toks.length; j++) {
      const t = at(j);
      if (t.k === "t" || t.u === ";") break;
      if (t.u === "(") depth++;
      else if (t.u === ")") depth--;
      if (t.line === at(j - 1).line) continue;
      if (t.u === "CREATE" || t.u === "GRANT") break;
      if (dialect === "tsql" && depth <= 0 && t.k === "w" && TSQL_VERBS.has(t.u) && !CLAUSE_LEAD.has(U(j - 1))) break;
    }
    return j;
  };

  const tableDefinition = (nm: Name, i: number): number => {
    const end = after(i);
    let start = i + 1;
    let columns = st.columns.get(nm.id);
    if (!columns) st.columns.set(nm.id, (columns = new Set()));
    for (let j = i + 1; j < end; j++) {
      if (U(j) === "(") {
        j = after(j) - 1;
        continue;
      }
      if (U(j) !== "," && j !== end - 1) continue;
      column(nm, columns, start, j);
      start = j + 1;
    }
    return end;
  };
  const column = (table: Name, columns: Set<string>, i: number, end: number): void => {
    if (/^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|KEY|INDEX|PERIOD|LIKE|EXCLUDE|SUPPLEMENTAL)$/.test(U(i))) return;
    // MySQL index and table-comment clauses share the comma list with columns.
    // KEY and INDEX are optional in MySQL: a name and then "(" is an index too, unless the word between is a column type
    if (/^(FULLTEXT|SPATIAL)$/.test(U(i)) && (/^(KEY|INDEX|\()$/.test(U(i + 1)) || (U(i + 2) === "(" && !COLUMN_TYPE.test(U(i + 1)) && !/^(GEOMETRY|GEOGRAPHY)$/.test(U(i + 1))))) return;
    if (U(i) === "COMMENT" && at(i + 1).k === "s") return;
    const t = at(i);
    if (i >= end || (t.k !== "w" && t.k !== "q")) return;
    let type = "";
    for (let j = i + 1; j < end; j++) {
      const u = U(j);
      if (u === "AS" && !type) {
        type = "computed";
        break;
      }
      if (/^(NOT|NULL|DEFAULT|CONSTRAINT|PRIMARY|REFERENCES|UNIQUE|CHECK|IDENTITY|GENERATED|COLLATE|ENCRYPT|SPARSE|WITH|FOR)$/.test(u)) break;
      const v = at(j).v;
      const tight = !type || /^[(),.%]$/.test(v) || type.endsWith("(") || type.endsWith(".") || type.endsWith("%");
      type += tight ? v : ` ${v}`;
    }
    const name = fold(t, dialect);
    columns.add(name);
    st.facts.fields.push({ unit: table.id, name, type, offset: null, bytes: null, file, line: t.line });
  };

  const newFrame = (id: string, ends: Frame["ends"], pkg = "", table = "", r: Map<string, string> = noRows): Frame => {
    const f: Frame = { id, base: blocks.length, began: false, ends, pkg, table, rows: r };
    frames.push(f);
    return f;
  };
  const bodyEnds = (): Frame["ends"] => (dialect === "tsql" ? "batch" : dialect === "db2" ? "stmt" : "block");

  // Scans a Postgres statement for its quoted body and language.
  const quotedBody = (i: number): { body: Tok | null; language: string; end: number; atomic: number } => {
    let body: Tok | null = null;
    let language = "";
    let j = i;
    for (; j < toks.length; j++) {
      const t = at(j);
      if (t.k === "t" || t.u === ";") break;
      if (t.u === "BEGIN" && U(j + 1) === "ATOMIC") return { body: null, language, end: j, atomic: j };
      if (t.u === "(") j = after(j) - 1;
      else if (t.u === "AS" && at(j + 1).k === "s") body = at(++j);
      else if (t.u === "LANGUAGE") language = at(++j).v.toUpperCase();
    }
    return { body, language, end: j, atomic: -1 };
  };

  const trigger = (nm: Name, i: number): number => {
    const id = `trigger:${nm.id}`;
    unit(id, "trigger", nm.text, nm.line, true);
    const events: { what: string; line: number }[] = [];
    const refs = new Map<string, string>();
    let timing = "";
    let table: Name | null = null;
    let j = i;
    const stop = /^(AS|BEGIN|DECLARE|CALL|COMPOUND|EXECUTE|WHEN)$/;
    for (; j < toks.length; j++) {
      const t = at(j);
      const u = t.u;
      if (t.k === "t" || u === ";" || stop.test(u)) {
        if (u === "AS" && (U(j - 1) === "NEW" || U(j - 1) === "OLD")) continue;
        break;
      }
      if (u === "ON" && !table) {
        const nx = U(j + 1);
        if (nx === "DATABASE" || nx === "SCHEMA" || nx === "ALL") {
          unread(t.line, `trigger ${nm.text} is on the ${nx.toLowerCase()}, not a table; its body was not tied to a table change`);
          continue;
        }
        table = readName(nx === "NESTED" ? j + 2 : j + 1);
        if (table) j = table.end - 1;
      } else if (u === "BEFORE" || u === "AFTER" || (u === "FOR" && dialect === "tsql" && !timing)) timing = u === "BEFORE" ? "before" : "after";
      else if (u === "INSTEAD") timing = "instead-of";
      else if (u === "INSERT" || u === "UPDATE" || u === "DELETE" || u === "TRUNCATE") {
        if (u === "UPDATE" && U(j + 1) === "OF") {
          const cols: string[] = [];
          let k = j + 2;
          for (let c = readName(k); c; c = U(k) === "," ? readName(++k) : null) {
            cols.push(c.id);
            k = c.end;
          }
          events.push({ what: `update(${cols.join(",")})`, line: t.line });
          j = k - 1;
        } else events.push({ what: u.toLowerCase(), line: t.line });
      } else if (u === "NEW" || u === "OLD") {
        let k = j + 1;
        while (U(k) === "AS" || U(k) === "ROW" || U(k) === "TABLE") k++;
        const a = at(k);
        if (k > j + 1 && (a.k === "w" || a.k === "q")) {
          refs.set(fold(a, dialect), "");
          j = k;
        }
      }
    }
    const tid = table?.id ?? "";
    for (const k of ["NEW", "OLD", ...(dialect === "tsql" ? ["INSERTED", "DELETED"] : [])]) refs.set(k, "");
    if (tid) for (const k of refs.keys()) refs.set(k, tid);
    else refs.clear();
    if (tid) {
      if (events.length === 0) unread(nm.line, `trigger ${nm.text}: the table change that runs it was not recognised`);
      for (const e of events) {
        const change = `${tid}#${timing || "after"}-${e.what}`;
        unit(change, "table-change", `${(timing || "after").replace("-", " ")} ${e.what} on ${tid}`, e.line);
        link(tid, change, "runs", e.line);
        link(change, id, "runs", e.line);
      }
    }
    if (dialect === "postgres") {
      const end = quotedBody(j).end;
      for (let k = j; k < end; k++) {
        if (U(k) === "EXECUTE" && (U(k + 1) === "FUNCTION" || U(k + 1) === "PROCEDURE")) {
          const f = readName(k + 2);
          if (f) link(id, f.id, "runs", f.line);
        }
      }
      return end;
    }
    const f = newFrame(id, U(j) === "COMPOUND" ? "container" : bodyEnds(), "", tid, refs);
    if (U(j) === "COMPOUND") return j + 2;
    if (U(j) === "CALL" || dialect === "db2") f.ends = "stmt";
    return U(j) === "AS" ? j + 1 : j;
  };

  const create = (i: number): number => {
    let j = i + 1;
    let materialized = false;
    let temporary = false;
    while (/^(OR|REPLACE|ALTER|EDITIONABLE|NONEDITIONABLE|EDITIONING|FORCE|NOFORCE|GLOBAL|LOCAL|TEMPORARY|TEMP|UNLOGGED|MATERIALIZED|PUBLIC|RECURSIVE|CONSTRAINT|SECURE|EXTERNAL|UNIQUE|CLUSTERED|NONCLUSTERED|BITMAP|NO|FEDERATED)$/.test(U(j))) {
      if (U(j) === "MATERIALIZED") materialized = true;
      if (U(j) === "TEMPORARY" || U(j) === "TEMP") temporary = true;
      j++;
    }
    const type = U(j);
    if (SILENT_OBJECTS.has(type) && !(type === "TYPE" && U(j + 1) === "BODY")) return skipStatement(j);
    const body = U(j + 1) === "BODY";
    if (body) j++;
    j++;
    if (U(j) === "IF") while (/^(IF|NOT|EXISTS)$/.test(U(j))) j++;
    const nm = readName(j);
    if (!nm) {
      unread(at(i).line, `CREATE ${type || "statement"} without a readable name`);
      return skipStatement(i);
    }
    if (U(nm.end) === "WRAPPED") {
      unread(nm.line, `${nm.text} is wrapped (obfuscated) source`);
      unit(nm.id, type === "PROC" ? "procedure" : type.toLowerCase(), nm.text, nm.line);
      let k = nm.end;
      while (k < toks.length && at(k).k !== "t") k++;
      return k;
    }
    j = nm.end;
    const kind = type === "PROC" ? "procedure" : type.toLowerCase();
    const routine = type === "PROCEDURE" || type === "PROC" || type === "FUNCTION";
    if (routine || type === "PACKAGE" || type === "TRIGGER" || type === "VIEW") reset();
    if (type === "TABLE") {
      if (temporary || isTemp(nm)) return U(j) === "(" ? after(j) : j;
      unit(nm.id, "table", nm.text, nm.line, true);
      if (U(j) === "(") {
        st.listed.add(nm.id);
        return tableDefinition(nm, j);
      }
      while (j < toks.length && at(j).k !== "t" && U(j) !== ";" && U(j) !== "AS") j++;
      if (U(j) === "AS") newFrame(nm.id, "stmt");
      return U(j) === "AS" ? j + 1 : j;
    }
    if (type === "VIEW") {
      unit(nm.id, materialized ? "materialized-view" : "view", nm.text, nm.line, true);
      if (U(j) === "(") j = after(j);
      while (j < toks.length && at(j).k !== "t" && U(j) !== ";" && U(j) !== "AS") j = U(j) === "(" ? after(j) : j + 1;
      newFrame(nm.id, "stmt");
      return U(j) === "AS" ? j + 1 : j;
    }
    if (type === "SYNONYM" || type === "ALIAS" || type === "NICKNAME") {
      unit(nm.id, "synonym", nm.text, nm.line, true);
      const to = U(j) === "FOR" ? readName(j + 1) : null;
      if (!to) unread(nm.line, `synonym ${nm.text} has no readable target`);
      else link(nm.id, to.id, "includes", to.line);
      return to?.end ?? j;
    }
    if (dialect === "unknown" && (routine || type === "TRIGGER" || type === "PACKAGE")) {
      unread(nm.line, `dialect could not be told; ${kind} ${nm.text} was not read`);
      unit(nm.id, kind, nm.text, nm.line);
      let k = j;
      while (k < toks.length && at(k).k !== "t" && !(U(k) === "CREATE" && at(k).line !== at(k - 1).line)) k++;
      return k;
    }
    if (type === "TRIGGER") return trigger(nm, j);
    if (type === "PACKAGE") {
      unit(nm.id, "package", nm.text, nm.line, body);
      const f = newFrame(nm.id, "container", nm.id);
      f.began = body; // a body declares definitions, a specification only declarations
      while (j < toks.length && U(j) !== "IS" && U(j) !== "AS" && at(j).k !== "t") j++;
      return j + 1;
    }
    if (routine) {
      unit(nm.id, kind, nm.text, nm.line, true);
      if (U(j) === "(") j = after(j);
      if (dialect === "postgres") {
        const qb = quotedBody(j);
        if (qb.atomic >= 0) {
          newFrame(nm.id, "block");
          return qb.atomic;
        }
        if (!qb.body || (qb.language && qb.language !== "PLPGSQL" && qb.language !== "SQL")) {
          unread(nm.line, qb.body ? `${nm.text} is written in ${qb.language}; its body was not read` : `${nm.text} has no SQL body here`);
        } else if (ctx.nested < 3) {
          const inner = lex(qb.body.v, dialect, qb.body.line, unread);
          const f: Frame = { id: nm.id, base: 0, began: false, ends: "batch", pkg: "", table: "", rows: noRows };
          walk(st, inner, file, dialect, { owner: nm.id, certain: ctx.certain, nested: ctx.nested + 1, frame: f });
        }
        return qb.end;
      }
      let k = j;
      while (k < toks.length && !/^(;|AS|IS|BEGIN|EXTERNAL|LANGUAGE)$/.test(U(k)) && at(k).k !== "t") k++;
      if (U(k + 1) === "LANGUAGE" || U(k + 1) === "EXTERNAL") k++;
      if ((U(k) === "EXTERNAL" && U(k + 1) === "NAME") || (U(k) === "LANGUAGE" && U(k + 1) !== "SQL")) {
        unread(nm.line, `${nm.text} is implemented outside SQL`);
        return skipStatement(k);
      }
      newFrame(nm.id, bodyEnds());
      return j;
    }
    unread(at(i).line, `CREATE ${type}${body ? " BODY" : ""} is not read`);
    let k = j;
    while (k < toks.length && at(k).k !== "t" && !(U(k) === "CREATE" && at(k).line !== at(k - 1).line)) k++;
    return k;
  };

  // PROCEDURE or FUNCTION inside a package or another routine's declarations.
  const member = (i: number): number => {
    const nm = readName(i + 1);
    const f = frame() as Frame;
    if (!nm) return i + 1;
    const pkg = f.pkg;
    const id = pkg ? `${pkg}.${nm.id}` : `${f.id}.${nm.id}`;
    let j = U(nm.end) === "(" ? after(nm.end) : nm.end;
    while (j < toks.length && U(j) !== ";" && U(j) !== "IS" && U(j) !== "AS" && at(j).k !== "t") j++;
    const defined = (U(j) === "IS" || U(j) === "AS") && U(j + 1) !== "LANGUAGE" && U(j + 1) !== "EXTERNAL";
    unit(id, U(i).toLowerCase(), pkg ? `${pkg}.${nm.text}` : nm.text, nm.line, defined);
    if (!defined) return skipStatement(j - 1);
    newFrame(id, "block", pkg);
    return j + 1;
  };

  const statementStart = (i: number): boolean => {
    const p = toks[i - 1];
    return !p || p.k === "t" || p.k === "d" || p.u === ";";
  };
  // PL/SQL "name;" or "name(...);" is a procedure call.
  const bareCall = (i: number, nm: Name): boolean => {
    if (dialect !== "oracle" || q || NOT_CALL.has(U(i)) || /\.(DELETE|EXTEND|TRIM)$/.test(nm.id)) return false;
    if (!(statementStart(i) || /^(BEGIN|THEN|ELSE|LOOP|>>)$/.test(U(i - 1)))) return false;
    return U(U(nm.end) === "(" ? after(nm.end) : nm.end) === ";" && blocks.includes("b");
  };

  // OPEN, CLOSE, DEALLOCATE and FETCH name a cursor: its FROM is never a table source.
  // Returns i when the word is something else (a column called open, a FETCH FIRST n ROWS clause).
  const cursorStatement = (i: number): number => {
    const verb = U(i);
    let j = i + 1;
    if (verb === "FETCH") {
      if (/^(SELECT|DISTINCT|,|\.)$/.test(U(i - 1))) return i;
      while (/^(NEXT|PRIOR|FIRST|LAST|FORWARD|BACKWARD|ALL|ABSOLUTE|RELATIVE)$/.test(U(j))) {
        j++;
        if (/^(ABSOLUTE|RELATIVE)$/.test(U(j - 1))) {
          if (U(j) === "-") j++;
          if (at(j).k === "n" || at(j).k === "v") j++;
        }
      }
      if (U(j) === "FROM" || U(j) === "IN") j++;
      else if (U(j + 1) !== "INTO" && U(j + 1) !== "BULK") return i;
    } else {
      const fresh = statementStart(i) || /^(BEGIN|THEN|ELSE|LOOP)$/.test(U(i - 1)) ||
        (at(i).line !== at(i - 1).line && !/^(SELECT|DISTINCT|WHERE|ON|BY|AND|OR|WHEN|CASE|,|\.|=|\+|-|\*|\/)$/.test(U(i - 1)));
      if (parens.length > 0 || !fresh) return i;
    }
    if (U(j) === "GLOBAL") j++;
    const nm = readName(j);
    if (nm ? NOT_COLUMN.has(U(j)) : at(j).k !== "v") return i;
    if (parens.length === 0) endQuery();
    return nm ? nm.end : j + 1;
  };

  for (let i = 0; i < toks.length; ) {
    const t = at(i);
    const u = t.u;

    if (t.k === "t") {
      reset();
      i++;
      continue;
    }
    if (t.k === "d") {
      if (u === "INCLUDE") link(file, t.v, "includes", t.line);
      if (u === "INCLUDE" && !st.units.has(file)) st.units.set(file, { id: file, kind: "script", name: file, file, line: 1 });
      i++;
      continue;
    }
    if (t.k === "p") {
      if (u === "(") {
        const query = q as Query | null;
        const expecting = query?.expect === "reads" && query.depth === parens.length;
        const derived = expecting && (U(i + 1) === "SELECT" || U(i + 1) === "WITH");
        // "AS (", "AS MATERIALIZED (" or "AS NOT MATERIALIZED (".
        const as = U(i - 1) === "MATERIALIZED" ? (U(i - 2) === "NOT" ? i - 3 : i - 2) : i - 1;
        const cte = U(as) === "AS" && ctes.size > 0 && U(as - 2) !== "CAST";
        parens.push({ derived, cte, raised: expecting && !derived ? query : null });
        if (expecting && !derived) query.depth = parens.length;
        if (derived) query.opaque = true;
        if (query?.expect === "writes" && query.depth === parens.length - 1) {
          // An inline view as the target cannot be attributed to one table.
          unread(t.line, `${query.verb} into a subquery; the table written was not worked out`);
          query.expect = "";
        }
      } else if (u === ")") {
        const p = parens.pop();
        if (p?.raised) p.raised.depth = parens.length;
        while (q && (q as Query).depth > parens.length) {
          const child = q as Query;
          if (child.parent && child.parent.depth <= parens.length) q = child.parent;
          else if (child.parent) child.depth = parens.length;
          else q = null;
        }
        if (p?.derived && q) {
          (q as Query).expect = "";
          i = takeAlias(i + 1, q, null);
          continue;
        }
        if (p?.cte && U(i + 1) === ",") {
          const nm = readName(i + 2);
          if (nm) ctes.add(nm.id);
        }
      } else if (u === ";") {
        if (parens.length === 0) {
          endQuery();
          ctes.clear();
          const f = frame();
          if (f && f !== ctx.frame && f.ends === "stmt" && blocks.length === f.base) frames.pop();
        }
      } else if (u === "," && q && (q as Query).state === "from" && (q as Query).depth === parens.length) (q as Query).expect = "reads";
      i++;
      continue;
    }

    const query = q as Query | null;
    const here = query !== null && query.depth === parens.length;

    if (query && here && query.expect === "reads" && (t.k !== "w" || !/^(SELECT|WITH)$/.test(u))) {
      const next = source(i, query);
      if (next > i) {
        i = next;
        continue;
      }
    }
    if (query && here && query.expect === "writes") {
      const next = target(i, query);
      if (next > i) {
        i = next;
        continue;
      }
    }

    if (t.k === "w") {
      const f = frame();
      if (top && statementStart(i) && blocks.length === 0 && !f && parens.length === 0 && !KNOWN.has(u) && U(i + 1) !== ":") {
        unread(t.line, `statement starting ${u.slice(0, 40)} was not recognised`);
        i = skipStatement(i);
        continue;
      }
      switch (u) {
        case "CREATE":
          endQuery();
          i = create(i);
          continue;
        case "ALTER": {
          if (dialect === "tsql" && /^(PROC|PROCEDURE|FUNCTION|TRIGGER|VIEW)$/.test(U(i + 1))) {
            i = create(i);
            continue;
          }
          if (U(i + 1) === "TABLE") {
            const nm = readName(i + 2);
            if (nm && U(nm.end) === "ADD" && !isTemp(nm)) {
              let columns = st.columns.get(nm.id);
              if (!columns) st.columns.set(nm.id, (columns = new Set()));
              const stop = skipStatement(i);
              // One column or (list) after each ADD or comma, until another verb.
              for (let j = nm.end + 1; j < stop; j++) {
                if (U(j) === "COLUMN") j++;
                let k = j;
                if (U(j) === "(") k = tableDefinition(nm, j);
                else {
                  while (k < stop && U(k) !== ",") k = U(k) === "(" ? after(k) : k + 1;
                  column(nm, columns, j, k);
                }
                if (U(k) !== ",") break;
                if (U(k + 1) === "ADD") k++;
                else if (U(k + 2) === "=" || /^(DEFAULT|CHARACTER|COLLATE|CONVERT|ORDER|DROP|ALTER|SET)$/.test(U(k + 1))) break;
                else if (ACTION_OR_COLUMN.test(U(k + 1)) && !(COLUMN_TYPE.test(U(k + 2)) && (k + 3 >= stop || AFTER_TYPE.test(U(k + 3))))) {
                  // These words also name columns. Without a type after it, it is taken as an action, and said so.
                  if (!(U(k + 1) === "OWNER" && U(k + 2) === "TO")) unread(at(k + 1).line, `${U(k + 1)} after an added column was read as another action, so the rest of this ALTER TABLE was not read`);
                  break;
                }
                j = k;
              }
            }
          }
          if (statementStart(i) || U(i + 1) === "TABLE") {
            i = skipStatement(i);
            continue;
          }
          break;
        }
        case "GRANT":
        case "REVOKE":
        case "DENY":
        case "COMMENT":
        case "DROP":
          if (statementStart(i) && (u !== "COMMENT" || U(i + 1) === "ON")) {
            endQuery();
            i = skipStatement(i);
            continue;
          }
          break;
        case "PROCEDURE":
        case "FUNCTION":
          if (f && dialect === "oracle" && U(i - 1) !== "END" && at(i + 1).k !== "p") {
            i = member(i);
            continue;
          }
          break;
        case "BEGIN":
          endQuery();
          if (!/^(TRAN|TRANSACTION|DISTRIBUTED|CONVERSATION|DIALOG|WORK)$/.test(U(i + 1)) && U(i + 1) !== ";") {
            if (f && blocks.length === f.base && f.ends !== "container") f.began = true;
            blocks.push("b");
          }
          i++;
          continue;
        case "CASE":
          blocks.push("c");
          i++;
          continue;
        case "END": {
          const next = U(i + 1);
          if (/^(IF|LOOP|WHILE|REPEAT|FOR|CONVERSATION)$/.test(next)) {
            endQuery();
            i += 2;
            continue;
          }
          const closed = blocks.pop();
          if (closed !== "c") {
            endQuery();
            if (f && f !== ctx.frame && blocks.length === f.base) {
              // A package or compound trigger ends at an END that closes no block, or at its init block.
              const done = f.ends === "container" ? closed === undefined || f.began : closed === "b" && f.began && f.ends !== "batch";
              if (done) frames.pop();
            }
          }
          i += next === "CASE" ? 2 : 1;
          continue;
        }
        case "THEN":
        case "ELSE":
          if (blocks[blocks.length - 1] !== "c" && query?.verb !== "MERGE") endQuery();
          i++;
          continue;
        case "IF":
        case "WHILE":
        case "DECLARE":
        case "RETURN":
        case "PRINT":
          if (parens.length === 0) endQuery();
          i++;
          continue;
        case "WITH": {
          let j = i + 1;
          if (U(j) === "RECURSIVE") j++;
          const nm = readName(j);
          if (nm) {
            const k = U(nm.end) === "(" ? after(nm.end) : nm.end;
            let p = k + 1;
            if (U(p) === "NOT") p++;
            if (U(p) === "MATERIALIZED") p++;
            if (U(k) === "AS" && U(p) === "(") {
              if (parens.length === 0 && !(query?.verb === "INSERT")) endQuery();
              ctes.add(nm.id);
              i = p;
              continue;
            }
          }
          break;
        }
        case "SELECT": {
          const parent = query && query.depth < parens.length ? query : null;
          newQuery("SELECT", parent ?? (query && query.depth === parens.length ? query.parent : null));
          i++;
          continue;
        }
        case "INSERT":
        case "UPDATE":
        case "DELETE":
        case "MERGE": {
          if (query?.verb === "MERGE" && U(i - 1) === "THEN") {
            if (u === "UPDATE") query.state = "";
            if (u === "INSERT" && U(i + 1) === "(") {
              const list = columnList(i + 1);
              for (const c of list.cols) query.write?.cols.push(c);
              i = list.end;
            } else i++;
            continue;
          }
          if (statementStart(i) && U(i + 1) === "(" && U(i + 2) === "SELECT") unread(t.line, `${u} of a subquery; the table written was not worked out`);
          if (U(i + 1) === "(" || U(i - 1) === "FOR" || U(i + 1) === "STATISTICS") break;
          if (query?.verb === "INSERT" && u === "UPDATE" && (U(i - 1) === "DO" || U(i - 1) === "KEY")) {
            query.verb = "UPDATE";
            if (U(i + 1) === "SET") {
              i++;
              continue;
            }
          }
          if (u === "INSERT" && (U(i + 1) === "ALL" || U(i + 1) === "FIRST")) {
            newQuery(u, null);
            i += 2;
            continue;
          }
          const fresh = newQuery(u, null);
          let j = i + 1;
          while (/^(TOP|OR)$/.test(U(j))) j = U(j) === "TOP" ? after(j + 1) : j + 2;
          if (U(j) === "INTO" || (u === "DELETE" && U(j) === "FROM")) j++;
          fresh.expect = "writes";
          i = j;
          continue;
        }
        case "TRUNCATE":
          if (U(i + 1) === "TABLE") {
            newQuery("TRUNCATE", null).expect = "writes";
            i += 2;
            continue;
          }
          break;
        case "INTO":
          if (query && here) {
            const tableInto = query.verb === "INSERT" || (query.verb === "SELECT" && (dialect === "tsql" || (dialect === "postgres" && !ctx.frame && !f)));
            if (tableInto) {
              i = target(i + 1, query);
              continue;
            }
          }
          break;
        case "FROM":
        case "JOIN":
        case "APPLY":
        case "USING": {
          if (!query || !here) break;
          if (u === "FROM" && U(i - 1) === "DISTINCT" && /^(IS|NOT)$/.test(U(i - 2))) break;
          if (u === "USING" && query.verb !== "MERGE" && query.verb !== "DELETE") break;
          query.state = "from";
          query.expect = "reads";
          i++;
          continue;
        }
        case "WHERE":
        case "GROUP":
        case "ORDER":
        case "HAVING":
        case "ON":
        case "VALUES":
        case "RETURNING":
        case "WHEN":
          if (query && here) query.state = "";
          i++;
          continue;
        case "SET":
          if (query && here && (query.verb === "UPDATE" || query.verb === "MERGE")) query.state = "set";
          else if (query && here && !/^(DELETE|INSERT)$/.test(query.verb)) endQuery();
          i++;
          continue;
        case "EXECUTE":
        case "EXEC": {
          if (U(i + 1) === "AS" || U(i + 1) === "ON") break;
          if (parens.length === 0) endQuery();
          if (U(i + 1) === "IMMEDIATE") {
            i = dynamic(i + 2, t.line);
            continue;
          }
          if (dialect === "postgres") {
            i = dynamic(i + 1, t.line);
            continue;
          }
          let j = i + 1;
          if (at(j).k === "v" && U(j + 1) === "=") j += 2;
          if (U(j) === "(") {
            i = dynamic(j + 1, t.line);
            continue;
          }
          const nm = readName(j);
          if (!nm) {
            unread(t.line, "procedure name held in a variable; the call target is not known");
            i = j + 1;
            continue;
          }
          if (/(^|\.)SP_EXECUTESQL$/.test(nm.id)) {
            i = dynamic(nm.end, t.line);
            continue;
          }
          if (dialect === "db2") {
            unread(t.line, "EXECUTE of a prepared statement; see its PREPARE");
            i = nm.end;
            continue;
          }
          st.calls.push({ parts: nm.parts, sure: true, from: owner(), pkg: f?.pkg ?? "", file, line: nm.line, certain: ctx.certain });
          i = nm.end;
          continue;
        }
        case "CALL":
        case "PERFORM": {
          const nm = readName(i + 1);
          if (nm && !(u === "PERFORM" && U(nm.end) !== "(")) {
            st.calls.push({ parts: nm.parts, sure: true, from: owner(), pkg: f?.pkg ?? "", file, line: nm.line, certain: ctx.certain });
            i = nm.end;
            continue;
          }
          break;
        }
        case "DO": {
          const code = U(i + 1) === "LANGUAGE" ? at(i + 3) : at(i + 1);
          if (dialect === "postgres" && code.k === "s" && ctx.nested < 3) {
            // A DO body is PL/pgSQL: with a frame, INTO names a variable, not a table.
            const block: Frame = { id: owner(), base: 0, began: false, ends: "batch", pkg: "", table: "", rows: noRows };
            walk(st, lex(code.v, dialect, code.line, unread), file, dialect, { owner: block.id, certain: ctx.certain, nested: ctx.nested + 1, frame: block });
            i = U(i + 1) === "LANGUAGE" ? i + 4 : i + 2;
            continue;
          }
          break;
        }
        case "PREPARE": {
          if (U(i + 2) === "FROM") {
            i = dynamic(i + 3, t.line);
            continue;
          }
          break;
        }
        case "OPEN": {
          const nm = readName(i + 1);
          if (nm && U(nm.end) === "FOR" && U(nm.end + 1) !== "SELECT" && U(nm.end + 1) !== "WITH") {
            i = dynamic(nm.end + 1, t.line);
            continue;
          }
          const next = cursorStatement(i);
          if (next > i) {
            i = next;
            continue;
          }
          break;
        }
        case "CLOSE":
        case "DEALLOCATE":
        case "FETCH": {
          const next = cursorStatement(i);
          if (next > i) {
            i = next;
            continue;
          }
          break;
        }
        default:
          break;
      }
    }

    // A name: a column, a row reference, a call, or nothing of interest.
    if (t.k === "w" || t.k === "q") {
      const nm = readName(i) as Name;
      const next = U(nm.end);
      if (/^DBMS_SQL\.PARSE$/.test(nm.id) && next === "(") {
        let j = nm.end + 1;
        while (j < toks.length && U(j) !== "," && U(j) !== ";") j++;
        i = dynamic(j + 1, t.line);
        continue;
      }
      const q2 = q as Query | null;
      const row = nm.parts.length === 2 ? rows().get(nm.parts[0] as string) : undefined;
      if (q2 && q2.state === "set" && q2.depth === parens.length && (U(i - 1) === "SET" || U(i - 1) === ",") && next === "=") {
        q2.write?.cols.push({ name: nm.parts[nm.parts.length - 1] as string, line: nm.line });
      } else if (row) {
        const assigns = next === ":=" || U(i - 1) === "INTO" || (dialect === "postgres" && next === "=" && /^(;|BEGIN|THEN|ELSE|LOOP)$/.test(U(i - 1)));
        link(owner(), `${row}.${nm.parts[1]}`, assigns ? "writes" : "reads", nm.line);
      } else {
        const sure = bareCall(i, nm);
        const prev = at(i - 1);
        // "expr alias," or "expr alias FROM" names an output column, not a column read.
        const outputName = nm.parts.length === 1 && (next === "," || next === "FROM") && (prev.u === ")" || prev.k === "q" || (prev.k === "w" && !NOT_COLUMN.has(prev.u)));
        if (sure || next === "(") {
          if (!NOT_CALL.has(u) && !q2?.expect) st.calls.push({ parts: nm.parts, sure, from: owner(), pkg: frame()?.pkg ?? "", file, line: nm.line, certain: ctx.certain });
        } else if (q2 && !outputName && U(i - 1) !== "AS" && U(i - 1) !== "." && !(nm.parts.length === 1 && t.k === "w" && NOT_COLUMN.has(u))) {
          st.cols.push({ q: q2, rows: rows(), parts: nm.parts, from: owner(), file, line: nm.line, certain: ctx.certain });
        }
      }
      i = nm.end;
      continue;
    }
    i++;
  }
}

// ---------------------------------------------------------------- resolution

// Turns deferred references into links once every file's units and columns are known.
function resolve(st: State): void {
  // The default schema of SQL Server: dbo.x and x name the same object when only one is defined.
  const known = (id: string): string => {
    if (st.units.has(id)) return id;
    const other = id.startsWith("DBO.") ? id.slice(4) : `DBO.${id}`;
    return st.units.has(other) ? other : id;
  };
  const aliased = (q: Query | null, name: string): string | null | undefined => {
    for (let c = q, hops = 0; c && hops < 16; c = c.parent, hops++) {
      const hit = c.alias.get(name);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };
  const add = (from: string, to: string, kind: EstateLink["kind"], file: string, line: number, certain: boolean): void =>
    void st.links.push({ from, to, kind, file, line, certain });

  for (const w of st.writes) {
    const name = w.target.id;
    let table: string | null = name;
    if (w.target.parts.length === 1) {
      const hit = aliased(w.q, name);
      if (hit !== undefined) table = hit;
    }
    if (!table || table.startsWith("#") || table.includes("__DYN__")) continue;
    add(w.from, table, "writes", w.file, w.target.line, w.certain);
    for (const c of w.cols) add(w.from, `${table}.${c.name}`, "writes", w.file, c.line, w.certain);
  }

  for (const r of st.cols) {
    const col = r.parts[r.parts.length - 1] as string;
    if (col === "__DYN__") continue;
    if (r.parts.length > 1) {
      const prefix = r.parts.slice(0, -1).join(".");
      let table = aliased(r.q, prefix);
      for (let c = r.q, hops = 0; table === undefined && c && hops < 16; c = c.parent, hops++) if (c.tables.length <= 32 && c.tables.includes(prefix)) table = prefix;
      if (table) add(r.from, `${known(table)}.${col}`, "reads", r.file, r.line, r.certain);
      continue;
    }
    for (let c = r.q, hops = 0; c && hops < 16; c = c.parent, hops++) {
      // UPDATE, DELETE and MERGE also see the columns of the table they change.
      const changed = c.write && /^(UPDATE|DELETE|MERGE)$/.test(c.verb) ? (c.alias.get(c.write.target.id) ?? c.write.target.id) : null;
      const tables = changed && c.tables.length <= 32 ? [...new Set([...c.tables, changed])] : c.tables;
      if (c.opaque) break;
      if (tables.length === 0) continue;
      if (tables.length > 32) break;
      const has = new Set(tables.filter((tb) => st.columns.get(known(tb))?.has(col)));
      if (has.size === 1) add(r.from, `${known([...has][0] as string)}.${col}`, "reads", r.file, r.line, r.certain);
      // Stop unless every table here is known not to have the column.
      if (has.size > 0 || tables.some((tb) => !st.listed.has(known(tb)))) break;
    }
  }

  for (const c of st.calls) {
    const id = c.parts.join(".");
    if (id.includes("__DYN__")) continue;
    const inPackage = c.pkg && c.parts.length === 1 ? `${c.pkg}.${id}` : "";
    const schema = st.units.get(c.from)?.kind !== "script" && c.from.includes(".") && c.parts.length === 1 ? `${c.from.slice(0, c.from.indexOf("."))}.${id}` : "";
    const callable = (x: string): boolean => /^(procedure|function|synonym)$/.test(st.units.get(x)?.kind ?? "");
    const nested = c.parts.length === 1 && st.units.get(c.from)?.kind !== "script" ? `${c.from}.${id}` : "";
    const found = [nested, inPackage, id, schema, known(id)].find((x) => x && callable(x));
    if (found) add(c.from, found, "calls", c.file, c.line, c.certain);
    else if (c.sure) add(c.from, id, "calls", c.file, c.line, c.certain);
  }

  const seen = new Set<string>();
  for (const l of st.links) {
    if (l.to.includes("__DYN__")) continue;
    if (l.kind !== "includes" || st.units.get(l.from)?.kind === "synonym") l.to = known(l.to);
    const key = `${l.from}\0${l.to}\0${l.kind}\0${l.file}\0${l.line}\0${l.certain}`;
    if (!seen.has(key)) {
      seen.add(key);
      st.facts.links.push(l);
    }
  }
}

function decode(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(0, bytes.length & ~1)).swap16().toString("utf16le");
  return bytes.toString("utf8");
}

export const reader: EstateReader = {
  kind: "sql",
  // .tab and .syn are also data tables and editor syntax files: they are read beside other SQL, never a sign of it alone.
  detects: (files) => files.some((f) => EXTENSIONS.test(f) && !/\.(tab|syn)$/i.test(f)),
  claims: (file) => EXTENSIONS.test(file),
  read(root, files) {
    const facts: EstateFacts = { units: [], links: [], fields: [], unread: [] };
    const st: State = { facts, units: new Map(), columns: new Map(), listed: new Set(), cols: [], writes: [], calls: [], links: [] };
    for (const file of files) {
      if (!EXTENSIONS.test(file)) continue;
      try {
        const path = realpathSync(join(root, file));
        const inside = relative(realpathSync(root), path);
        if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
          facts.unread.push({ file, line: null, why: "a symbolic link that leads outside the repository: not read" });
          continue;
        }
        const src = decode(readFileSync(path));
        if (src.includes("\0")) {
          facts.unread.push({ file, line: null, why: "not a text file" });
          continue;
        }
        const problems: [number, string][] = [];
        const bad = (line: number, why: string): void => void problems.push([line, why]);
        const marks = new Set<string>();
        let toks = lex(src, "unknown", 1, bad, marks);
        const dialect = dialectOf(toks, marks, file);
        if (dialect === "mysql") {
          facts.unread.push({ file, line: null, why: "MySQL or MariaDB dialect is not read" });
          continue;
        }
        if (dialect !== "unknown") {
          problems.length = 0;
          toks = lex(src, dialect, 1, bad);
        }
        for (const [line, why] of problems) facts.unread.push({ file, line, why });
        walk(st, toks, file, dialect, { owner: "", certain: true, nested: 0 });
      } catch (err) {
        facts.unread.push({ file, line: null, why: `could not be read: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    resolve(st);
    for (const u of st.units.values()) facts.units.push(u);
    return facts;
  },
};
