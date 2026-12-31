// Reads SAP customer code kept in git in the abapGit layout: <name>.<type>[.<part>].<ext>,
// with "#" standing for the "/" of a namespace. No compiler and no SAP system: statements
// are matched by shape, so every guess that depends on runtime values is certain: false.
//
// Ids: class: interface: program: (reports and includes) function_group: function: cds:
// table: (tables, structures, classic views) type: domain: transaction: badi: user_exit:
// enhancement: plus exit_project: and impl: for what the repository implements them with.
// A unit whose kind starts "sap_" is SAP standard; "outside_" is customer named but not in
// the repository. Both are outside the repository; their file and line are the first use.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { type EstateFacts, type EstateLink, type EstateReader, type EstateUnit, MAX_BYTES } from "./types.ts";

type LinkKind = EstateLink["kind"];

interface Source { file: string; object: string; type: string; part: string; ext: string }

const LAYOUT = /^([^.]+)\.([a-z0-9]{4})(?:\.(.+))?\.(abap|xml|asddls|asdcls|asddlxs|asbdef|srvdsrv|baseinfo|json)$/;
const KNOWN_TYPES = /\.(clas|intf|prog|fugr|ddls|tabl|view|dtel|doma|ttyp|tran|enho|enhs|sxci|sxsd|cmod)\.(?:.+\.)?(abap|xml|asddls)$/;
const ABAPGIT_XML = /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<abapGit[\s>]/;

