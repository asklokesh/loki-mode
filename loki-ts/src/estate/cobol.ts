// estate/cobol.ts: reads the source of a mainframe system: COBOL programs, copybooks, JCL and procs, with embedded CICS and Db2 SQL.
// Reading only: no model, no network, nothing run. What it cannot read it names in `unread`, so a gap never looks like an empty answer.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { Facts, type Place } from "./cobol/facts.ts";
import { jclStatements, readJcl } from "./cobol/jcl.ts";
import { type Call, type DdUse, holdsProgram, type Program, readCopybook, readPrograms } from "./cobol/program.ts";
import { expand, type Library, type Source, wordsOf } from "./cobol/source.ts";
import type { EstateFacts, EstateReader } from "./types.ts";

// ---- which files ----

type Kind = "program" | "copybook" | "jcl" | /** Read when a COPY names it. */ "maybe";
const KINDS: Readonly<Record<string, Kind>> = {
  ".cbl": "program", ".cob": "program", ".cobol": "program", ".ccp": "program", ".pco": "program", ".sqb": "program",
  ".cpy": "copybook", ".copy": "copybook", ".copybook": "copybook", ".cpb": "copybook", ".dcl": "copybook", ".dclgen": "copybook", ".inc": "maybe",
  ".jcl": "jcl", ".prc": "jcl", ".proc": "jcl", ".job": "jcl",
};
/** Members of a library that was copied to a folder have no extension; the folder's name says what they are. */
const FOLDERS: Readonly<Record<string, Kind>> = {
  COBOL: "program", CBL: "program", COB: "program", COBSRC: "program", COPYBOOK: "copybook", COPYBOOKS: "copybook", COPYLIB: "copybook", CPYLIB: "copybook", CPY: "copybook", DCLGEN: "copybook",
  JCL: "jcl", JCLLIB: "jcl", CNTL: "jcl", PROCLIB: "jcl",
};
export const NOT_READ: Readonly<Record<string, string>> = {
  ".asm": "assembler", ".hlasm": "assembler", ".mlc": "assembler", ".pli": "PL/I", ".pl1": "PL/I", ".rexx": "REXX", ".rex": "REXX", ".ezt": "Easytrieve", ".bms": "a BMS map", ".mfs": "an IMS screen format",
  ".csd": "CICS definitions", ".dbd": "an IMS database definition", ".psb": "an IMS program view",
};

export function kindOf(path: string): Kind | null {
  const ext = extname(path).toLowerCase();
  if (ext) return KINDS[ext] ?? null;
  return FOLDERS[basename(dirname(path)).toUpperCase().split(".").at(-1)!] ?? null;
}
const stemOf = (path: string): string => basename(path, extname(path)).toUpperCase();

/** Programs that come with the system: they have no source here, and none is missed. */
const UTILITY = /^(?:IDCAMS|ICEMAN|ICETOOL|ICEGENER|SORT|DFSORT|SYNCSORT|FTP|GIMSMP|AMASPZAP|HEWL|ASMA90|CBLTDLI|AIBTDLI|MQ(?:CONNX?|DISC|OPEN|CLOSE|GET|PUT1?|INQ|SET|CMIT|BACK|BEGIN)|IEBGENER|IEBCOPY|IEBUPDTE|IEBCOMPR|IEBPTPCH|IEFBR14|IEHLIST|IEHPROGM|IKJEFT01|IKJEFT1A|IKJEFT1B|ADRDSSU|DSNUTILB|DSNTEP2|DSNTEP4|DSNTIAD|DSNTIAUL|DSNTIAR|DSNTIAC|DSNHLI|DFSRRC00|DFHCSDUP|CEE3ABD|CEEDAYS)$/;
const SUPPLIED = /^(?:SQLCA|SQLDA|DFH[A-Z0-9]+|DLIUIB|CMQ[A-Z0-9]+|CEE[A-Z0-9]+|EZA[A-Z0-9]+)$/;

// ---- text ----

/** Well above any program; a file this large is a data file with the wrong name. */
const MAX_BYTES = 64_000_000;

function linesOf(root: string, file: string): string[] | string {
  let data: Buffer;
  try {
    const at = lstatSync(join(root, file));
    if (at.isSymbolicLink()) return "a link to another file is not followed";
    if (!at.isFile()) return "not a file";
    if (at.size > MAX_BYTES) return `larger than ${MAX_BYTES} bytes`;
    const path = realpathSync(join(root, file)); // a folder on the way can be a link
    const inside = relative(realpathSync(root), path);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return "a symbolic link that leads outside the repository: not read";
    data = readFileSync(path);
  } catch (e) {
    return `it could not be opened (${(e as NodeJS.ErrnoException).code ?? "unknown"})`;
  }
  const head = data.subarray(0, 4096);
  let blanks = 0, spaces = 0;
  for (const b of head) {
    if (b === 0x40) blanks++;
    else if (b === 0x20) spaces++;
  }
  if (blanks > 4 * spaces && blanks * 20 > head.length) return "it looks like EBCDIC: convert it to ASCII or UTF-8 first";
  if (data.includes(0)) return "it holds bytes that are not text";
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    text = data.toString("latin1"); // one byte, one column
  }
  return text.trim() === "" ? "it is empty" : text.split(/\r\n|\r|\n/);
}

