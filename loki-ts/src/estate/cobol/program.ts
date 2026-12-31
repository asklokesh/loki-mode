// estate/cobol/program.ts: walks the words of one source file: its programs, files, records and data values, and what each statement calls, reads or writes.
// New file: source.ts gives the words, layout.ts the records, exec.ts the embedded languages; the COBOL statements themselves are read here.
import { type Sink, readCics, readSql } from "./exec.ts";
import type { Facts, Place } from "./facts.ts";
import { isEntry, type Item, Records } from "./layout.ts";
import { literalText, type Word } from "./source.ts";

interface FileUse { name: string; at: Place; /** The words after ASSIGN. */ assign: Word[]; sort: boolean; reads: Place | null; writes: Place | null; /** Opened I-O. */ both: Place | null }
/** How a program uses a DD name. Not certain when it is only opened I-O. */
export interface DdUse { reads: boolean; writes: boolean; certain: boolean }
export interface Call { name: string; at: Place; certain: boolean }
export interface Program {
  id: string;
  name: string;
  file: string;
  line: number;
  parent: Program | null;
  inner: Map<string, Program>;
  common: boolean;
  calls: Call[];
  entries: string[];
  dds: Map<string, DdUse>;
  /** Filled in once every program is known. */
  callees: { program: Program; certain: boolean }[];
}
/** Values a data name takes: literals, other names moved to it, and whether something else is moved to it too. */
interface Values { literals: Set<string>; from: Set<string>; other: boolean }
interface Work extends Program {
  up: Work | null;
  files: Map<string, FileUse>;
  recordOf: Map<string, string>;
  names: Set<string>;
  values: Map<string, Values>;
  items: Map<string, Item[]>;
  /** Names that a statement writes to: what lies above and under them changes too. */
  written: Set<string>;
  conditions: Map<string, { item: string; value: string }>;
  records: Records;
  /** What needs every value of the program first. */
  later: (() => void)[];
}

const VERBS = new Set(
  ("ACCEPT ADD ALLOCATE ALTER CALL CANCEL CLOSE COMPUTE CONTINUE DELETE DISPLAY DIVIDE ELSE ENTRY EVALUATE EXEC EXIT FREE GENERATE GO GOBACK IF INITIALIZE INITIATE INSPECT INVOKE MERGE MOVE MULTIPLY NEXT ON OPEN PERFORM READ RELEASE " +
    "RETURN REWRITE SEARCH SET SORT START STOP STRING SUBTRACT TERMINATE UNSTRING WHEN WRITE XML JSON NOT AT INVALID THEN").split(" "),
);
const isVerb = (w: Word): boolean => VERBS.has(w.up) || w.up.startsWith("END-");
/** Words of ASSIGN that say how, not where. */
const ASSIGN_WORDS = new Set("TO USING EXTERNAL DYNAMIC DISK PRINTER KEYBOARD DISPLAY TAPE REEL UNIT CARD-READER CARD-PUNCH MULTIPLE FILE RANDOM LINE ADVANCING VARYING".split(" "));
const ASSIGN_ENDS = new Set("ORGANIZATION ORGANISATION ACCESS RECORD FILE STATUS RESERVE PADDING PASSWORD ALTERNATE RELATIVE INDEXED SEQUENTIAL SHARING LOCK COLLATING IS LINE FOR".split(" "));
const FIGURATIVE = /^(?:SPACES?|ZERO(?:E?S)?|(?:LOW|HIGH)-VALUES?|QUOTES?|NULLS?)$/;
const DIVISIONS = new Set(["ID", "IDENTIFICATION", "ENVIRONMENT", "DATA", "PROCEDURE"]);
const IMS = new Set(["CBLTDLI", "AIBTDLI", "CEETDLI"]);

export interface Context {
  facts: Facts;
  /** The id of a new outermost program. */
  programId(name: string, at: Place): string;
  options: string;
  /** Hears of every program once it is complete. */
  done(program: Program): void;
}