/** A file name alone is not evidence: `Main.view.xml` is also a SAPUI5 view. */
function isAbapGitXml(root: string, file: string): boolean {
  try {
    const path = join(root, file);
    return statSync(path).size <= MAX_BYTES && ABAPGIT_XML.test(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

function parseName(file: string): Source | null {
  const base = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
  const m = LAYOUT.exec(base);
  if (!m) return null;
  return { file, object: unescapeName(m[1]!), type: m[2]!, part: m[3] ?? "", ext: m[4]! };
}

function unescapeName(s: string): string {
  return s.replace(/#/g, "/").replace(/%23/g, "#").toUpperCase().trim();
}

// ---------------------------------------------------------------- names and origin

const SAP_NAMESPACES = new Set(["AIF", "BOBF", "BOFU", "IWBEP", "IWFND", "UI2", "UI5", "SAPAPO", "SAPSLL", "SCWM", "SCDL", "SAPTRX", "SDF", "ISDFPS", "DMO", "SAPQUERY", "BCV", "AFL", "ARBA"]);

function isSapName(name: string, ownNamespaces: ReadonlySet<string>): boolean {
  if (name.startsWith("/")) {
    const ns = name.slice(1, name.indexOf("/", 1));
    return !ownNamespaces.has(ns) && SAP_NAMESPACES.has(ns);
  }
  return !/^(?:[ZY]|L[ZY]|SAPL?[ZY]|MP9|SAPMP9)/.test(name);
}

// ---------------------------------------------------------------- output

class Facts {
  readonly units = new Map<string, EstateUnit>();
  readonly links: EstateLink[] = [];
  readonly fields: EstateFacts["fields"] = [];
  readonly unread: EstateFacts["unread"] = [];
  private readonly seen = new Set<string>();
  readonly ownNamespaces = new Set<string>();

  unit(id: string, kind: string, name: string, file: string, line: number): void {
    if (this.units.has(id)) return;
    this.units.set(id, { id, kind, name, file, line });
  }

  link(from: string, to: string, kind: LinkKind, file: string, line: number, certain: boolean): void {
    if (from === to) return;
    const key = `${from}|${to}|${kind}|${file}|${line}|${certain}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.links.push({ from, to, kind, file, line, certain });
  }

  skip(file: string, line: number | null, why: string): void {
    this.unread.push({ file, line, why });
  }

  // Run after every unit of the repository is declared: names the targets that are not.
  finish(): EstateFacts {
    const links: EstateLink[] = [];
    const elsewhere = new Set<string>();
    for (const l of this.links) {
      // A local class or interface with no unit is declared in another object or include: not a unit to invent.
      const local = /^(?:class|interface):(L(?:CL|IF|CX)_.*)$/.exec(l.to)?.[1];
      if (local && !this.units.has(l.to)) {
        const key = `${l.file}|${l.line}|${local}`;
        if (!elsewhere.has(key)) this.skip(l.file, l.line, `local class or interface ${local} is declared in another object or include: not linked`);
        elsewhere.add(key);
        continue;
      }
      links.push(l);
      if (this.units.has(l.to) || l.to.includes(":(")) continue;
      const cut = l.to.indexOf(":");
      const type = l.to.slice(0, cut);
      const name = l.to.slice(cut + 1);
      const origin = isSapName(name, this.ownNamespaces) ? "sap" : "outside";
      this.units.set(l.to, { id: l.to, kind: `${origin}_${type}`, name, file: l.file, line: l.line });
    }
    return { units: [...this.units.values()], links, fields: this.fields, unread: this.unread };
  }
}

// ---------------------------------------------------------------- ABAP statements

interface Statement {
  text: string; // upper case, single spaces, literals replaced by '<index>'
  lits: string[];
  lineAt(offset: number): number;
  line: number;
  start: number; // offset of the element's own text, after a chain head
}

function makeStatement(text: string, lits: string[], marks: number[], start: number): Statement {
  // marks is [offset, line, offset, line, ...] in rising offset order.
  return {
    text,
    lits,
    start,
    line: marks[1] ?? 1,
    lineAt(offset: number): number {
      let lo = 0;
      let hi = marks.length / 2 - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (marks[mid * 2]! <= offset) lo = mid;
        else hi = mid - 1;
      }
      return marks[lo * 2 + 1] ?? 1;
    },
  };
}

// Splits source into statements, expanding chains ("DATA: a, b." gives two).
function statements(source: string, onStatement: (s: Statement) => void, onSkip: (line: number, why: string) => void): void {
  const lines = source.split(/\r?\n/);
  let parts: string[] = [];
  let length = 0;
  let marks: number[] = [];
  let lits: string[] = [];
  let head: { text: string; line: number } | null = null;
  let depth = 0;
  let skipUntil = null as RegExp | null;
  // Template nesting: "t" is template text, a number is the brace depth of an embedded expression.
  const templates: ("t" | number)[] = [];
  let lineNo = 0;

  const push = (s: string): void => {
    if (s === " " && (length === 0 || parts[parts.length - 1]!.endsWith(" "))) return;
    if (marks.length === 0 || marks[marks.length - 1] !== lineNo) marks.push(length, lineNo);
    parts.push(s);
    length += s.length;
  };
  const reset = (): void => {
    parts = [];
    length = 0;
    marks = [];
    if (head) {
      parts = [head.text];
      length = head.text.length;
      marks = [0, head.line];
    }
  };
  const emit = (): void => {
    const text = parts.join("").trimEnd();
    if (text) {
      onStatement(makeStatement(text, lits, marks, head?.text.length ?? 0));
      if (/^METHOD .* BY DATABASE /.test(text)) {
        skipUntil = /^\s*ENDMETHOD\b/i;
        onSkip(marks[1] ?? lineNo, "database procedure (AMDP): SQLScript body not read; only its USING list");
      } else if (/^EXEC SQL\b/.test(text)) {
        skipUntil = /^\s*ENDEXEC\b/i;
        onSkip(marks[1] ?? lineNo, "native SQL (EXEC SQL) not read");
      }
    }
  };

  for (let n = 0; n < lines.length; n++) {
    lineNo = n + 1;
    const line = lines[n]!;
    if (skipUntil) {
      if (!skipUntil.test(line)) continue;
      skipUntil = null;
    }
    if (line.startsWith("*")) continue;
    push(" ");
    let i = 0;
    let plain = 0; // start of the pending run of ordinary characters
    const flush = (end: number): void => {
      if (end > plain) push(line.slice(plain, end).toUpperCase());
    };
    while (i < line.length) {
      const c = line[i]!;
      const top = templates[templates.length - 1];
      if (top === "t") {
        if (c === "\\") i += 2;
        else if (c === "{") { templates.push(0); push(" "); i++; plain = i; }
        else if (c === "|") { templates.pop(); i++; plain = i; }
        else i++;
        continue;
      }
      if (c === "'" || c === "`") {
        flush(i);
        let j = i + 1;
        let value = "";
        let from = j;
        for (;;) {
          const q = line.indexOf(c, j);
          if (q < 0) { value += line.slice(from); j = line.length; onSkip(lineNo, "unterminated literal"); break; }
          if (line[q + 1] === c) { value += line.slice(from, q + 1); j = q + 2; from = j; continue; }
          value += line.slice(from, q);
          j = q + 1;
          break;
        }
        push(`'${lits.push(value) - 1}'`);
        i = plain = j;
        continue;
      }
      if (c === '"') { flush(i); i = plain = line.length; break; }
      if (c === "|") { flush(i); push(" "); templates.push("t"); i++; plain = i; continue; }
      if (typeof top === "number") {
        if (c === "{") templates[templates.length - 1] = top + 1;
        else if (c === "}") {
          if (top === 0) { flush(i); templates.pop(); push(" "); i++; plain = i; continue; }
          templates[templates.length - 1] = top - 1;
        }
        i++;
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")") depth = Math.max(0, depth - 1);
      if (c === ".") {
        flush(i);
        emit();
        head = null;
        depth = 0;
        lits = [];
        reset();
        i++; plain = i;
        continue;
      }
      if (c === ":" && !head) {
        flush(i);
        const text = parts.join("").trimEnd();
        head = { text: text ? `${text} ` : "", line: marks[1] ?? lineNo };
        reset();
        i++; plain = i;
        continue;
      }
      if (c === "," && head && depth === 0) {
        flush(i);
        emit();
        reset();
        i++; plain = i;
        continue;
      }
      if (c === " " || c === "\t") { flush(i); push(" "); i++; plain = i; continue; }
      if (c === "!") { flush(i); i++; plain = i; continue; }
      i++;
    }
    flush(line.length);
    if (templates[templates.length - 1] === "t") { templates.length = 0; onSkip(lineNo, "unterminated string template"); }
  }
  if (parts.join("").trim() !== (head ? (head as { text: string }).text.trim() : "")) onSkip(marks[1] ?? lineNo, "statement with no closing period");
}

// ---------------------------------------------------------------- repository index

interface Index {
  classes: Set<string>;
  interfaces: Set<string>;
  programs: Map<string, string>; // program or include name -> unit id
  ddic: Set<string>; // tables, structures, views
  types: Set<string>;
  cds: Map<string, string>; // entity or SQL view name -> unit id
}

interface Scope {
  refs: Map<string, Set<string>>; // variable -> declared REF TO types
  vars: Set<string>;
  params: Set<string>; // method and FORM parameters
  localTypes: Set<string>;
}

const BUILTIN = new Set("C N D T X P I F B S STRING XSTRING DECFLOAT16 DECFLOAT34 INT8 UTCLONG ANY DATA TABLE OBJECT SIMPLE CLIKE CSEQUENCE NUMERIC XSEQUENCE STANDARD SORTED HASHED INDEX REF LINE RANGE SY SYST ABAP_BOOL".split(" "));
const ITAB_PREFIX = /^(?:IT|LT|GT|MT|ET|CT|RT|ST|IS|LS|GS|MS|ES|CS|RS|LV|GV|MV|IV|EV|CV|RV|WA)_/;
const DECLARING = /^(?:DATA|CLASS-DATA|TYPES|CONSTANTS|STATICS|PARAMETERS|METHODS|CLASS-METHODS|FIELD-SYMBOLS|FORM|EVENTS|CLASS-EVENTS|CREATE DATA|SELECT-OPTIONS|TABLES)\b/;

function declare(s: Statement, scope: Scope): void {
  const t = s.text;
  for (const m of t.matchAll(/(?<![A-Z0-9_\/<])(<?[A-Z0-9_\/]+>?)\)? TYPE REF TO ([A-Z0-9_\/]+)(?![A-Z0-9_\/=-])/g)) {
    let set = scope.refs.get(m[1]!);
    if (!set) scope.refs.set(m[1]!, (set = new Set()));
    set.add(m[2]!);
  }
  let m = /^(?:DATA|CLASS-DATA|STATICS|CONSTANTS|PARAMETERS|FIELD-SYMBOLS) (?:BEGIN OF )?(<?[A-Z0-9_\/]+>?)/.exec(t);
  if (m) scope.vars.add(m[1]!);
  for (const v of t.matchAll(/(?<![A-Z0-9_\/])(?:DATA|FINAL|FIELD-SYMBOL)\((<?[A-Z0-9_\/]+>?)\)/g)) scope.vars.add(v[1]!);
  for (const v of t.matchAll(/(?<![A-Z0-9_\/])VALUE\(([A-Z0-9_\/]+)\) TYPE/g)) scope.vars.add(v[1]!);
  if (/^(?:FORM|METHODS|CLASS-METHODS) /.test(t)) {
    for (const v of t.matchAll(/(?<![A-Z0-9_\/])([A-Z0-9_\/]+)\)? (?:TYPE|LIKE|STRUCTURE) /g)) scope.params.add(v[1]!);
    for (const v of t.matchAll(/ (?:USING|CHANGING|TABLES) ([A-Z0-9_\/]+)(?![A-Z0-9_\/(])/g)) scope.params.add(v[1]!);
  }
  // DEFERRED, LOAD and LOCAL FRIENDS only mention an object that is defined elsewhere.
  m = /^TYPES (?:BEGIN OF )?([A-Z0-9_\/]+)/.exec(t) ?? /^(?:CLASS|INTERFACE) ([A-Z0-9_\/]+) (?!.*\b(?:PUBLIC|DEFERRED|LOAD|LOCAL FRIENDS)\b)/.exec(`${t} `);
  if (m) scope.localTypes.add(m[1]!);
  m = /^(?:CREATE OBJECT) ([A-Z0-9_\/]+) TYPE ([A-Z0-9_\/]+)/.exec(t) ?? /^(?:(?:DATA|FINAL)\()?([A-Z0-9_\/]+)\)? = NEW ([A-Z0-9_\/]+)\(/.exec(t);
  // An inline DATA( declares its own variable, whatever another of the same name was declared as.
  if (m && (/^(?:DATA|FINAL)\(/.test(t) || !scope.refs.has(m[1]!))) scope.refs.set(m[1]!, new Set([...(scope.refs.get(m[1]!) ?? []), m[2]!]));
}

// ---------------------------------------------------------------- ABAP links

interface Context {
  out: Facts;
  index: Index;
  scope: Scope;
  from: string;
  file: string;
  program: string; // main program name, for CALL CUSTOMER-FUNCTION
  unresolved: { count: number; line: number };
}

function classOrInterface(name: string, index: Index): string {
  if (index.interfaces.has(name)) return `interface:${name}`;
  if (index.classes.has(name)) return `class:${name}`;
  return /(?:^|\/)[ZY]?IF_/.test(name) ? `interface:${name}` : `class:${name}`;
}

// The BAdI behind a classic BAdI interface name, or null.
function badiOfInterface(name: string): string | null {
  const m = /^((?:\/[A-Z0-9_]+\/)?)IF_EX_(.+)$/.exec(name);
  return m ? `badi:${m[1]}${m[2]}` : null;
}

function typeTarget(name: string, ctx: Context): { id: string; certain: boolean } | null {
  const { index, scope } = ctx;
  if (BUILTIN.has(name) || scope.localTypes.has(name)) return null;
  if (index.ddic.has(name)) return { id: `table:${name}`, certain: true };
  if (index.cds.has(name)) return { id: index.cds.get(name)!, certain: true };
  if (index.types.has(name)) return { id: `type:${name}`, certain: true };
  if (index.classes.has(name) || index.interfaces.has(name)) return { id: classOrInterface(name, index), certain: true };
  if (/^(?:L[CI]L?_|LTY_|TY_|T_|TT_|TS_|GTY_|MTY_)/.test(name) || scope.vars.has(name)) return null;
  // A plain name the repository does not define: a dictionary type, or a type inherited from elsewhere.
  return { id: `type:${name}`, certain: false };
}

function sqlSource(name: string, index: Index): string {
  return index.cds.get(name) ?? (!index.ddic.has(name) && /^[ICRPA]_/.test(name) ? `cds:${name}` : `table:${name}`);
}

// A dynamic "(name)" operand, with a literal inside it put back.
function dynamic(s: Statement, token: string): string {
  return token.replace(/^\('(\d+)'\)$/, (_, n: string) => `(${(s.lits[Number(n)] ?? "").toUpperCase().trim()})`);
}

function links(s: Statement, ctx: Context): void {
  const { out, index, scope, from, file } = ctx;
  const t = s.text;
  const at = (i: number): number => s.lineAt(Math.max(i, s.start));
  const add = (to: string, kind: LinkKind, i = 0, certain = true): void => out.link(from, to, kind, file, at(i), certain);
  const lit = (token: string): string | null => {
    const m = /^'(\d+)'$/.exec(token);
    return m ? (s.lits[Number(m[1])] ?? "").toUpperCase().trim() : null;
  };
  // A name operand: a literal is certain; a variable or (expression) is not.
  const named = (type: string, token: string, kind: LinkKind): void => {
    const value = lit(token);
    if (value !== null) add(`${type}:${value}`, kind);
    else add(`${type}:(${token.replace(/[()]/g, "")})`, kind, 0, false);
  };
  const bare = (type: string, token: string, kind: LinkKind, i = 0): void => {
    if (token.startsWith("(")) add(`${type}:${dynamic(s, token)}`, kind, i, false);
    else add(`${type}:${token}`, kind, i);
  };
  const refTypes = (v: string): string[] => [...(scope.refs.get(v) ?? [])].filter((n) => !scope.localTypes.has(n));
  let m: RegExpExecArray | null;

  if ((m = /^CALL FUNCTION ([^ ]+)/.exec(t))) {
    const value = lit(m[1]!);
    if (value !== null && /^EXIT_SAP/.test(value)) add(`user_exit:${value}`, "calls");
    else named("function", m[1]!, "calls");
  } else if ((m = /^CALL CUSTOMER-FUNCTION ([^ ]+)/.exec(t))) {
    add(`user_exit:EXIT_${ctx.program}_${lit(m[1]!) ?? m[1]}`, "calls");
  } else if ((m = /^CALL (?:TRANSACTION) ([^ ]+)/.exec(t)) || (m = /^LEAVE TO TRANSACTION ([^ ]+)/.exec(t))) {
    named("transaction", m[1]!, "runs");
  } else if ((m = /^SUBMIT (\([^ )]+\)|[A-Z0-9_\/]+)/.exec(t))) {
    bare("program", m[1]!, "runs");
  } else if ((m = /^PERFORM (\([^ )]+\)|[A-Z0-9_\/-]+)(?:\(([A-Z0-9_\/]+)\))?/.exec(t))) {
    const external = / IN PROGRAM (\([^ )]+\)|[A-Z0-9_\/-]+)/.exec(t);
    const program = external?.[1] ?? m[2];
    const dynamicForm = m[1]!.startsWith("(");
    if (program) add(index.programs.get(program) ?? `program:${dynamic(s, program)}`, "calls", 0, !dynamicForm && !program.startsWith("("));
    else if (dynamicForm) add(`form:${dynamic(s, m[1]!)}`, "calls", 0, false);
  } else if ((m = /^INCLUDE (?!TYPE |STRUCTURE )([A-Z0-9_\/<>]+)/.exec(t))) {
    add(index.programs.get(m[1]!) ?? `program:${m[1]}`, "includes");
  } else if ((m = /^INCLUDE (?:TYPE|STRUCTURE) ([A-Z0-9_\/]+)/.exec(t))) {
    const target = typeTarget(m[1]!, ctx);
    if (target) add(target.id, "includes", 0, target.certain);
  } else if ((m = /^(?:CLASS [A-Z0-9_\/]+ DEFINITION .*?)\bINHERITING FROM ([A-Z0-9_\/]+)/.exec(t))) {
    if (!scope.localTypes.has(m[1]!)) add(`class:${m[1]}`, "includes");
  } else if ((m = /^INTERFACES ([A-Z0-9_\/]+)/.exec(t))) {
    const badi = badiOfInterface(m[1]!);
    if (badi) add(badi, "includes");
    else if (!scope.localTypes.has(m[1]!)) add(`interface:${m[1]}`, "includes");
  } else if ((m = /^GET BADI (?:ME->)?([A-Z0-9_\/]+)(?: TYPE (\([^ )]+\)))?/.exec(t))) {
    const types = refTypes(m[1]!);
    if (m[2]) add(`badi:${dynamic(s, m[2])}`, "calls", 0, false);
    else if (types.length) for (const n of types) add(`badi:${n}`, "calls", 0, types.length === 1);
    else add(`badi:(${m[1]})`, "calls", 0, false);
  } else if ((m = /^CALL BADI (?:ME->)?([A-Z0-9_\/]+)->/.exec(t))) {
    const types = refTypes(m[1]!);
    if (types.length) for (const n of types) add(`badi:${n}`, "calls", 0, types.length === 1);
    else add(`badi:(${m[1]})`, "calls", 0, false);
  } else if ((m = /^ENHANCEMENT-(?:POINT|SECTION) ([A-Z0-9_\/]+) SPOTS ([A-Z0-9_\/ ]+)/.exec(t))) {
    for (const spot of m[2]!.split(" ")) {
      if (spot === "STATIC" || spot === "INCLUDE") break;
      if (spot) add(`enhancement:${spot}`, "includes");
    }
  } else if ((m = /^ENHANCEMENT \d+ ([A-Z0-9_\/]+)/.exec(t))) {
    add(`enhancement:${m[1]}`, "includes");
  } else if ((m = /^FORM (USEREXIT_[A-Z0-9_]+)/.exec(t))) {
    add(`user_exit:${m[1]}`, "includes");
  } else if ((m = /^METHOD .* BY DATABASE .* USING (.+)$/.exec(t))) {
    // The procedure may read or write them; the direction is inside the unread body.
    for (const name of m[1]!.split(" ")) if (name && !name.includes("=>")) add(sqlSource(name, index), "reads", 0, false);
  } else if (/^(?:GENERATE (?:SUBROUTINE POOL|REPORT)|INSERT REPORT)\b/.test(t)) {
    out.skip(file, at(0), "code generated at run time: its calls and tables cannot be known");
  } else if (/^DEFINE /.test(t)) {
    out.skip(file, at(0), "macro definition: not expanded, so uses of the macro show nothing");
  }

  if (/CL_EXITHANDLER=>GET_INSTANCE/.test(t)) {
    const v = /\bINSTANCE = ([A-Z0-9_\/]+)/.exec(t)?.[1];
    const badis = v ? refTypes(v).map(badiOfInterface).filter((b): b is string => b !== null) : [];
    if (badis.length) for (const b of badis) add(b, "calls", 0, badis.length === 1);
    else add(`badi:(${v ?? "INSTANCE"})`, "calls", 0, false);
  }

  tableAccess(t, s, ctx, add);

  // Static components: a call when followed by "(", otherwise a use of the definition.
  const callMethod = /^CALL METHOD /.test(t);
  for (const x of t.matchAll(/(?<![A-Z0-9_\/])([A-Z0-9_\/]+)=>([A-Z0-9_\/~]+)(\()?/g)) {
    const name = x[1]!;
    if (scope.localTypes.has(name)) continue;
    add(classOrInterface(name, index), x[3] || (callMethod && x.index === 12) ? "calls" : "includes", x.index);
  }
  for (const x of t.matchAll(/(?<![A-Z0-9_\/)])(\((?:[A-Z0-9_\/-]+|'\d+')\))=>/g)) add(`class:${dynamic(s, x[1]!)}`, "calls", x.index, false);
  for (const x of t.matchAll(/(?<![A-Z0-9_\/)])([A-Z0-9_\/]+)=>\((?:[A-Z0-9_\/-]+|'\d+')\)/g)) {
    if (!scope.localTypes.has(x[1]!)) add(`class:${x[1]}`, "calls", x.index, false);
  }
  for (const x of t.matchAll(/->(\((?:[A-Z0-9_\/-]+|'\d+')\))/g)) add(`method:${dynamic(s, x[1]!)}`, "calls", x.index, false);
  if ((m = /^CALL METHOD (\((?:[A-Z0-9_\/-]+|'\d+')\))(?= |$)/.exec(t))) add(`method:${dynamic(s, m[1]!)}`, "calls", 0, false);

  // Instance calls, resolved through the declared type of the reference.
  // The target is only looked ahead at, so each link of "a->b->c( )" is seen.
  for (const x of t.matchAll(/(?<![A-Z0-9_\/])([A-Z0-9_\/]+|<[A-Z0-9_]+>)(?=->([A-Z0-9_\/~]+)(\()?)/g)) {
    if (!x[3] && !callMethod) continue;
    const method = x[2]!;
    const tilde = method.indexOf("~");
    const i = x.index;
    if (tilde > 0) {
      const name = method.slice(0, tilde);
      if (!scope.localTypes.has(name)) add(badiOfInterface(name) ?? `interface:${name}`, "calls", i);
      continue;
    }
    const owner = x[1]!;
    if (owner === "SUPER" || owner === "ME") continue;
    // A component of another reference or class has no type known here; "me->x" is this object's own.
    const before = t.slice(Math.max(0, i - 4), i);
    const component = /(?:->|=>)$/.test(before) && before !== "ME->";
    const declared = component ? [] : [...(scope.refs.get(owner) ?? [])];
    const types = declared.filter((n) => !scope.localTypes.has(n));
    if (!declared.length) {
      if (ctx.unresolved.count++ === 0) ctx.unresolved.line = at(i);
      continue;
    }
    for (const n of types) add(badiOfInterface(n) ?? classOrInterface(n, index), "calls", i, types.length === 1);
  }

  // A call on the result of another call: the returned type is not known.
  for (const x of t.matchAll(/\)->[A-Z0-9_\/]+\(/g)) {
    if (ctx.unresolved.count++ === 0) ctx.unresolved.line = at(x.index);
  }

  for (const x of t.matchAll(/(?<![A-Z0-9_\/-])NEW ([A-Z0-9_\/]+)\(/g)) {
    const name = x[1]!;
    if (!BUILTIN.has(name) && !scope.localTypes.has(name) && (index.classes.has(name) || /(?:^|\/)[ZY]?C[LX]_/.test(name))) add(`class:${name}`, "calls", x.index);
  }
  if ((m = /^CREATE OBJECT ([A-Z0-9_\/<>-]+)(?: TYPE (\([^ )]+\)|[A-Z0-9_\/]+))?/.exec(t))) {
    if (m[2]) {
      if (!scope.localTypes.has(m[2])) bare("class", m[2], "calls");
    } else {
      const types = refTypes(m[1]!.replace(/^ME->/, ""));
      for (const n of types) add(classOrInterface(n, index), "calls", 0, types.length === 1);
    }
  }
  for (const x of t.matchAll(/(?<![A-Z0-9_\/-])(?:CAST|CATCH(?: BEFORE UNWIND)?|RAISE (?:RESUMABLE )?EXCEPTION (?:TYPE|NEW)|RAISING) ([A-Z0-9_\/]+)/g)) {
    const name = x[1]!;
    if (/(?:^|\/)[ZY]?(?:CX|IF|CL)_/.test(name) && !scope.localTypes.has(name)) add(classOrInterface(name, index), "includes", x.index);
  }

  if ((m = /^TABLES ([A-Z0-9_\/]+)/.exec(t))) add(sqlSource(m[1]!, index), "includes");
  else if ((m = /^SELECT-OPTIONS [A-Z0-9_]+ FOR ([A-Z0-9_\/]+)-/.exec(t))) {
    if (!scope.vars.has(m[1]!)) add(`table:${m[1]}`, "includes");
  } else if (DECLARING.test(t)) {
    if ((m = /^CREATE DATA .* TYPE (?:.* OF )?(\([^ )]+\))/.exec(t))) add(`type:${dynamic(s, m[1]!)}`, "includes", 0, false);
    for (const x of t.matchAll(/(?<![A-Z0-9_\/-])(TYPE|LIKE) (REF TO |(?:(?:STANDARD|SORTED|HASHED) )?TABLE OF (?:REF TO )?|RANGE OF |LINE OF )?([A-Z0-9_\/]+)(-|=>)?/g)) {
      const name = x[3]!;
      const like = x[1] === "LIKE";
      if (x[4] === "=>" || (like && (scope.vars.has(name) || scope.params.has(name)))) continue;
      const target = typeTarget(name, ctx);
      if (!target) continue;
      const isRef = x[2]?.includes("REF TO") ?? false;
      const id = isRef && target.id.startsWith("type:") && /(?:^|\/)[ZY]?(?:CL|IF|CX)_/.test(name) ? classOrInterface(name, index) : target.id;
      add(badiOfInterface(name) ?? id, "includes", x.index, target.certain || (!like && (isRef || x[4] === "-")));
    }
  }
}

