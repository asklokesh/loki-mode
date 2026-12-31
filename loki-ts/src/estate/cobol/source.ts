// estate/cobol/source.ts: COBOL text as words: fixed and free format, comments, continued lines, COPY with REPLACING, and REPLACE.
// New file: no other file reads COBOL text (transform/inventory.ts finds names in it by pattern).
import type { Place } from "./facts.ts";

export interface Word extends Place {
  /** As written. A literal keeps its quotes. */
  text: string;
  /** For comparing: upper case, but a literal as written. */
  up: string;
  /** stop: the period that ends a sentence. gap: a copybook that is not there; its text is the name. */
  kind: "word" | "literal" | "stop" | "gap";
  /** Nothing stands between this word and the one before it. */
  glued: boolean;
}
export type Miss = (file: string, line: number | null, why: string) => void;
type Format = "fixed" | "free" | "variable";

/** What a literal holds, without prefix and quotes. */
export function literalText(text: string): string {
  const at = text.search(/["']/);
  if (at < 0) return text;
  const q = text[at]!;
  return text.slice(at + 1, text.endsWith(q) && text.length > at + 1 ? -1 : undefined).replaceAll(q + q, q);
}

// ---- lines ----

function plain(raw: string): string {
  let s = raw;
  if (s.includes("\t")) {
    const parts = s.split("\t");
    const out: string[] = [];
    let width = 0;
    parts.forEach((p, i) => {
      const pad = i < parts.length - 1 ? 8 - ((width + p.length) % 8) : 0;
      out.push(p, " ".repeat(pad));
      width += p.length + pad;
    });
    s = out.join("");
  }
  return s.replace(/[\x00-\x1f\x7f\xa0\ufeff]/g, " ");
}

const INDICATORS = new Set([" ", "*", "/", "-", "D", "d", "$"]);
const directive = (line: string): Format | null => {
  const m = /(?:>>\s*SOURCE\s+(?:FORMAT\s+)?(?:IS\s+)?|\$\s*SET\s+SOURCEFORMAT[\s("']*)(FREE|FIXED|VARIABLE)/i.exec(line.slice(0, 200));
  return m ? (m[1]!.toLowerCase() as Format) : null;
};

/** Fixed unless the columns say otherwise: in fixed format column 7 holds an indicator and code starts at column 8. */
function formatOf(lines: readonly string[]): Format {
  let looked = 0, free = 0;
  for (const raw of lines) {
    const line = plain(raw.slice(0, 200)).trimEnd();
    if (line.trim() === "") continue;
    const said = directive(line);
    if (said) return said;
    if (/^ {0,6}(?:ID|IDENTIFICATION)\s+DIVISION\b/i.test(line)) return "free";
    if (/^.{6} \s*(?:ID|IDENTIFICATION)\s+DIVISION\b/i.test(line)) return "fixed";
    const area = line.slice(0, 6);
    if (line.length < 7) free += /^\s*\d+$/.test(line) ? 0 : 1;
    else if (!INDICATORS.has(line[6]!)) free++;
    else if ((/^\s+\S/.test(area) && !/^\s*\d{3,}\s*$/.test(area)) || /^\d\d?\s/.test(area)) free++; // a level number, not a sequence number
    if (++looked >= 2000) break;
  }
  return free * 5 > looked ? "free" : "fixed";
}

interface Row { line: number; body: string; joined: boolean }
const PARAGRAPH = /^\s*(?:AUTHOR|INSTALLATION|DATE-WRITTEN|DATE-COMPILED|SECURITY|REMARKS)\s*(?:\.|$)/i;
const AFTER_PARAGRAPH = /^\s*(?:(?:ID|IDENTIFICATION|ENVIRONMENT|DATA|PROCEDURE)\s+DIVISION|PROGRAM-ID)/i;

export interface Source { words: Word[]; /** The text of CBL and PROCESS lines. */ options: string }

function rowsOf(file: string, lines: readonly string[], miss: Miss): { rows: Row[]; options: string; padded: ReadonlySet<Row> } {
  const rows: Row[] = [];
  const padded = new Set<Row>();
  let format = formatOf(lines);
  let options = "", inId = false, inRemarks = false, conditional = false;
  const debug = { n: 0, first: 0 }, wide = { n: 0, first: 0 };
  const count = (c: { n: number; first: number }, line: number): void => {
    if (c.n++ === 0) c.first = line;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    const raw = plain(lines[i]!);
    if (raw.trim() === "") continue;
    const head = raw.slice(0, 200);
    if (/^(?:[^'"]{6})?\s*(?:>>|\$\s*SET\b)/i.test(head) && !/^.{6}\*/.test(head)) {
      const said = directive(head);
      if (said) format = said;
      else if (/>>\s*D\s/i.test(head)) count(debug, line);
      else if (/>>\s*(?:IF|EVALUATE)\b/i.test(head) && !conditional) {
        conditional = true;
        miss(file, line, "conditional compilation: every branch is read as if it were compiled");
      } else if (/\$\s*SET\b/i.test(head)) options += ` ${head}`;
      continue;
    }
    if (rows.length === 0 && /^(?:\d{6})?\s*(?:CBL|PROCESS)\s/i.test(head)) {
      options += ` ${raw.slice(0, 72)}`;
      continue;
    }
    const library = /^(?:-INC|\+\+INCLUDE)\s+([\w$#@-]+)/i.exec(head) ?? /^.{6}\s*\+\+INCLUDE\s+([\w$#@-]+)/i.exec(head);
    if (library) {
      rows.push({ line, body: `COPY ${library[1]}.`, joined: false });
      continue;
    }
    let body = raw, joined = false;
    if (format === "free") {
      if (raw[0] === "*") continue;
    } else {
      const mark = raw[6];
      if (mark === undefined || mark === "*" || mark === "/" || mark === "$") continue;
      if (mark === "D" || mark === "d") {
        count(debug, line);
        continue;
      }
      if (format === "fixed" && raw.trimEnd().length > 80) count(wide, line);
      if (mark !== "-" && mark !== " ") miss(file, line, `column 7 holds "${mark}", which is no indicator: the line is read as code`);
      joined = mark === "-";
      body = raw.slice(7, format === "fixed" ? 72 : undefined);
      if (body.trim() === "") continue;
    }
    if (!joined && /^\s*(?:(?:EJECT|SKIP[123])\s*\.?\s*$|TITLE\s+["'])/i.test(body)) continue;
    if (inId) {
      if (AFTER_PARAGRAPH.test(body)) {
        inRemarks = false;
        if (/^\s*(?:ENVIRONMENT|DATA|PROCEDURE)\s/i.test(body)) inId = false;
      } else if (PARAGRAPH.test(body)) inRemarks = true;
      if (inRemarks) continue;
    } else if (/^\s*(?:(?:ID|IDENTIFICATION)\s+DIVISION|PROGRAM-ID)(?![\w-])/i.test(body)) inId = true; // only a program opens here: a copybook paragraph may be named SECURITY
    const row = { line, body, joined };
    rows.push(row);
    if (format === "fixed") padded.add(row);
  }
  if (debug.n > 0) miss(file, debug.first, `${debug.n} debugging line(s) are read as comments`);
  if (wide.n > 0) miss(file, wide.first, `${wide.n} line(s) go past column 80: read as fixed format, which ends at column 72`);
  return { rows, options, padded };
}

// ---- words ----

const BREAK_COBOL = new Set([" ", "'", '"', "(", ")", "="]);
const BREAK_EXEC = new Set([" ", "'", '"', "(", ")", "=", ",", ";", "<", ">", "+", "*", "/", "|"]);
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";

/** One pass over the text. A PICTURE string is one word, and between EXEC and END-EXEC every comma and operator is a word of its own. */
export function wordsOf(file: string, lines: readonly string[], miss: Miss): Source {
  const { rows, options, padded } = rowsOf(file, lines, miss);
  const words: Word[] = [];
  let open: { quote: string; parts: string[]; line: number; glued: boolean } | null = null;
  let picture = false, wasPicture = false, exec = false, sql = false, comment = false;

  const push = (text: string, kind: Word["kind"], line: number, glued: boolean): void => {
    const up = kind === "literal" ? text : text.toUpperCase();
    const before = words.at(-1);
    wasPicture = picture;
    picture = !exec && kind === "word" && (up === "PIC" || up === "PICTURE" || (up === "IS" && picture));
    if (kind === "word") {
      if (exec) {
        if (before?.up === "EXEC") sql = up.startsWith("SQL");
        if (up === "END-EXEC") exec = false;
      } else if (up === "EXEC") exec = true;
    }
    words.push({ text, up, kind, glued, file, line });
  };
  const close = (): void => {
    if (!open) return;
    push([...open.parts, open.quote].join(""), "literal", open.line, open.glued);
    open = null;
  };

  for (const row of rows) {
    const { line } = row;
    let s = row.body, i = 0, end = -1;
    let join = false, lead = -1;
    if (row.joined) {
      i = lead = s.length - s.trimStart().length;
      if (open !== null) {
        const o: { quote: string } = open;
        if (s[i] === o.quote) i++;
        else miss(file, line, "a continued literal does not go on with its quote");
      } else join = !picture && words.at(-1)?.kind === "word" && s[i] !== "'" && s[i] !== '"';
    } else if (open !== null) {
      miss(file, (open as { line: number }).line, "a literal is not closed: it is read to the end of its line");
      close();
    }
    if (padded.has(row)) s = s.padEnd(65);
    const n = s.length;
    while (i < n || open !== null) {
      if (open !== null) {
        const o: { quote: string; parts: string[] } = open;
        const q = s.indexOf(o.quote, i);
        if (q < 0) {
          o.parts.push(s.slice(i));
          break; // goes on in the next row, or is not closed
        }
        if (s[q + 1] === o.quote) {
          o.parts.push(s.slice(i, q + 2));
          i = q + 2;
          if (i >= n) break;
          continue;
        }
        o.parts.push(s.slice(i, q));
        i = end = q + 1;
        close();
        continue;
      }
      const c = s[i]!;
      if (comment) {
        const q = s.indexOf("*/", i);
        if (q < 0) break;
        comment = false;
        i = q + 2;
        continue;
      }
      if (c === " ") {
        i++;
        continue;
      }
      const glued = i === end || (join && i === lead);
      if (c === "*" && s[i + 1] === ">") break; // a comment to the end of the line, inside EXEC too
      if (exec) {
        if (c === "/" && s[i + 1] === "*") {
          comment = true;
          i += 2;
          continue;
        }
        if (sql && c === "-" && s[i + 1] === "-") break;
      } else {
        if (c === "," || c === ";") {
          i++;
          continue;
        }
        if (c === "=" && s[i + 1] === "=") {
          picture = false;
          push("==", "word", line, glued);
          i = end = i + 2;
          continue;
        }
      }
      if (c === "'" || c === '"') {
        open = { quote: c, parts: [c], line, glued };
        i++;
        continue;
      }
      if (picture || (join && glued && wasPicture)) {
        let j = i;
        while (j < n && s[j] !== " " && !(s[j] === "=" && s[j + 1] === "=")) j++;
        let text = s.slice(i, j);
        const up = text.toUpperCase();
        if (up === "IS" && picture) {
          push(text, "word", line, glued);
          i = end = j;
          continue;
        }
        const stop = text.endsWith(".");
        if (/[.,;]$/.test(text)) text = text.slice(0, -1);
        if (join && glued) {
          const last = words.at(-1)!;
          last.text += text;
          last.up += text.toUpperCase();
          join = false;
        } else if (text) push(text, "word", line, glued);
        picture = false;
        wasPicture = true;
        if (stop) push(".", "stop", line, true);
        i = end = j;
        continue;
      }
      const breaks = exec ? BREAK_EXEC : BREAK_COBOL;
      if (breaks.has(c)) {
        push(c, "word", line, glued);
        i = end = i + 1;
        continue;
      }
      let j = i, numeric = true, stop = false;
      for (; j < n; j++) {
        const d = s[j]!;
        if (breaks.has(d)) break;
        if (!exec) {
          if (d === "*" && s[j + 1] === ">") break;
          if (d === "." && !(numeric && isDigit(s[j + 1]))) {
            stop = true;
            break;
          }
          if ((d === "," || d === ";") && !(numeric && isDigit(s[j + 1]))) break;
          if (!isDigit(d) && d !== "." && d !== "," && !(j === i && (d === "+" || d === "-"))) numeric = false;
        }
      }
      let text = s.slice(i, j);
      if (exec && /^END-EXEC\.$/i.test(text)) {
        text = text.slice(0, -1);
        stop = true;
        j--;
      }
      if (!exec && /^(?:N?X|BX?|N|G|Z|U|NC)$/i.test(text) && (s[j] === "'" || s[j] === '"')) { // the prefix of a literal
        open = { quote: s[j]!, parts: [text + s[j]!], line, glued };
        i = j + 1;
        continue;
      }
      if (text) {
        if (join && glued) {
          const last = words.at(-1)!;
          last.text += text;
          last.up = last.text.toUpperCase();
        } else push(text, "word", line, glued);
      }
      join = false;
      if (stop) {
        push(".", "stop", line, true);
        j++;
      }
      i = end = j;
    }
  }
  if (open !== null) {
    miss(file, (open as { line: number }).line, "a literal is not closed: it is read to the end of its line");
    close();
  }
  return { words, options };
}

// ---- REPLACING and REPLACE ----

interface Rule { from: Word[]; to: Word[]; part: "LEADING" | "TRAILING" | null; /** Text such as :TAG: is also replaced inside a longer word. */ inside: string | null }

/** Reads `a BY b` pairs from `at`. Null when one of them is not a pair. */
function rulesAt(words: readonly Word[], at: number): { rules: Rule[]; next: number } | null {
  const rules: Rule[] = [];
  let i = at;
  const operand = (): Word[] | null => {
    const w = words[i];
    if (!w || w.kind === "stop") return null;
    if (w.up === "==" && w.kind === "word") {
      const from = ++i;
      while (i < words.length && words[i]!.up !== "==") i++;
      if (i >= words.length) return null;
      return words.slice(from, i++);
    }
    const from = i++;
    if (w.kind === "literal") return words.slice(from, i);
    for (;;) { // A OF B (1)
      const up = words[i]?.up;
      if ((up === "OF" || up === "IN") && words[i + 1]) i += 2;
      else if (up === "(") {
        while (i < words.length && words[i]!.up !== ")" && words[i]!.kind !== "stop") i++;
        i++;
      } else break;
    }
    return words.slice(from, i);
  };
  while (i < words.length && words[i]!.kind !== "stop") {
    const up = words[i]!.up;
    const part = up === "LEADING" || up === "TRAILING" ? up : null;
    if (part) i++;
    const from = operand();
    if (!from || from.length === 0 || words[i]?.up !== "BY") return null;
    i++;
    const to = operand();
    if (!to) return null;
    const whole = from.map((w) => w.up).join("");
    const inside = from[0]!.kind === "word" && whole.length > 2 && !/^[\w-]|[\w-]$/.test(whole) ? whole : null;
    rules.push({ from, to, part, inside });
  }
  return { rules, next: i };
}

const NAME = /^[\w$#@:-]+$/;
const upper = (s: string): string => s.toUpperCase();

function replaced(words: readonly Word[], rules: readonly Rule[]): Word[] {
  const whole = new Map<string, Rule[]>();
  for (const r of rules) {
    if (r.part) continue;
    const held = whole.get(r.from[0]!.up);
    if (held) held.push(r);
    else whole.set(r.from[0]!.up, [r]);
  }
  const partial = rules.filter((r) => r.part || r.inside);
  const out: Word[] = [];
  let edge = false; // the last word came out of a replacement
  const add = (w: Word, changed: boolean): void => {
    const last = out.at(-1);
    if ((changed || edge) && w.glued && last?.kind === "word" && w.kind === "word" && NAME.test(last.text) && NAME.test(w.text)) {
      out[out.length - 1] = { ...last, text: last.text + w.text, up: last.up + w.up };
    } else out.push(w);
    edge = changed;
  };
  for (let i = 0; i < words.length;) {
    const w = words[i]!;
    const rule = whole.get(w.up)?.find((r) => r.from.every((f, k) => words[i + k]?.up === f.up));
    if (rule) {
      rule.to.forEach((t, k) => add({ ...t, glued: k === 0 ? w.glued : t.glued, file: w.file, line: w.line }, true));
      edge = true;
      i += rule.from.length;
      continue;
    }
    i++;
    if (w.kind !== "word" || partial.length === 0) {
      add(w, false);
      continue;
    }
    let text = w.text;
    for (const r of partial) {
      const to = r.to.map((t, k) => (k > 0 && !t.glued ? " " : "") + t.text).join("");
      const up = upper(text);
      if (r.part) {
        const from = r.from.map((f) => f.up).join("");
        if (r.part === "LEADING" ? up.startsWith(from) : up.endsWith(from)) text = r.part === "LEADING" ? to + text.slice(from.length) : text.slice(0, text.length - from.length) + to;
      } else if (up.includes(r.inside!)) {
        const parts: string[] = [];
        let at = 0;
        for (let k = up.indexOf(r.inside!); k >= 0; k = up.indexOf(r.inside!, at)) {
          parts.push(text.slice(at, k), to);
          at = k + r.inside!.length;
        }
        text = parts.join("") + text.slice(at);
      }
    }
    if (text === w.text) add(w, false);
    else if (text !== "") text.split(" ").filter(Boolean).forEach((t, k) => add({ ...w, text: t, up: upper(t), glued: k === 0 && w.glued }, false));
  }
  return out;
}

/** The REPLACE statements of a program act on its text after every COPY. */
function withReplace(words: Word[], miss: Miss): Word[] {
  if (!words.some((w) => w.up === "REPLACE" && w.kind === "word")) return words;
  const out: Word[] = [];
  let rules: Rule[] = [], from = 0;
  const flush = (to: number): void => {
    const part = words.slice(from, to);
    for (const w of rules.length ? replaced(part, rules) : part) out.push(w);
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!, next = words[i + 1];
    if (w.up !== "REPLACE" || w.kind !== "word" || !next || !["==", "OFF", "ALSO", "LEADING", "TRAILING"].includes(next.up)) continue;
    flush(i);
    if (next.up === "OFF") {
      rules = [];
      i += 1;
    } else {
      const also = next.up === "ALSO";
      const got = rulesAt(words, i + (also ? 2 : 1));
      if (got) {
        rules = also ? [...got.rules, ...rules] : got.rules;
        i = got.next - 1;
      } else {
        miss(w.file, w.line, "a REPLACE statement could not be read: the text after it is read as written");
        rules = [];
        while (i + 1 < words.length && words[i + 1]!.kind !== "stop") i++;
      }
    }
    if (words[i + 1]?.kind === "stop") i++;
    from = i + 1;
  }
  flush(words.length);
  return out;
}

// ---- COPY ----

export interface Library {
  /** The words of a copybook. Null when no file has this name. */
  open(name: string, library: string | null, from: string): { file: string; words: readonly Word[] } | null;
  /** Supplied with the compiler, CICS or Db2. */
  supplied(name: string): boolean;
}
/** Words that copybooks may add to one program. Copybooks that copy others twice each would grow without end. */
const MAX_COPIED = 10_000_000;

/** Puts every copybook in its place. `used` hears of the COPY statements of the file itself, not of those inside its copybooks. */
export function expand(file: string, source: readonly Word[], library: Library, used: (name: string, lib: string | null, at: Place) => void, miss: Miss): Word[] {
  let copied = 0, full = false;
  const one = (words: readonly Word[], within: readonly string[]): Word[] => {
    const out: Word[] = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      const include = w.up === "EXEC" && words[i + 1]?.up === "SQL" && words[i + 2]?.up === "INCLUDE" && words[i + 3] !== undefined;
      if (w.kind === "word" && w.up === "EXEC" && !include) { // COPY is no statement inside EXEC
        while (i < words.length && words[i]!.up !== "END-EXEC") out.push(words[i++]!);
        if (i < words.length) out.push(words[i]!);
        continue;
      }
      const target = include ? words[i + 3]! : words[i + 1];
      if (!include && (w.kind !== "word" || w.up !== "COPY" || !target || target.kind === "stop" || target.kind === "gap")) {
        out.push(w);
        continue;
      }
      const name = upper(target!.kind === "literal" ? literalText(target!.text).replace(/^.*[\\/]/, "").replace(/\.\w+$/, "") : target!.text);
      let j = i + (include ? 4 : 2), lib: string | null = null, rules: Rule[] = [];
      if (include) {
        while (j < words.length && words[j]!.up !== "END-EXEC") j++;
        j++;
      } else {
        if ((words[j]?.up === "OF" || words[j]?.up === "IN") && words[j + 1]) {
          lib = upper(literalText(words[j + 1]!.text));
          j += 2;
        }
        if (words[j]?.up === "SUPPRESS") j++;
        if (words[j]?.up === "REPLACING") {
          const got = rulesAt(words, j + 1);
          if (got) {
            rules = got.rules;
            j = got.next;
          } else {
            miss(w.file, w.line, `the REPLACING of COPY ${name} could not be read: the copybook is read as written`);
            while (j < words.length && words[j]!.kind !== "stop") j++;
          }
        }
      }
      if (words[j]?.kind === "stop") j++;
      i = j - 1;
      if (within.length === 1) used(name, lib, w);
      const found = library.open(name, lib, w.file);
      if (!found) {
        miss(w.file, w.line, library.supplied(name) ? `copybook ${name} comes with the compiler, CICS or Db2 and is not among the files` : `copybook ${name} is not among the files: its fields and code are missing here`);
        // Supplied ones too: some are placed inside a record. Only the DATA DIVISION heeds a gap.
        out.push({ text: name, up: name, kind: "gap", glued: false, file: w.file, line: w.line });
      } else if (within.includes(found.file)) {
        miss(w.file, w.line, `copybook ${name} copies itself: it is not read again`);
      } else if (full || (copied += found.words.length) > MAX_COPIED) {
        full = true;
        miss(w.file, w.line, `copybooks add more than ${MAX_COPIED} words to ${file}: copybook ${name} is left out`);
        out.push({ text: name, up: name, kind: "gap", glued: false, file: w.file, line: w.line });
      } else {
        const inner = one(found.words, [...within, found.file]);
        for (const x of rules.length ? replaced(inner, rules) : inner) out.push(x);
      }
    }
    return out;
  };
  return withReplace(one(source, [file]), miss);
}
