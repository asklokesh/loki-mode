// estate/cobol/exec.ts: the statements between EXEC and END-EXEC: which tables embedded Db2 SQL reads and writes, and what a CICS command calls, reads or writes.
// New file: neither language is COBOL, and program.ts owns the COBOL statements.
import type { Place } from "./facts.ts";
import type { Word } from "./source.ts";

/** What program.ts does with a finding. An operand is a literal or a data name, as in the source. */
export interface Sink {
  table(name: string, how: "reads" | "writes", at: Place): void;
  declareTable(name: string, at: Place): void;
  call(operand: readonly Word[], at: Place, certain: boolean): void;
  /** A named thing CICS keeps: a file, a queue or a transaction. */
  resource(kind: "cics-file" | "queue" | "transaction", prefix: string, operand: readonly Word[], how: "reads" | "writes" | "runs", at: Place): void;
  map(map: readonly Word[], mapset: readonly Word[] | null, how: "reads" | "writes", at: Place): void;
  miss(at: Place, why: string): void;
}

// ---- SQL ----

interface Lex { up: string; id: boolean; at: Word }

/** Words as SQL sees them: "A"."B" and A.B are one name. */
function lexed(words: readonly Word[]): Lex[] {
  const out: Lex[] = [];
  for (const w of words) {
    const quoted = w.kind === "literal" && w.text.startsWith('"');
    const text = quoted ? w.text.slice(1, -1) : w.up;
    const id = quoted || (w.kind === "word" && /^[A-Z_$#@\x80-\uffff.][\w$#@.\x80-\uffff-]*$/.test(w.up));
    const last = out.at(-1);
    if (w.glued && id && last?.id && (last.up.endsWith(".") || text.startsWith("."))) last.up += text;
    else out.push({ up: text, id, at: w });
  }
  return out;
}

const SQL_QUIET = new Set(
  ("OPEN FETCH CLOSE COMMIT ROLLBACK WHENEVER CONNECT BEGIN END GET DESCRIBE SAVEPOINT RELEASE SIGNAL RESIGNAL ALLOCATE ASSOCIATE FREE HOLD LOCK EXPLAIN DISCONNECT INCLUDE").split(" "),
);
const SQL_SCANNED = new Set("SELECT WITH INSERT UPDATE DELETE MERGE TRUNCATE SET VALUES ( IF FOR".split(" "));
const LIST_ENDS = new Set("WHERE GROUP ORDER HAVING UNION EXCEPT INTERSECT FETCH OPTIMIZE QUERYNO FOR WITH SET LIMIT OFFSET VALUES WHEN".split(" "));

export function readSql(words: readonly Word[], to: Sink): void {
  const t = lexed(words);
  const first = t[0];
  if (!first) return;
  const at = first.at;
  if (first.up === "DECLARE") {
    if (t[2]?.up === "TABLE" && t[1]!.id) return to.declareTable(t[1]!.up, t[1]!.at);
    if (t[1]?.up === "GLOBAL" && t[4]?.id) return to.declareTable(t[4].up, t[4].at);
    const cursor = t.findIndex((x) => x.up === "CURSOR");
    if (cursor < 0) return; // DECLARE ... STATEMENT or VARIABLE
    const from = t.findIndex((x, i) => i > cursor && x.up === "FOR") + 1;
    if (from > 0 && ["SELECT", "WITH", "("].includes(t[from]?.up ?? "")) return tables(t, from, to);
    return to.miss(at, `cursor ${t[1]?.up ?? ""} is for a statement that is built when the program runs: its tables are not known`);
  }
  if (first.up === "CALL") {
    const name = t[1];
    if (!name) return;
    const host = name.up === ":" ? t[2]?.at : name.up.startsWith(":") ? { ...name.at, text: name.up.slice(1), up: name.up.slice(1) } : null;
    if (host) return to.call([host], at, false);
    const plain = name.up.slice(name.up.lastIndexOf(".") + 1);
    return to.call([{ ...name.at, text: `'${plain}'`, up: `'${plain}'`, kind: "literal" }], at, true);
  }
  if (first.up === "PREPARE" || first.up === "EXECUTE") return to.miss(at, "SQL that is built when the program runs: its tables are not known");
  if (SQL_SCANNED.has(first.up)) return tables(t, 0, to);
  if (!SQL_QUIET.has(first.up)) to.miss(at, `the SQL statement ${first.up} is not read`);
}

/** The tables of one statement: names after FROM, JOIN, INTO, UPDATE and USING, at the level of parentheses where the word belongs to a statement. */
function tables(t: readonly Lex[], start: number, to: Sink): void {
  const shut = new Map<number, number>(); // closing parenthesis to its opening one
  const stack: number[] = [];
  const common = new Set<string>();
  for (let i = start; i < t.length; i++) {
    if (t[i]!.up === "(" && !t[i]!.id) stack.push(i);
    else if (t[i]!.up === ")" && stack.length > 0) shut.set(i, stack.pop()!);
    else if (t[i]!.up === "AS" && t[i + 1]?.up === "(" && ["SELECT", "WITH", "(", "VALUES"].includes(t[i + 2]?.up ?? "")) {
      const before = shut.has(i - 1) ? shut.get(i - 1)! - 1 : i - 1; // WITH name (columns) AS (
      if (t[before]?.id) common.add(t[before]!.up);
    }
  }
  interface Frame { select: boolean; list: boolean; want: "reads" | "writes" | null }
  const frames: Frame[] = [{ select: false, list: false, want: null }];
  const merge = t[start]?.up === "MERGE";
  for (let i = start; i < t.length; i++) {
    const { up, id, at } = t[i]!;
    const f = frames.at(-1)!;
    const before = t[i - 1]?.up, after = t[i + 1]?.up;
    if (up === "(") {
      const nested = f.want !== null && !["SELECT", "WITH", "VALUES"].includes(after ?? "");
      frames.push({ select: nested, list: nested, want: nested ? f.want : null });
      f.want = null;
    } else if (up === ")") {
      if (frames.length > 1) frames.pop();
    } else if (up === ",") f.want = f.list ? "reads" : null;
    else if (up === "SELECT") Object.assign(f, { select: true, list: false, want: null });
    else if (up === "FROM") {
      if (before === "DELETE") f.want = "writes";
      else if (f.select && before !== "DISTINCT") Object.assign(f, { list: true, want: "reads" }); // IS DISTINCT FROM, TRIM(x FROM y) name no table
    } else if (up === "JOIN") Object.assign(f, { list: true, want: "reads" });
    else if (up === "INTO") {
      if (before === "INSERT" || before === "MERGE") f.want = "writes";
    } else if (up === "UPDATE") {
      if (before !== "FOR" && after !== "SET" && (i === start || frames.length > 1)) f.want = "writes";
    } else if (up === "USING" && merge && frames.length === 1) f.want = "reads";
    else if (up === "TRUNCATE" && i === start) f.want = "writes";
    else if (f.want !== null && (up === "FINAL" || up === "OLD" || up === "NEW") && after === "TABLE") continue;
    else if (f.want !== null && up === "TABLE") {
      if (after !== "(") continue; // TRUNCATE TABLE name
      if (!["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "WITH"].includes(t[i + 2]?.up ?? "")) to.miss(at, `the rows of table function ${t[i + 2]?.up ?? ""} are not followed to a table`);
      f.want = null;
      if (["INSERT", "UPDATE", "DELETE", "MERGE"].includes(t[i + 2]?.up ?? "")) f.list = true;
    } else if (f.want !== null && up === "LATERAL") continue;
    else if (LIST_ENDS.has(up)) Object.assign(f, { list: false, want: null });
    else if (f.want !== null) {
      if (after === "(" && f.want === "reads" && id) to.miss(at, `the rows of table function ${up} are not followed to a table`);
      else if (id && !common.has(up)) to.table(up, f.want, at);
      else if (!id) to.miss(at, `"${up}" stands where a table name is expected`);
      f.want = null;
    }
  }
}

// ---- CICS ----

const CICS_QUIET = new Set(
  ("ABEND ACQUIRE ADDRESS ALLOCATE ASKTIME ASSIGN BIF BUILD CANCEL CHANGE CHECK CONNECT CONVERSE CONVERTTIME DELAY DEQ DEFINE DELETE DOCUMENT DUMP ENDBR ENQ ENTER EXTRACT FETCH FORCE FORMATTIME FREE FREEMAIN FREEMAIN64 GET GETMAIN " +
    "GETMAIN64 GETNEXT HANDLE IGNORE INQUIRE ISSUE MONITOR MOVE POINT POP POST PURGE PUSH PUT QUERY RECEIVE RELEASE REMOVE RESET RESUME RETRIEVE RETURN REWRITE SEND SET SIGNAL SIGNOFF SIGNON SPOOLCLOSE SPOOLOPEN SPOOLREAD SPOOLWRITE START STARTBROWSE ENDBROWSE " +
    "SUSPEND SYNCPOINT TEST TRACE TRANSFORM UNLOCK UPDATE VERIFY WAIT WAITCICS WRITE XCTL").split(" "),
);
const FILE_READS = new Set(["READ", "READNEXT", "READPREV", "STARTBR", "RESETBR"]);
const FILE_WRITES = new Set(["WRITE", "REWRITE", "DELETE"]);

export function readCics(words: readonly Word[], to: Sink): void {
  const at = words[0];
  if (!at) return;
  const options = new Map<string, Word[]>();
  const verb = at.up, second = words[1]?.up ?? "";
  for (let i = 1; i < words.length; i++) {
    if (words[i]!.up !== "(" || words[i]!.kind !== "word") continue;
    const name = words[i - 1]!.up;
    const args: Word[] = [];
    let depth = 1;
    for (i++; i < words.length; i++) {
      if (words[i]!.up === "(" && words[i]!.kind === "word") depth++;
      else if (words[i]!.up === ")" && words[i]!.kind === "word" && --depth === 0) break;
      args.push(words[i]!);
    }
    if (args.length > 0 && !options.has(name)) options.set(name, args);
  }
  const program = options.get("PROGRAM"), transid = options.get("TRANSID");
  const file = options.get("FILE") ?? options.get("DATASET");
  const queue = options.get("QUEUE") ?? options.get("QNAME");
  if (["LINK", "XCTL", "LOAD"].includes(verb) || (verb === "HANDLE" && second === "ABEND")) {
    if (program) to.call(program, at, verb !== "LOAD"); // what is loaded can also be a table
    else if (verb === "LINK" || verb === "LOAD") to.miss(at, `EXEC CICS ${verb} ${second} names no program`);
  } else if (["START", "RETURN", "RUN"].includes(verb)) {
    if (transid) to.resource("transaction", "", transid, "runs", at);
    else if (verb === "RUN") to.miss(at, `EXEC CICS RUN ${second} is not read`);
  } else if (verb === "READQ" || verb === "WRITEQ" || verb === "DELETEQ") {
    const type = words.some((w) => w.up === "TD") ? "TD." : "TS.";
    if (queue) to.resource("queue", type, queue, verb === "READQ" ? "reads" : "writes", at);
    else to.miss(at, `EXEC CICS ${verb} names no queue`);
  } else if ((FILE_READS.has(verb) || FILE_WRITES.has(verb)) && file) to.resource("cics-file", "", file, FILE_READS.has(verb) ? "reads" : "writes", at);
  else if ((verb === "SEND" || verb === "RECEIVE") && options.has("MAP")) to.map(options.get("MAP")!, options.get("MAPSET") ?? null, verb === "SEND" ? "writes" : "reads", at);
  else if (FILE_READS.has(verb) || !CICS_QUIET.has(verb)) to.miss(at, `EXEC CICS ${verb} ${second} is not read`);
}