function tableAccess(t: string, s: Statement, ctx: Context, add: (to: string, kind: LinkKind, i?: number, certain?: boolean) => void): void {
  const { index, scope } = ctx;
  let m: RegExpExecArray | null;
  const table = (token: string, kind: LinkKind, i: number, certain = true): void => {
    if (token.startsWith("(")) add(`table:${dynamic(s, token)}`, kind, i, false);
    else add(sqlSource(token, index), kind, i, certain);
  };
  // MODIFY and DELETE also change internal tables, so only a known name is certain.
  const known = (name: string): boolean => index.ddic.has(name) || index.cds.has(name);
  const isDb = (name: string): boolean =>
    name.startsWith("(") || index.ddic.has(name) || index.cds.has(name) || (!scope.vars.has(name) && !scope.params.has(name) && !ITAB_PREFIX.test(name));
  const NAME = "(\\([^ ()]+\\)|[A-Z0-9_\\/]+)";

  if (/^(?:SELECT |WITH |OPEN CURSOR )/.test(t) || /\( ?SELECT /.test(t)) {
    const start = /^(?:SELECT |WITH |OPEN CURSOR )/.test(t) ? 0 : t.search(/\( ?SELECT /);
    const source = new RegExp(`(?<![A-Z0-9_\\/-])(?:FROM|JOIN) (?:\\( )*${NAME}(?![A-Z0-9_\\/<>~-])`, "g");
    source.lastIndex = start;
    for (let x = source.exec(t); x; x = source.exec(t)) table(x[1]!, "reads", x.index);
  }

  const skip = "(?:CLIENT SPECIFIED )?(?:CONNECTION [^ ]+ )?";
  if ((m = new RegExp(`^INSERT (?:INTO )?${NAME} ${skip}(?:FROM|VALUES)\\b`).exec(t))) {
    if (m[1] !== "TABLE" && isDb(m[1]!)) table(m[1]!, "writes", 0);
  } else if ((m = new RegExp(`^UPDATE ${NAME} ${skip}(?:SET|FROM)\\b`).exec(t))) {
    table(m[1]!, "writes", 0);
  } else if ((m = new RegExp(`^MODIFY ${NAME} ${skip}FROM\\b`).exec(t))) {
    if (!/ (?:INDEX|TRANSPORTING|WHERE|USING KEY) /.test(t) && isDb(m[1]!)) table(m[1]!, "writes", 0, known(m[1]!));
  } else if ((m = new RegExp(`^DELETE FROM ${NAME}(?![A-Z0-9_\\/<>~-])`).exec(t))) {
    if (!/^(?:MEMORY|SHARED|DATABASE)$/.test(m[1]!)) table(m[1]!, "writes", 0);
  } else if ((m = new RegExp(`^DELETE ${NAME} ${skip}FROM\\b`).exec(t))) {
    if (m[1] !== "TABLE" && !/ TO /.test(t) && isDb(m[1]!)) table(m[1]!, "writes", 0, known(m[1]!));
  } else if ((m = /^(READ|MODIFY) ENTIT(?:Y|IES)(?: IN LOCAL MODE)?(?: OF)? ([A-Z0-9_\/]+)/.exec(t))) {
    add(index.cds.get(m[2]!) ?? `cds:${m[2]}`, m[1] === "READ" ? "reads" : "writes");
  } else if ((m = /^(IMPORT .* FROM|EXPORT .* TO|DELETE FROM) DATABASE ([A-Z0-9_\/]+)\(/.exec(t))) {
    add(`table:${m[2]}`, m[1]!.startsWith("IMPORT") ? "reads" : "writes");
  }
}

// ---------------------------------------------------------------- XML

function decode(s: string): string {
  return s.replace(/&(lt|gt|quot|apos|amp|#39);/g, (_, e: string) => (e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? '"' : e === "amp" ? "&" : "'"));
}

function tagValue(xml: string, name: string): string {
  const open = `<${name}>`;
  const a = xml.indexOf(open);
  if (a < 0) return "";
  const b = xml.indexOf(`</${name}>`, a + open.length);
  return b < 0 ? "" : decode(xml.slice(a + open.length, b)).trim();
}

function blocks(xml: string, name: string): { body: string; line: number }[] {
  const out: { body: string; line: number }[] = [];
  const open = `<${name}>`;
  const close = `</${name}>`;
  let line = 1;
  let counted = 0;
  for (let a = xml.indexOf(open); a >= 0; ) {
    const b = xml.indexOf(close, a);
    if (b < 0) break;
    for (let n = xml.indexOf("\n", counted); n >= 0 && n < a; n = xml.indexOf("\n", n + 1)) line++;
    counted = a;
    out.push({ body: xml.slice(a + open.length, b), line });
    a = xml.indexOf(open, b + close.length);
  }
  return out;
}

function lineOfTag(xml: string, name: string): number {
  const at = xml.indexOf(`<${name}>`);
  return at < 0 ? 1 : xml.slice(0, at).split("\n").length;
}

// ---------------------------------------------------------------- dictionary

interface Elementary { datatype: string; length: number; intlen: number | null }
interface TableField { name: string; rollname: string; include: string; type: Elementary | null; checktable: string; line: number; comptype: string }
interface TableDef { file: string; fields: TableField[] }
interface Dictionary {
  tables: Map<string, TableDef>;
  elements: Map<string, Elementary | { domain: string }>;
  domains: Map<string, Elementary>;
  sizes: Map<string, { bytes: number | null; align: number }>;
}

function elementary(body: string): Elementary | null {
  const datatype = tagValue(body, "DATATYPE");
  if (!datatype) return null;
  const intlen = tagValue(body, "INTLEN");
  return { datatype, length: Number(tagValue(body, "LENG")) || 0, intlen: intlen ? Number(intlen) : null };
}

// Work area bytes and alignment on a Unicode system.
function measure(e: Elementary): { bytes: number | null; align: number } {
  const n = e.length;
  switch (e.datatype) {
    case "CHAR": case "NUMC": case "CLNT": case "LANG": case "CUKY": case "UNIT": case "ACCP": case "LCHR":
      return { bytes: e.intlen ?? (n ? n * 2 : null), align: 2 };
    case "DATS": return { bytes: 16, align: 2 };
    case "TIMS": return { bytes: 12, align: 2 };
    case "DEC": case "CURR": case "QUAN": return { bytes: e.intlen ?? (n ? Math.floor(n / 2) + 1 : null), align: 1 };
    case "RAW": case "LRAW": return { bytes: e.intlen ?? (n || null), align: 1 };
    case "INT1": return { bytes: 1, align: 1 };
    case "INT2": return { bytes: 2, align: 2 };
    case "INT4": return { bytes: 4, align: 4 };
    case "INT8": case "FLTP": case "UTCLONG": case "UTCL": case "D16N": case "D16D": case "D16R": case "D16S": return { bytes: 8, align: 8 };
    case "D34N": case "D34D": case "D34R": case "D34S": return { bytes: 16, align: 8 };
    default: return { bytes: null, align: 1 };
  }
}

function resolveType(field: TableField, dict: Dictionary): Elementary | null {
  if (field.type) return field.type;
  const element = dict.elements.get(field.rollname);
  if (!element) return null;
  return "domain" in element ? (dict.domains.get(element.domain) ?? null) : element;
}

// Total size of a structure, needed where it is nested; memoised, and a cycle is unknown.
function sizeOf(name: string, dict: Dictionary, depth = 0): { bytes: number | null; align: number } {
  const had = dict.sizes.get(name);
  if (had) return had;
  const def = dict.tables.get(name);
  const unknown = { bytes: null, align: 1 };
  if (!def || depth > 40) return unknown;
  dict.sizes.set(name, unknown);
  let offset: number | null = 0;
  let align = 1;
  for (const f of def.fields) {
    const nested = f.include || (f.comptype === "S" ? f.rollname : "");
    const type = nested ? null : resolveType(f, dict);
    const size: { bytes: number | null; align: number } = nested ? sizeOf(nested, dict, depth + 1) : type ? measure(type) : unknown;
    align = Math.max(align, size.align);
    offset = offset === null || size.bytes === null ? null : Math.ceil(offset / size.align) * size.align + size.bytes;
  }
  const result = { bytes: offset === null ? null : Math.ceil(offset / align) * align, align };
  dict.sizes.set(name, result);
  return result;
}

function tableFields(name: string, dict: Dictionary, out: Facts): void {
  const unit = `table:${name}`;
  let offset: number | null = 0;
  const place = (size: { bytes: number | null; align: number }): number | null => {
    if (offset === null) return null;
    const start: number = Math.ceil(offset / size.align) * size.align;
    offset = size.bytes === null ? null : start + size.bytes;
    return size.bytes === null && size.align === 1 ? null : start;
  };
  const walk = (def: TableDef, chain: Set<string>): void => {
    for (const f of def.fields) {
      if (f.include) {
        const inner = dict.tables.get(f.include);
        const size = sizeOf(f.include, dict);
        if (inner && !chain.has(f.include) && chain.size < 40) {
          if (offset !== null) offset = Math.ceil(offset / size.align) * size.align;
          const start: number | null = offset;
          chain.add(f.include);
          walk(inner, chain);
          chain.delete(f.include);
          offset = start === null || size.bytes === null ? null : start + size.bytes;
        } else {
          out.fields.push({ unit, name: f.name, type: f.include, offset: place(size), bytes: size.bytes, file: def.file, line: f.line });
        }
        continue;
      }
      const type = f.comptype === "S" ? null : resolveType(f, dict);
      const size = f.comptype === "S" ? sizeOf(f.rollname, dict) : type ? measure(type) : { bytes: null, align: 1 };
      const label = f.rollname || (type ? `${type.datatype}(${type.length})` : "");
      out.fields.push({ unit, name: f.name, type: label, offset: place(size), bytes: size.bytes, file: def.file, line: f.line });
    }
  };
  const def = dict.tables.get(name);
  if (def) walk(def, new Set([name]));
}

function readTable(src: Source, xml: string, out: Facts, dict: Dictionary): void {
  const unit = `table:${src.object}`;
  const tabclass = tagValue(xml, "TABCLASS");
  out.unit(unit, tabclass === "INTTAB" ? "structure" : tabclass === "APPEND" ? "append_structure" : "table", src.object, src.file, 1);
  const base = tagValue(xml, "SQLTAB");
  if (tabclass === "APPEND" && base) out.link(unit, `table:${base}`, "includes", src.file, lineOfTag(xml, "SQLTAB"), true);
  const fields: TableField[] = [];
  for (const b of blocks(xml, "DD03P")) {
    const name = tagValue(b.body, "FIELDNAME");
    const include = name.startsWith(".INCLU") || name === ".APPEND" ? tagValue(b.body, "PRECFIELD") : "";
    if (!name || (name.startsWith(".") && !include)) continue;
    const comptype = tagValue(b.body, "COMPTYPE");
    const field: TableField = { name, rollname: tagValue(b.body, "ROLLNAME"), include, type: elementary(b.body), checktable: tagValue(b.body, "CHECKTABLE"), line: b.line, comptype };
    fields.push(field);
    if (include) out.link(unit, `table:${include}`, "includes", src.file, b.line, true);
    else if (field.rollname) out.link(unit, `${comptype === "S" ? "table" : "type"}:${field.rollname}`, "includes", src.file, b.line, true);
    if (field.checktable && field.checktable !== "*") out.link(unit, `table:${field.checktable}`, "reads", src.file, b.line, true);
  }
  dict.tables.set(src.object, { file: src.file, fields });
}

function readXml(src: Source, xml: string, out: Facts, dict: Dictionary): void {
  const name = src.object;
  const link = (from: string, to: string, kind: LinkKind, tag: string, line?: number): void => {
    out.link(from, to, kind, src.file, line ?? lineOfTag(xml, tag), true);
  };
  switch (src.type) {
    case "tabl":
      readTable(src, xml, out, dict);
      return;
    case "view": {
      out.unit(`table:${name}`, "view", name, src.file, 1);
      for (const b of blocks(xml, "DD26V")) {
        const base = tagValue(b.body, "TABNAME");
        if (base) link(`table:${name}`, `table:${base}`, "reads", "DD26V", b.line);
      }
      for (const b of blocks(xml, "DD27P")) {
        const field = tagValue(b.body, "VIEWFIELD");
        if (field) out.fields.push({ unit: `table:${name}`, name: field, type: `${tagValue(b.body, "TABNAME")}-${tagValue(b.body, "FIELDNAME")}`, offset: null, bytes: null, file: src.file, line: b.line });
      }
      return;
    }
    case "dtel": {
      out.unit(`type:${name}`, "data_element", name, src.file, 1);
      const domain = tagValue(xml, "DOMNAME");
      const own = elementary(xml);
      if (domain) {
        dict.elements.set(name, own ?? { domain });
        link(`type:${name}`, `domain:${domain}`, "includes", "DOMNAME");
      } else if (own) dict.elements.set(name, own);
      return;
    }
    case "doma": {
      out.unit(`domain:${name}`, "domain", name, src.file, 1);
      const own = elementary(xml);
      if (own) dict.domains.set(name, own);
      const values = tagValue(xml, "ENTITYTAB");
      if (values) link(`domain:${name}`, `table:${values}`, "reads", "ENTITYTAB");
      return;
    }
    case "ttyp": {
      out.unit(`type:${name}`, "table_type", name, src.file, 1);
      const row = tagValue(xml, "ROWTYPE");
      const kind = tagValue(xml, "ROWKIND");
      if (row) link(`type:${name}`, `${kind === "S" ? "table" : kind === "R" ? "class" : "type"}:${row}`, "includes", "ROWTYPE");
      return;
    }
    case "tran": {
      const code = tagValue(xml, "TCODE") || name;
      out.unit(`transaction:${code}`, "transaction", code, src.file, 1);
      const program = tagValue(xml, "PGMNA");
      if (program) link(`transaction:${code}`, `program:${program}`, "runs", "PGMNA");
      else out.skip(src.file, null, "transaction names no program (parameter or variant transaction): target not read");
      return;
    }
    case "sxci": {
      const id = `impl:${name}`;
      out.unit(id, "badi_implementation", name, src.file, 1);
      const badi = tagValue(xml, "EXIT_NAME");
      const cls = tagValue(xml, "IMP_CLASS");
      if (badi) link(id, `badi:${badi}`, "includes", "EXIT_NAME");
      else out.skip(src.file, null, "BAdI implementation with no EXIT_NAME");
      if (cls) link(id, `class:${cls}`, "calls", "IMP_CLASS");
      return;
    }
    case "enho": {
      const id = `impl:${name}`;
      out.unit(id, "enhancement_implementation", name, src.file, 1);
      let found = false;
      for (const [tags, type, kind] of [
        [["BADI_NAME"], "badi", "includes"],
        [["SPOT_NAME", "ENHSPOT"], "enhancement", "includes"],
        [["IMPL_CLASS"], "class", "calls"],
        [["ORG_OBJ_NAME", "ORIGINAL_OBJECT", "PROGRAMNAME"], "enhancement", "includes"],
      ] as const) {
        for (const tag of tags) {
          for (const b of blocks(xml, tag)) {
            const value = decode(b.body).trim();
            if (!value || value.includes("<")) continue;
            link(id, `${type}:${value}`, kind, tag, b.line);
            found = true;
          }
        }
      }
      if (!found) out.skip(src.file, null, "enhancement implementation: no BAdI, spot, class or enhanced object recognised");
      return;
    }
    case "enhs":
      out.unit(`enhancement:${name}`, "enhancement_spot", name, src.file, 1);
      for (const b of blocks(xml, "BADI_NAME")) out.unit(`badi:${b.body.trim()}`, "badi_definition", b.body.trim(), src.file, b.line);
      return;
    case "sxsd":
      out.unit(`badi:${name}`, "badi_definition", name, src.file, 1);
      return;
    case "cmod": {
      const id = `exit_project:${name}`;
      out.unit(id, "exit_project", name, src.file, 1);
      for (const b of blocks(xml, "MODACT")) {
        const member = tagValue(b.body, "MEMBER");
        if (member) link(id, `user_exit:${member}`, "includes", "MEMBER", b.line);
      }
      return;
    }
    case "clas": case "intf": case "prog": case "fugr": case "ddls":
      return; // the unit comes from the source; the XML holds only descriptions
    default:
      out.skip(src.file, null, `object type ${src.type.toUpperCase()} is not read`);
  }
}

// ---------------------------------------------------------------- CDS

interface Token { v: string; line: number }

function cdsTokens(source: string): Token[] {
  const tokens: Token[] = [];
  const re = /\/\*[\s\S]*?(?:\*\/|$)|(?:\/\/|--)[^\n]*|'(?:[^'\n]|'')*'?|[A-Za-z0-9_\/$#]+|\n|[^\s]/g;
  let line = 1;
  for (const m of source.matchAll(re)) {
    const v = m[0];
    if (v === "\n") line++;
    else if (v.startsWith("/*")) line += v.split("\n").length - 1;
    else if (!v.startsWith("//") && !v.startsWith("--")) tokens.push({ v, line });
  }
  return tokens;
}

const IDENT = /^[A-Za-z_\/$]/;

function closing(tokens: Token[], i: number): number {
  let depth = 0;
  for (; i < tokens.length; i++) {
    const v = tokens[i]!.v;
    if (v === "{" || v === "[" || v === "(") depth++;
    else if (v === "}" || v === "]" || v === ")") {
      if (--depth <= 0) return i;
    }
  }
  return i;
}

// Removes annotations, returning the classic SQL view name if one declares it.
function stripAnnotations(tokens: Token[]): { tokens: Token[]; sqlView: string } {
  const out: Token[] = [];
  let sqlView = "";
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]!.v !== "@") { out.push(tokens[i]!); continue; }
    let j = i + 1;
    if (tokens[j]?.v === "<") j++;
    const path: string[] = [tokens[j]?.v ?? ""];
    while (tokens[j + 1]?.v === ".") { path.push(tokens[j + 2]?.v ?? ""); j += 2; }
    if (tokens[j + 1]?.v === ":") {
      j += 2;
      const v = tokens[j]?.v ?? "";
      if (v === "{" || v === "[") j = closing(tokens, j);
      else if (v === "-") j++;
      else if (path.join(".").toUpperCase() === "ABAPCATALOG.SQLVIEWNAME") sqlView = v.replace(/'/g, "").toUpperCase();
      while (tokens[j + 1]?.v === ".") j += 2;
    }
    i = j;
  }
  return { tokens: out, sqlView };
}

interface Entity { src: Source; tokens: Token[]; name: string; sqlView: string; nameAt: number; extends: string }

function cdsEntity(src: Source, source: string): Entity {
  const { tokens, sqlView } = stripAnnotations(cdsTokens(source));
  const upper = tokens.map((t) => t.v.toUpperCase());
  let name = "";
  let nameAt = 0;
  let extended = "";
  for (let i = 0; i < upper.length && !name; i++) {
    if (upper[i] !== "DEFINE" && upper[i] !== "EXTEND" && upper[i] !== "ANNOTATE") continue;
    let j = i + 1;
    while (/^(?:ROOT|TRANSIENT|ABSTRACT|CUSTOM|VIEW|ENTITY|TABLE|FUNCTION|HIERARCHY)$/.test(upper[j] ?? "")) j++;
    if (upper[i] === "DEFINE") name = upper[j] ?? "";
    else {
      extended = upper[j] ?? "";
      name = upper[j + 1] === "WITH" && IDENT.test(upper[j + 2] ?? "") ? upper[j + 2]! : src.object;
    }
    nameAt = j;
  }
  return { src, tokens, name, sqlView, nameAt, extends: extended };
}

function readCds(e: Entity, out: Facts, index: Index): void {
  const { tokens, src, name } = e;
  const id = `cds:${name}`;
  const upper = tokens.map((t) => t.v.toUpperCase());
  const source = (to: string): string => index.cds.get(to) ?? (index.ddic.has(to) ? `table:${to}` : /^[ICRPAEX]_/.test(to) ? `cds:${to}` : `table:${to}`);
  if (e.extends) out.link(id, source(e.extends), "includes", src.file, tokens[e.nameAt]?.line ?? 1, true);
  for (let i = e.nameAt; i < upper.length; i++) {
    const w = upper[i]!;
    let j = i + 1;
    let kind: LinkKind = "reads";
    if (w === "FROM" || w === "JOIN") {
      while (upper[j] === "(") j++;
      if (upper[j] === "SELECT") continue;
    } else if (w === "PROJECTION" && upper[j] === "ON") j++;
    else if (w === "REDIRECTED" && upper[j] === "TO") {
      j++;
      if (upper[j] === "PARENT") j++;
      else if (upper[j] === "COMPOSITION" && upper[j + 1] === "CHILD") j += 2;
      i = j; // so the COMPOSITION branch does not see it
    }
    else if (w === "ASSOCIATION" || w === "COMPOSITION") {
      if (upper[j] === "[") j = closing(tokens, j) + 1;
      while (/^(?:OF|TO|PARENT|ONE|MANY|EXACT)$/.test(upper[j] ?? "")) j++;
      if (upper[j] === "[") j = closing(tokens, j) + 1;
    } else if (w === "IMPLEMENTED" && upper[j] === "BY" && upper[j + 1] === "METHOD") {
      const cls = upper[j + 2] ?? "";
      if (IDENT.test(cls)) out.link(id, `class:${cls}`, "calls", src.file, tokens[j + 2]!.line, true);
      continue;
    } else continue;
    const target = upper[j];
    if (target && IDENT.test(target) && !target.startsWith("$")) out.link(id, source(target), kind, src.file, tokens[j]!.line, true);
  }

  // Elements of the first top-level braces: the select list, or "name : type;" declarations.
  let i = upper.indexOf("{", e.nameAt);
  if (i < 0) return;
  const end = closing(tokens, i);
  let element: Token[] = [];
  const take = (): void => {
    let a = 0;
    while (a < element.length && /^(?:KEY|VIRTUAL)$/i.test(element[a]!.v)) a++;
    const rest = element.slice(a);
    element = [];
    if (!rest.length || rest[0]!.v === "*") return;
    let depth = 0;
    let as = -1;
    let colon = -1;
    for (let k = 0; k < rest.length; k++) {
      const v = rest[k]!.v;
      if (v === "(" || v === "{") depth++;
      else if (v === ")" || v === "}") depth--;
      else if (depth === 0 && v.toUpperCase() === "AS") as = k;
      else if (depth === 0 && v === ":" && colon < 0 && rest[k - 1]?.v !== ":") colon = k;
    }
    const text = (list: Token[]): string => list.map((t) => t.v).join(" ").replace(/ ([.,()]) ?/g, "$1").slice(0, 200);
    let named: Token | undefined;
    let type: string;
    if (as >= 0) { named = rest[as + 1]; type = text(rest.slice(0, as)); }
    else if (colon > 0) { named = rest[colon - 1]; type = text(rest.slice(colon + 1)); }
    else {
      const bracket = rest.findIndex((t) => t.v === "[" || t.v === "(");
      const path = bracket < 0 ? rest : rest.slice(0, bracket);
      named = path[path.length - 1];
      type = text(rest);
    }
    if (named && IDENT.test(named.v)) out.fields.push({ unit: id, name: named.v.toUpperCase(), type, offset: null, bytes: null, file: src.file, line: named.line });
  };
  let depth = 0;
  for (i++; i < end; i++) {
    const v = tokens[i]!.v;
    if (v === "(" || v === "{" || v === "[") depth++;
    else if (v === ")" || v === "}" || v === "]") depth--;
    if (depth === 0 && (v === "," || v === ";")) take();
    else element.push(tokens[i]!);
  }
  take();
}

// ---------------------------------------------------------------- reader

// The unit a source file's statements belong to.
function ownerOf(src: Source): { id: string; kind: string; name: string } | null {
  switch (src.type) {
    case "clas": return { id: `class:${src.object}`, kind: "class", name: src.object };
    case "intf": return { id: `interface:${src.object}`, kind: "interface", name: src.object };
    case "prog": return { id: `program:${src.object}`, kind: "report", name: src.object };
    case "fugr": {
      const part = unescapeName(src.part);
      const bare = part.replace(/^\/[^/]+\//, "");
      // L<group>... and SAPL<group> are the group's own includes; anything else is a function module.
      if (!part || bare.startsWith("SAPL") || /^L.*(?:TOP|UXX|[A-Z]\d\d|\$\$)$/.test(bare)) return { id: `function_group:${src.object}`, kind: "function_group", name: src.object };
      return { id: `function:${part}`, kind: "function", name: part };
    }
    default: return null;
  }
}

function read(root: string, files: readonly string[]): EstateFacts {
  const out = new Facts();
  const index: Index = { classes: new Set(), interfaces: new Set(), programs: new Map(), ddic: new Set(), types: new Set(), cds: new Map() };
  const dict: Dictionary = { tables: new Map(), elements: new Map(), domains: new Map(), sizes: new Map() };
  const load = (file: string): string | null => {
    try {
      const path = realpathSync(join(root, file));
      const inside = relative(realpathSync(root), path);
      if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
        out.skip(file, null, "a symbolic link that leads outside the repository: not read");
        return null;
      }
      return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    } catch (error) {
      out.skip(file, null, `could not be opened: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };

  const sources: Source[] = [];
  for (const file of [...files].sort()) {
    const src = parseName(file);
    if (!src) {
      if (/\.(?:abap|asddls)$/i.test(file)) out.skip(file, null, "not named as abapGit names objects (<name>.<type>.<ext>)");
      continue;
    }
    sources.push(src);
    if (src.object.startsWith("/")) out.ownNamespaces.add(src.object.slice(1, src.object.indexOf("/", 1)));
  }

  // Pass 1: every object's name, so a reference resolves whatever order the files come in.
  const abap: Source[] = [];
  const cds: Source[] = [];
  const xmls: { src: Source; xml: string }[] = [];
  for (const src of sources) {
    const name = src.object;
    const xml = src.ext === "xml" ? load(src.file) : null;
    if (src.ext === "xml" && (xml === null || !ABAPGIT_XML.test(xml))) continue;
    if (src.type === "clas") index.classes.add(name);
    else if (src.type === "intf") index.interfaces.add(name);
    else if (src.type === "tabl" || src.type === "view") index.ddic.add(name);
    else if (src.type === "dtel" || src.type === "ttyp") index.types.add(name);
    else if (src.type === "prog") index.programs.set(name, `program:${name}`);
    else if (src.type === "fugr") {
      const owner = src.ext === "abap" ? ownerOf(src) : null;
      if (owner?.kind === "function_group") index.programs.set(unescapeName(src.part), owner.id);
    }

    if (src.ext === "abap") abap.push(src);
    else if (src.ext === "asddls") cds.push(src);
    else if (xml !== null) xmls.push({ src, xml });
    else if (src.ext !== "baseinfo") out.skip(src.file, null, `${src.type.toUpperCase()} source is not read`);
  }

  const entities: Entity[] = [];
  for (const src of cds) {
    const text = load(src.file);
    if (text === null) continue;
    const entity = cdsEntity(src, text);
    if (!entity.name) {
      out.skip(src.file, null, "no DEFINE or EXTEND statement recognised in this CDS source");
      continue;
    }
    entities.push(entity);
    const id = `cds:${entity.name}`;
    index.cds.set(entity.name, id);
    index.cds.set(src.object, id);
    if (entity.sqlView) index.cds.set(entity.sqlView, id);
    out.unit(id, entity.extends ? "cds_extension" : "cds_view", entity.name, src.file, entity.tokens[entity.nameAt]?.line ?? 1);
  }

  for (const { src, xml } of xmls) {
    if (src.type === "prog") {
      const subc = tagValue(xml, "SUBC");
      const kind = subc === "I" ? (/^ZX/.test(src.object) ? "user_exit_include" : "include") : subc === "1" ? "report" : "program";
      out.unit(`program:${src.object}`, kind, src.object, src.file, 1);
    } else if (src.type === "clas" || src.type === "intf") {
      const kind = src.type === "clas" ? "class" : "interface";
      out.unit(`${kind}:${src.object}`, kind, src.object, src.file, 1);
    } else if (src.type === "fugr" && !src.part) {
      out.unit(`function_group:${src.object}`, "function_group", src.object, src.file, 1);
    }
    readXml(src, xml, out, dict);
  }
  for (const name of dict.tables.keys()) tableFields(name, dict, out);
  for (const entity of entities) readCds(entity, out, index);

  // Pass 2: ABAP. Files of one object share declarations (a function group's TOP include
  // declares what its modules use), so each object is read twice: declarations, then links.
  const objects = new Map<string, Source[]>();
  for (const src of abap) {
    const key = `${src.type}:${src.object}`;
    const list = objects.get(key);
    if (list) list.push(src);
    else objects.set(key, [src]);
  }
  for (const group of objects.values()) {
    const scope: Scope = { refs: new Map(), vars: new Set(), params: new Set(), localTypes: new Set() };
    const loaded: { src: Source; text: string }[] = [];
    for (const src of group) {
      const text = load(src.file);
      if (text === null) continue;
      loaded.push({ src, text });
      statements(text, (s) => declare(s, scope), () => {});
    }
    for (const { src, text } of loaded) {
      const owner = ownerOf(src);
      if (!owner) {
        out.skip(src.file, null, `ABAP source of object type ${src.type.toUpperCase()} is not read`);
        continue;
      }
      out.unit(owner.id, owner.kind, owner.name, src.file, 1);
      if (owner.kind === "function") {
        const groupId = `function_group:${src.object}`;
        out.unit(groupId, "function_group", src.object, src.file, 1);
        out.link(groupId, owner.id, "includes", src.file, 1, true);
      }
      const program = src.type === "fugr" ? `SAPL${src.object}` : src.object;
      const ctx: Context = { out, index, scope, from: owner.id, file: src.file, program, unresolved: { count: 0, line: 0 } };
      statements(text, (s) => links(s, ctx), (line, why) => out.skip(src.file, line, why));
      if (ctx.unresolved.count) {
        out.skip(src.file, ctx.unresolved.line, `${ctx.unresolved.count} method call(s) on a reference or result whose type is not declared in this object; first at this line`);
      }
    }
  }
  return out.finish();
}

export const reader: EstateReader = {
  kind: "abap",
  detects: (files, root) =>
    files.some((f) => /(^|\/)\.abapgit\.xml$/i.test(f) || (/\.(abap|asddls)$/i.test(f) && parseName(f) !== null)) ||
    files.some((f) => KNOWN_TYPES.test(f.toLowerCase()) && isAbapGitXml(root, f)),
  claims: (file) => parseName(file) !== null || /\.(abap|asddls)$/i.test(file),
  read,
};