const programName = (text: string): string => text.trim().toUpperCase();
/** Names of data items and of files on disk differ from DD names in this. */
const isPath = (s: string): boolean => /[./\\]/.test(s);

/** Skips an EXEC block. `end` is its END-EXEC, or the end of the text. */
function execEnd(words: readonly Word[], at: number): number {
  let end = at;
  while (end < words.length && words[end]!.up !== "END-EXEC") end++;
  return end;
}

/** True when the words hold a program, false for a copybook. */
export const holdsProgram = (words: readonly Word[]): boolean =>
  words.some((w, i) => w.kind === "word" && (/^(?:PROGRAM|FUNCTION|CLASS)-ID$/.test(w.up) || (w.up === "DIVISION" && ["ID", "IDENTIFICATION", "PROCEDURE"].includes(words[i - 1]?.up ?? ""))));

const declarationsOnly = (facts: Facts): Sink => ({
  table: () => {}, call: () => {}, resource: () => {}, map: () => {}, miss: () => {},
  declareTable: (name, at) => void facts.unit(`table:${name}`, "table", name, at, true),
});

/** The records and table declarations of a copybook on its own. Returns whether it also holds statements, which only mean something inside a program. */
export function readCopybook(words: readonly Word[], unit: string, facts: Facts): { code: boolean } {
  const miss = facts.miss.bind(facts);
  const records = new Records({ unit, facts, miss, lp64: false, fragment: true });
  const quiet = declarationsOnly(facts);
  let code = false;
  for (let i = 0; i < words.length;) {
    const w = words[i]!;
    if (w.kind === "gap") {
      records.missing(w.text);
      i++;
    } else if (w.up === "EXEC" && w.kind === "word") {
      const end = execEnd(words, i);
      if (words[i + 1]?.up === "SQL" && words[i + 2]?.up === "DECLARE" && words[i + 4]?.up !== "CURSOR") readSql(words.slice(i + 2, end), quiet);
      else code = true;
      i = end + 1;
    } else if (w.kind === "stop") i++;
    else if (isEntry(words, i)) i = records.read(words, i).next;
    else {
      if (!["FD", "SD"].includes(w.up)) code = true;
      while (i < words.length && words[i]!.kind !== "stop" && words[i]!.kind !== "gap" && words[i]!.up !== "EXEC") i++;
    }
  }
  records.close();
  return { code };
}