// ---- the estate ----

function read(root: string, files: readonly string[]): EstateFacts {
  const facts = new Facts();
  const miss = facts.miss.bind(facts);
  const kinds = new Map<string, Kind>();
  for (const f of [...new Set(files)].sort()) {
    const kind = kindOf(f);
    if (kind) kinds.set(f, kind);
    else if (NOT_READ[extname(f).toLowerCase()]) miss(f, null, `${NOT_READ[extname(f).toLowerCase()]} is not read`);
  }

  // Copybooks, by member name. A program file can be one too.
  const members = new Map<string, string[]>();
  for (const [f, kind] of kinds) if (kind !== "jcl") members.set(stemOf(f), [...(members.get(stemOf(f)) ?? []), f]);
  const sources = new Map<string, Source | null>();
  const sourceOf = (file: string, keep: boolean): Source | null => {
    const held = sources.get(file);
    if (held !== undefined) return held;
    const lines = linesOf(root, file);
    if (typeof lines === "string") miss(file, null, lines);
    const made = typeof lines === "string" ? null : wordsOf(file, lines, miss);
    if (keep || made === null) sources.set(file, made);
    return made;
  };
  const copybooks = new Set<string>(); // grows while it is walked
  const pick = (name: string, library: string | null, from: string): { file: string; certain: boolean; all: string[] } | null => {
    let all = (members.get(name) ?? []).filter((f) => f !== from);
    const real = all.filter((f) => kinds.get(f) !== "program");
    if (real.length > 0) all = real;
    const inLibrary = library === null ? [] : all.filter((f) => dirname(f).toUpperCase().split(/[/.]/).includes(library));
    if (inLibrary.length > 0) all = inLibrary;
    const beside = all.filter((f) => dirname(f) === dirname(from));
    const first = beside[0] ?? all[0];
    return first === undefined ? null : { file: first, certain: all.length === 1, all };
  };
  const library: Library = {
    open: (name, lib, from) => {
      const found = pick(name, lib, from);
      if (found && (!found.certain || facts.doubtful.has(from))) facts.doubtful.add(found.file);
      if (found && !found.certain) miss(from, null, `copybook ${name} is in ${found.all.join(" and ")}: ${found.file} is read, and what comes from it is not certain`);
      const source = found && sourceOf(found.file, true);
      return source ? { file: found.file, words: source.words } : null;
    },
    supplied: (name) => SUPPLIED.test(name),
  };
  const copybookIds = new Map<string, string>();
  const copybookId = (file: string): string => {
    let id = copybookIds.get(file);
    if (!id) {
      const name = stemOf(file);
      id = facts.has(`copybook:${name}`) ? `copybook:${name}@${file}` : `copybook:${name}`;
      copybookIds.set(file, facts.unit(id, "copybook", name, { file, line: 1 }, true));
    }
    return id;
  };
  const includes: { from: string; name: string; found: ReturnType<typeof pick>; at: Place }[] = [];
  const used = new Set<string>();
  /** The words of a file with its copybooks in place, and what it copies. */
  const expanded = (file: string, source: Source, uses: { name: string; found: ReturnType<typeof pick>; at: Place }[]) =>
    expand(file, source.words, library, (name, lib, at) => {
      const found = pick(name, lib, file);
      if (found) {
        copybooks.add(found.file);
        used.add(found.file);
      }
      uses.push({ name, found, at });
    }, miss);

  // Programs.
  const outer = new Map<string, Program[]>(), byFile = new Map<string, Program[]>(), entries = new Map<string, Program[]>(), short = new Map<string, Program>();
  const all: Program[] = [];
  for (const [file, kind] of kinds) {
    if (kind === "copybook") copybooks.add(file);
    if (kind !== "program") continue;
    const source = sourceOf(file, false);
    if (!source) continue;
    if (!holdsProgram(source.words)) {
      copybooks.add(file);
      continue;
    }
    const uses: { name: string; found: ReturnType<typeof pick>; at: Place }[] = [];
    const words = expanded(file, source, uses);
    const made: Program[] = [];
    readPrograms(file, words, {
      facts, options: source.options,
      programId: (name, at) => {
        if (!facts.has(`program:${name}`)) return `program:${name}`;
        miss(at.file, at.line, `another program is also named ${name}: calls and jobs that name it are linked to the first one`);
        let id = `program:${name}@${file}`;
        for (let n = 2; facts.has(id); n++) id = `program:${name}@${file}#${n}`;
        return id;
      },
      done: (p) => made.push(p),
    });
    made.sort((a, b) => a.line - b.line);
    for (const p of made) {
      all.push(p);
      for (const e of new Set(p.entries)) entries.set(e, [...(entries.get(e) ?? []), p]);
      if (p.parent) continue;
      outer.set(p.name, [...(outer.get(p.name) ?? []), p]);
      if (!short.has(p.name.slice(0, 8))) short.set(p.name.slice(0, 8), p);
    }
    const top = made.filter((p) => !p.parent);
    if (top.length > 0) byFile.set(stemOf(file), [...(byFile.get(stemOf(file)) ?? []), top[0]!]);
    if (top.length === 0) miss(file, null, "no program in it could be read");
    // A COPY belongs to the program it stands in.
    for (const u of uses) {
      const own = made.filter((p) => p.file === u.at.file && p.line <= u.at.line).at(-1) ?? made[0];
      if (own) includes.push({ from: own.id, ...u });
    }
  }

  // Copybooks, each on its own. One that is only found by a COPY inside another joins the end of the set.
  for (const file of copybooks) {
    const source = sourceOf(file, true);
    const id = copybookId(file);
    if (!source) continue;
    const uses: { name: string; found: ReturnType<typeof pick>; at: Place }[] = [];
    const { code } = readCopybook(expanded(file, source, uses), id, facts);
    for (const u of uses) includes.push({ from: id, ...u });
    if (code && !used.has(file)) miss(file, null, "it holds statements, and no program or copybook here copies it: what they call, read and write is not known");
  }
  for (const i of includes) {
    const to = i.found ? copybookId(i.found.file) : facts.unit(`copybook:${i.name}`, SUPPLIED.test(i.name) ? "supplied-copybook" : "missing-copybook", i.name, i.at);
    facts.link(i.from, to, "includes", i.at, i.found?.certain ?? true);
  }

  // Calls, now that every program is known.
  const resolve = (name: string, at: Place, from: Program | null = null): { id: string; program: Program | null; certain: boolean } => {
    const inside = from?.inner.get(name);
    if (inside) return { id: inside.id, program: inside, certain: true };
    for (let p = from; p; p = p.parent) {
      const common = p.parent?.inner.get(name);
      if (common?.common) return { id: common.id, program: common, certain: true };
    }
    const exact = outer.get(name);
    if (exact) return { id: exact[0]!.id, program: exact[0]!, certain: exact.length === 1 };
    const entry = entries.get(name);
    if (entry) {
      if (entry.length > 1) miss(at.file, at.line, `more than one program declares ENTRY ${name}: it is linked to the first one`);
      return { id: entry[0]!.id, program: entry[0]!, certain: entry.length === 1 };
    }
    // The system sees eight characters, and a load module can have the name of its member.
    const near = byFile.get(name)?.[0] ?? (name.length >= 8 ? short.get(name.slice(0, 8)) : undefined);
    if (near && (byFile.has(name) || name.length > 8 || near.name.length > 8)) return { id: near.id, program: near, certain: false };
    const id = `program:${name}`;
    const utility = UTILITY.test(name);
    if (!facts.has(id)) {
      facts.unit(id, utility ? "utility" : "missing-program", name, at);
      if (!utility) miss(at.file, at.line, `program ${name} is not among the files: what it calls, reads and writes is not known`);
    }
    return { id, program: null, certain: true };
  };
  for (const p of all) {
    const link = (c: Call): void => {
      const to = resolve(c.name, c.at, p);
      facts.link(p.id, to.id, "calls", c.at, c.certain && to.certain);
      if (to.program) p.callees.push({ program: to.program, certain: facts.sure(c.at, c.certain && to.certain) });
    };
    p.calls.forEach(link);
  }
  const reach = new Map<Program, Map<string, { program: Program; use: DdUse }[]>>();
  const ddsOf = (main: Program): Map<string, { program: Program; use: DdUse }[]> => {
    let out = reach.get(main);
    if (out) return out;
    reach.set(main, (out = new Map()));
    const firm = new Set([main]); // reached by certain calls alone
    for (const p of firm) for (const c of p.callees) if (c.certain) firm.add(c.program); // grows while it is walked
    const seen = new Set([main]);
    for (const p of seen) {
      for (const [dd, own] of p.dds) {
        const use = firm.has(p) ? own : { ...own, certain: false };
        const held = out.get(dd);
        if (held) held.push({ program: p, use });
        else out.set(dd, [{ program: p, use }]);
      }
      for (const c of p.callees) seen.add(c.program);
    }
    return out;
  };

  // JCL.
  const jcl: { file: string; statements: ReturnType<typeof jclStatements> }[] = [];
  for (const [file, kind] of kinds) {
    if (kind !== "jcl") continue;
    const lines = linesOf(root, file);
    if (typeof lines === "string") miss(file, null, lines);
    else jcl.push({ file, statements: jclStatements(file, lines, miss) });
  }
  readJcl(jcl, facts, { resolve: (name, at) => resolve(name, at), ddsOf });
  return facts.all();
}

export const reader: EstateReader = {
  kind: "cobol",
  detects: (files) => files.some((f) => {
    const kind = kindOf(f);
    return kind !== null && kind !== "maybe" && !/\.(?:dcl|job|proc|inc|copy)$/i.test(f); // other systems use these endings too
  }),
  claims: (file) => (kindOf(file) ?? "maybe") !== "maybe",
  read,
};