/** Reads every program of one file. `words` has its copybooks in place. */
export function readPrograms(file: string, words: readonly Word[], c: Context): void {
  const { facts } = c;
  const miss = facts.miss.bind(facts);
  const lp64 = /\bLP\s*\(\s*64\s*\)/i.test(c.options);
  let p: Work | null = null;
  let division = "", section = "", currentFile: string | null = null;

  const open = (name: string, at: Place, common: boolean): Work => {
    const up = p;
    const id = up ? `${up.id}.${name}` : c.programId(name, at);
    facts.unit(id, "program", name, at, true);
    const made: Work = {
      id, name, file: at.file, line: at.line, parent: up, up, inner: new Map(), common, calls: [], entries: [], dds: new Map(), callees: [], files: new Map(), recordOf: new Map(),
      names: new Set(), values: new Map(), items: new Map(), written: new Set(), conditions: new Map(), later: [], records: new Records({ unit: id, facts, miss, lp64, fragment: false }),
    };
    up?.inner.set(name, made);
    return made;
  };
  const need = (at: Place): Work => {
    if (p) return p;
    const stem = file.replace(/^.*\//, "").replace(/\.[^.]*$/, "").toUpperCase();
    miss(file, at.line, `no PROGRAM-ID: the program is named ${stem} after its file`);
    return (p = open(stem, at, false));
  };

  // ---- values ----

  const valuesOf = (w: Work, name: string): Values => {
    let v = w.values.get(name);
    if (!v) w.values.set(name, (v = { literals: new Set(), from: new Set(), other: false }));
    return v;
  };
  /** The program, this one or one around it, that defines a name. */
  const owner = (w: Work, name: string): Work => {
    for (let at: Work | null = w; at; at = at.up) if (at.names.has(name)) return at;
    return w;
  };
  const written = (w: Work, name: string): void => {
    const at = owner(w, name);
    valuesOf(at, name).other = true;
    at.written.add(name);
  };
  /** Whether a group above the item, or an item under it, is written to. */
  const changedAround = (w: Work, name: string): boolean =>
    (w.items.get(name) ?? []).some((item) => {
      for (let up = item.parent; up; up = up.parent) if (w.written.has(up.name)) return true;
      const under = [...item.children];
      for (const c of under) { // grows while it is walked
        if (w.written.has(c.name)) return true;
        under.push(...c.children);
      }
      return false;
    });
  /** The names an operand can stand for. Only a literal is certain. */
  const namesOf = (w: Work, operand: readonly Word[]): { names: string[]; sure: boolean; other: boolean; variable: string } => {
    const first = operand[0];
    if (!first) return { names: [], sure: false, other: true, variable: "" };
    if (first.kind === "literal") return { names: [programName(literalText(first.text))], sure: true, other: false, variable: "" };
    const names = new Set<string>(), seen = new Set<string>(), todo = [first.up];
    const at = owner(w, first.up);
    let other = operand.length > 1 && operand[1]!.up === "(";
    for (const name of todo) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (seen.size > 1000) {
        other = true;
        break;
      }
      other ||= changedAround(at, name);
      const v = at.values.get(name);
      if (!v || (v.literals.size === 0 && v.from.size === 0)) other = true;
      if (!v) continue;
      for (const l of v.literals) if (programName(l)) names.add(programName(l));
      other ||= v.other;
      todo.push(...v.from);
    }
    return { names: [...names], sure: false, other, variable: first.up };
  };
  /** Links to every name an operand can stand for; one with no known name goes to the data name itself. */
  const eachName = (w: Work, operand: readonly Word[], at: Place, what: string, use: (name: string, sure: boolean) => void, unknown: (id: string) => void): void => {
    const got = namesOf(w, operand);
    for (const n of got.names) use(n, got.sure);
    if (got.sure) return;
    if (got.names.length === 0) unknown(facts.unit(`variable:${w.id.slice(w.id.indexOf(":") + 1)}.${got.variable}`, "variable", got.variable, at));
    if (got.other) miss(at.file, at.line, `the ${what} is in ${got.variable || "a value"}, which gets values this reader does not follow${got.names.length ? `: besides ${got.names.join(", ")} there can be others` : ""}`);
  };

  const sinkOf = (w: Work): Sink => ({
    table: (name, how, at) => facts.link(w.id, facts.unit(`table:${name}`, "table", name, at), how, at, true),
    declareTable: (name, at) => void facts.unit(`table:${name}`, "table", name, at, true),
    call: (operand, at, certain) => void w.later.push(() => eachName(w, operand, at, "name of the called program", (name, sure) => w.calls.push({ name, at, certain: sure && certain }), (id) => facts.link(w.id, id, "calls", at, false))),
    resource: (kind, prefix, operand, how, at) => void w.later.push(() => eachName(w, operand, at, `name of the ${kind === "cics-file" ? "CICS file" : kind}`, (name, sure) => {
      if (kind === "transaction" && !facts.has(`transaction:${name}`)) miss(at.file, at.line, `which program transaction ${name} starts is in the CICS definitions, which are not read`);
      facts.link(w.id, facts.unit(`${kind}:${prefix}${name}`, kind, prefix + name, at), how, at, sure);
    }, (id) => facts.link(w.id, id, how, at, false))),
    map: (map, mapset, how, at) => void w.later.push(() => {
      const maps = namesOf(w, map), sets = mapset ? namesOf(w, mapset) : null;
      if (maps.names.length === 0 || sets?.names.length === 0) {
        const which = maps.names.length === 0 ? maps.variable : sets!.variable;
        miss(at.file, at.line, `the name of the map is in ${which || "a value"}, which gets values this reader does not follow`);
        facts.link(w.id, facts.unit(`variable:${w.id.slice(w.id.indexOf(":") + 1)}.${which}`, "variable", which, at), how, at, false);
        return;
      }
      if ((!maps.sure && maps.other) || (sets && !sets.sure && sets.other)) miss(at.file, at.line, "the map or its mapset is a data name that can also hold other names");
      for (const m of maps.names) {
        for (const s of sets?.names ?? [m]) facts.link(w.id, facts.unit(`map:${s}.${m}`, "map", `${s}.${m}`, at), how, at, maps.sure && (sets?.sure ?? true));
      }
    }),
    miss: (at, why) => miss(at.file, at.line, why),
  });

  // ---- data ----

  const entry = (w: Work, at: number): number => {
    const { item, next } = w.records.read(words, at);
    if (item.level === 88) {
      const of = lastItem;
      if (of && item.value !== null) w.conditions.set(item.name, { item: of.name, value: item.value });
      return next;
    }
    if (item.level !== 66) lastItem = item;
    if (item.name !== "FILLER") {
      w.names.add(item.name);
      w.items.set(item.name, [...(w.items.get(item.name) ?? []), item]);
      if (item.value !== null) valuesOf(w, item.name).literals.add(item.value);
      if (item.level === 1 && currentFile !== null) w.recordOf.set(item.name, currentFile);
    }
    return next;
  };
  let lastItem: Item | null = null;

  const select = (w: Work, at: number): number => {
    let i = at + 1;
    if (words[i]?.up === "OPTIONAL") i++;
    const name = words[i];
    const assign: Word[] = [];
    let end = i, inAssign = false;
    for (; end < words.length && words[end]!.kind !== "stop"; end++) {
      const x = words[end]!;
      if (x.up === "ASSIGN" && x.kind === "word") inAssign = true;
      else if (inAssign && ASSIGN_ENDS.has(x.up) && x.kind === "word" && !(ASSIGN_WORDS.has(x.up) && assign.every((a) => ASSIGN_WORDS.has(a.up)))) inAssign = false;
      else if (inAssign) assign.push(x);
      if (x.kind === "gap") miss(x.file, x.line, `the SELECT of ${name?.up ?? "a file"} is not complete without copybook ${x.text}`);
    }
    if (name?.kind === "word") w.files.set(name.up, { name: name.up, at: name, assign, sort: false, reads: null, writes: null, both: null });
    return end + 1;
  };

  // ---- statements ----

  const fileOf = (w: Work, name: string): FileUse | null => {
    for (let at: Work | null = w; at; at = at.up) if (at.files.has(name)) return at.files.get(name)!;
    return null;
  };
  /** One file of a statement, by its own name or by the name of a record of it. */
  const touch = (w: Work, name: Word | undefined, how: "reads" | "writes" | "both", at: Word): void => {
    if (!name || name.kind !== "word") return;
    let f = fileOf(w, name.up);
    for (let x: Work | null = w; x && !f; x = x.up) {
      const of = x.recordOf.get(name.up);
      if (of) f = fileOf(x, of);
    }
    if (!f) miss(at.file, at.line, `${at.up} names ${name.up}, which is no file and no record of a file in this program`);
    else f[how] ??= at;
  };
  /** The operands from `at` up to the next verb or period, without qualifiers and subscripts. */
  const operands = (at: number, through = ""): Word[] => {
    const out: Word[] = [];
    for (let i = at, depth = 0; i < words.length; i++) {
      const w = words[i]!;
      if (w.kind === "stop" || w.kind === "gap") break;
      if (w.kind === "word") {
        if (w.up === "(") depth++;
        else if (w.up === ")") depth--;
        if (w.up === "(" || w.up === ")") {
          out.push(w);
          continue;
        }
        if (depth <= 0 && isVerb(w) && w.up !== through) break;
        if (depth <= 0 && (w.up === "OF" || w.up === "IN")) {
          i++;
          continue;
        }
      }
      if (depth <= 0) out.push(w);
    }
    return out;
  };

  const move = (w: Work, at: number): void => {
    const rest = operands(at + 1);
    const to = rest.findIndex((x) => x.kind === "word" && x.up === "TO");
    if (to < 1) return;
    const from = rest[0]!;
    const simple = to === 1;
    for (let i = to + 1; i < rest.length; i++) {
      const d = rest[i]!;
      if (d.kind !== "word" || d.up === "(" || d.up === ")") continue;
      const v = valuesOf(owner(w, d.up), d.up);
      if (!(from.kind === "word" && FIGURATIVE.test(from.up))) owner(w, d.up).written.add(d.up);
      if (simple && from.kind === "literal") v.literals.add(literalText(from.text));
      else if (simple && from.kind === "word" && FIGURATIVE.test(from.up)) { /* blank: no name */ }
      else if (simple && from.kind === "word" && !/^[\d+-]/.test(from.up)) v.from.add(from.up);
      else v.other = true;
      if (rest[i + 1]?.up === "(") v.other = true; // a part of the item, or one of several
    }
  };

  const statement = (w: Work, i: number): void => {
    const verb = words[i]!, next = words[i + 1];
    if (!next) return;
    switch (verb.up) {
      case "CALL": {
        const operand = next.up === "STATIC" || next.up === "DYNAMIC" ? words.slice(i + 2, i + 4) : words.slice(i + 1, i + 3);
        sinkOf(w).call(operand, verb, true);
        let passed = false, copy = false;
        for (const x of operands(i + 1)) {
          if (x.up === "USING" || x.up === "RETURNING" || x.up === "GIVING") passed = true, copy = false;
          else if (x.up === "CONTENT" || x.up === "VALUE") copy = true;
          else if (x.up === "REFERENCE") copy = false;
          else if (passed && !copy && x.kind === "word" && x.up !== "(" && x.up !== ")") written(w, x.up);
        }
        if (operand[0]?.kind === "literal" && IMS.has(programName(literalText(operand[0].text)))) miss(verb.file, verb.line, "an IMS database is read or written through DL/I: which one is in the PSB, which is not read");
        return;
      }
      case "ENTRY":
        if (next.kind !== "literal") return;
        if (words[i - 1]?.up === "TO") sinkOf(w).call([next], verb, false); // SET pointer TO ENTRY
        else w.entries.push(programName(literalText(next.text)));
        return;
      case "MOVE":
        return move(w, i);
      case "SET": {
        const rest = operands(i + 1);
        const to = rest.findIndex((x) => x.up === "TO" && x.kind === "word");
        if (to < 0 || rest[to + 1]?.up !== "TRUE") return;
        for (const x of rest.slice(0, to)) {
          const k = owner(w, x.up).conditions.get(x.up) ?? w.conditions.get(x.up);
          if (k) valuesOf(owner(w, k.item), k.item).literals.add(k.value);
        }
        return;
      }
      case "INTO": // UNSTRING can have several targets
        for (const x of operands(i + 1)) if (x.kind === "word" && x.up !== "(" && x.up !== ")") written(w, x.up);
        return;
      case "ACCEPT":
        if (next.kind === "word") written(w, next.up);
        return;
      case "OPEN": {
        let how: "reads" | "writes" | "both" | null = null;
        for (const x of operands(i + 1)) {
          if (x.up === "INPUT") how = "reads";
          else if (x.up === "OUTPUT" || x.up === "EXTEND") how = "writes";
          else if (x.up === "I-O") how = "both";
          else if (["WITH", "NO", "REWIND", "LOCK", "REVERSED", "SHARING", "ALL", "OTHER", "ONLY"].includes(x.up)) continue;
          else if (how) touch(w, x, how, verb);
        }
        return;
      }
      case "READ":
      case "START":
        return touch(w, next, "reads", verb);
      case "WRITE":
      case "REWRITE":
      case "DELETE":
        return touch(w, next.up === "FILE" ? words[i + 2] : next, "writes", verb);
      case "SORT":
      case "MERGE": {
        let how: "reads" | "writes" | null = null;
        for (const x of operands(i + 1, "ON")) {
          if (x.up === "USING") how = "reads";
          else if (x.up === "GIVING") how = "writes";
          else if (["INPUT", "OUTPUT", "COLLATING"].includes(x.up)) how = null;
          else if (how) touch(w, x, how, verb);
        }
        return;
      }
      case "INVOKE":
        return miss(verb.file, verb.line, "INVOKE of a method is not followed to its class");
    }
  };

  const exec = (w: Work, at: number): number => {
    const end = execEnd(words, at);
    const start = words[at]!, language = words[at + 1]?.up ?? "";
    if (end >= words.length) miss(start.file, start.line, "EXEC has no END-EXEC: the rest of the file is not read");
    const body = words.slice(at + 2, end).filter((x) => x.kind !== "gap");
    if (language === "SQL") {
      readSql(body, sinkOf(w));
      body.forEach((x, i) => { // INTO :A, :B changes the items the database writes into
        if (x.up !== "INTO") return;
        for (let j = i + 1; body[j] && (body[j]!.up === "," || body[j]!.up === "INDICATOR" || body[j]!.up.startsWith(":")); j++) for (const h of body[j]!.up.split(":")) if (h) written(w, h.slice(h.lastIndexOf(".") + 1));
      });
    } else if (language === "CICS") {
      readCics(body, sinkOf(w));
      body.forEach((x, i) => { // INTO(NAME) and SET(NAME) change the item
        if ((x.up === "INTO" || x.up === "SET") && body[i + 1]?.up === "(" && body[i + 2]?.kind === "word") written(w, body[i + 2]!.up);
      });
    } else miss(start.file, start.line, language === "DLI" ? "an IMS database is read or written with EXEC DLI, which is not read" : `EXEC ${language} is not read`);
    return end + 1;
  };

  // ---- the end of a program ----

  const finish = (): void => {
    const w = p!;
    w.records.close();
    for (const f of w.files.values()) if (!f.sort) fileLinks(w, f);
    for (const run of w.later) run();
    c.done(w);
    p = w.up;
    division = p ? "PROCEDURE" : "";
    section = "";
    currentFile = lastItem = null;
  };
  const fileLinks = (w: Work, f: FileUse): void => {
    const firm = [f.at, ...f.assign, f.reads, f.writes, f.both].every((x) => x === null || facts.sure(x, true));
    const link = (to: string, sure: boolean): void => {
      const certain = sure && firm;
      if (f.reads) facts.link(w.id, to, "reads", f.reads, certain);
      if (f.writes) facts.link(w.id, to, "writes", f.writes, certain);
      if (f.both && !f.reads && !f.writes) for (const how of ["reads", "writes"] as const) facts.link(w.id, to, how, f.both, false);
    };
    const assigned = f.assign.filter((x) => !(x.kind === "word" && ASSIGN_WORDS.has(x.up)));
    const target = assigned[0];
    const own = (name: string): string => facts.unit(`file:${w.id.slice(w.id.indexOf(":") + 1)}.${name}`, "file", name, f.at, true);
    const place = (name: string, certain: boolean): void => {
      if (isPath(name)) return link(facts.unit(`dataset:${name}`, "dataset", name, f.at), certain);
      const dd = name.toUpperCase().split("-").at(-1)!; // UT-S-CUSTIN and AS-CUSTIN name the DD CUSTIN
      link(own(dd), certain);
      const held = w.dds.get(dd);
      w.dds.set(dd, {
        reads: held?.reads || f.reads !== null || (f.both !== null && !f.writes), writes: held?.writes || f.writes !== null || (f.both !== null && !f.reads),
        certain: certain && firm && (f.reads !== null || f.writes !== null) && (held?.certain ?? true),
      });
    };
    if (target?.kind === "literal") return place(literalText(target.text).trim(), true);
    if (target?.kind === "word" && !owner(w, target.up).names.has(target.up)) return place(target.up, true);
    if (!target) {
      link(own(f.name), true);
      if (f.assign.length === 0) miss(f.at.file, f.at.line, `file ${f.name} has no ASSIGN this reader can use: its dataset is not known`);
      return;
    }
    const got = namesOf(w, [target]);
    for (const n of got.names) place(n, false);
    if (got.names.length === 0) link(own(f.name), true);
    if (got.names.length === 0 || got.other) miss(f.at.file, f.at.line, `file ${f.name} is assigned to the value of ${target.up}, which gets values this reader does not follow`);
  };

  // ---- the walk ----

  for (let i = 0; i < words.length;) {
    const w = words[i]!;
    if (w.kind === "gap") {
      if (p && division === "DATA") (p as Work).records.missing(w.text);
      i++;
      continue;
    }
    if (w.kind !== "word") {
      i++;
      continue;
    }
    if (w.up === "EXEC") {
      i = exec(need(w), i);
      continue;
    }
    if (DIVISIONS.has(w.up) && words[i + 1]?.up === "DIVISION") {
      if (p) (p as Work).records.close();
      division = w.up === "ID" ? "IDENTIFICATION" : w.up;
      section = "";
      currentFile = lastItem = null;
      if (division !== "IDENTIFICATION") need(w);
      i += 2;
      if (division === "PROCEDURE") while (i < words.length && words[i]!.kind !== "stop") i++; // USING and RETURNING
      continue;
    }
    if (w.up === "PROGRAM-ID") {
      let k = i + 1;
      if (words[k]?.kind === "stop") k++;
      const name = words[k];
      let common = false;
      for (k++; k < words.length && words[k]!.kind !== "stop"; k++) common ||= words[k]!.up === "COMMON";
      if (name && name.kind !== "stop") p = open(programName(literalText(name.text)), w, common);
      division = "IDENTIFICATION";
      i = k;
      continue;
    }
    if (["FUNCTION-ID", "CLASS-ID", "INTERFACE-ID"].includes(w.up) && (division === "" || division === "IDENTIFICATION")) {
      miss(w.file, w.line, `${w.up}: a function or class is not read, nor anything after it in this file`);
      break;
    }
    if (w.up === "END" && words[i + 1]?.up === "PROGRAM") {
      if (p) finish();
      i += 2;
      while (i < words.length && words[i]!.kind !== "stop") i++;
      continue;
    }
    if (division === "ENVIRONMENT") {
      const at = need(w);
      if (w.up === "SELECT") i = select(at, i);
      else {
        if (w.up === "CURRENCY") {
          for (let k = i + 1; k < words.length && words[k]!.kind !== "stop" && k < i + 12; k++) {
            if (words[k]!.up === "SYMBOL" && words[k + 1]?.kind === "literal") at.records.symbols += literalText(words[k + 1]!.text).toUpperCase();
          }
        }
        i++;
      }
      continue;
    }
    if (division === "DATA") {
      const at = need(w);
      if (words[i + 1]?.up === "SECTION") {
        at.records.close();
        section = w.up;
        currentFile = lastItem = null;
        if (["SCREEN", "REPORT", "COMMUNICATION"].includes(section)) miss(w.file, w.line, `the ${section} SECTION is not read`);
        i += 2;
        continue;
      }
      if (["SCREEN", "REPORT", "COMMUNICATION"].includes(section)) {
        i++;
        continue;
      }
      if (w.up === "FD" || w.up === "SD") {
        at.records.close();
        currentFile = words[i + 1]?.up ?? null;
        const f = currentFile === null ? undefined : at.files.get(currentFile);
        if (f) f.sort = w.up === "SD";
        else miss(w.file, w.line, `${w.up} ${currentFile ?? ""} has no SELECT`);
        while (i < words.length && words[i]!.kind !== "stop") i++;
        continue;
      }
      if (isEntry(words, i)) {
        i = entry(at, i);
        continue;
      }
      miss(w.file, w.line, `"${w.text}" starts no data description this reader knows: it is skipped up to its period`);
      while (i < words.length && !["stop", "gap"].includes(words[i]!.kind) && words[i]!.up !== "EXEC" && words[i + 1]?.up !== "DIVISION") i++;
      continue;
    }
    if (division === "PROCEDURE" && p) statement(p, i);
    i++;
  }
  while (p) finish();
}
