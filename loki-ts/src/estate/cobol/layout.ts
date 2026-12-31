// estate/cobol/layout.ts: data description entries, and where each item lies in its record, to the byte.
// New file: no other file works out a record layout. The sizes and slack bytes are those of IBM Enterprise COBOL for z/OS (Language Reference, DATA DIVISION).
import type { Facts, Place } from "./facts.ts";
import { literalText, type Miss, type Word } from "./source.ts";

export interface Item extends Place {
  level: number;
  name: string;
  picture: string;
  usage: string;
  /** SIGN IS SEPARATE takes a byte of its own. */
  separate: boolean;
  sign: string;
  sync: boolean;
  min: number | null;
  max: number | null;
  occurs: boolean;
  depending: string;
  redefines: string;
  renames: [string, string] | null;
  /** The literal of VALUE. */
  value: string | null;
  constant: number | null;
  /** A clause this reader has no size for. */
  odd: string;
  parent: Item | null;
  children: Item[];
  /** From this child on, a missing copybook makes the place unknown. */
  hole: number;
  align: number;
  offset: number | null;
  /** One occurrence. */
  bytes: number | null;
  /** All occurrences. */
  total: number | null;
  low: number | null;
  high: number | null;
}

const CLAUSES = new Set(
  ("PIC PICTURE USAGE COMP COMPUTATIONAL BINARY PACKED-DECIMAL DISPLAY DISPLAY-1 NATIONAL INDEX POINTER POINTER-32 PROCEDURE-POINTER FUNCTION-POINTER OBJECT VALUE VALUES OCCURS REDEFINES RENAMES " +
    "SYNC SYNCHRONIZED SIGN LEADING TRAILING SEPARATE JUST JUSTIFIED BLANK EXTERNAL GLOBAL IS GROUP-USAGE " +
    "BINARY-CHAR BINARY-SHORT BINARY-LONG BINARY-DOUBLE FLOAT-SHORT FLOAT-LONG").split(" "),
);
const COMP = /^COMP(?:UTATIONAL)?(-[1-6X])?$/;
const USAGES = new Set("BINARY PACKED-DECIMAL DISPLAY DISPLAY-1 NATIONAL INDEX POINTER POINTER-32 PROCEDURE-POINTER FUNCTION-POINTER BINARY-CHAR BINARY-SHORT BINARY-LONG BINARY-DOUBLE FLOAT-SHORT FLOAT-LONG UTF-8".split(" "));

const newItem = (level: number, at: Place): Item => ({
  level, name: "FILLER", picture: "", usage: "", separate: false, sign: "", sync: false, min: 1, max: 1, occurs: false, depending: "", redefines: "", renames: null, value: null, constant: null, odd: "",
  parent: null, children: [], hole: Infinity, align: 1, offset: null, bytes: null, total: null, low: null, high: null, file: at.file, line: at.line,
});

const ALONE = /^(?:COMP-[12]|INDEX|(?:PROCEDURE-|FUNCTION-)?POINTER(?:-32)?|OBJECT REFERENCE|BINARY-(?:CHAR|SHORT|LONG|DOUBLE)|FLOAT-(?:SHORT|LONG))$/;
/** Whether it has a length of its own, so that no item can lie under it. */
const isElementary = (i: Item): boolean => i.picture !== "" || i.odd !== "" || ALONE.test(i.usage);

/** Whether a data description entry starts here: a level number that is not the name of a paragraph. */
export const isEntry = (words: readonly Word[], at: number): boolean =>
  words[at]?.kind === "word" && /^\d{1,2}$/.test(words[at]!.text) && words[at + 1] !== undefined && words[at + 1]!.kind !== "stop";

/** One entry, from its level number to its period. */
export function readEntry(words: readonly Word[], at: number, constants: ReadonlyMap<string, number>): { item: Item; next: number } {
  const item = newItem(Number(words[at]!.text), words[at]!);
  let i = at + 1;
  const first = words[i];
  if (first?.kind === "word" && !CLAUSES.has(first.up) && !COMP.test(first.up)) {
    item.name = first.up;
    i++;
  }
  const count = (w: Word | undefined): number | null => (w === undefined ? null : /^\d+$/.test(w.text) ? Number(w.text) : constants.get(w.up) ?? null);
  const skip = (...ups: string[]): void => {
    while (words[i] && ups.includes(words[i]!.up)) i++;
  };
  while (i < words.length && words[i]!.kind !== "stop") {
    const w = words[i++]!;
    if (w.kind === "gap") item.odd ||= `copybook ${w.text}, which is not among the files, is part of it`;
    if (w.kind !== "word") continue;
    const comp = COMP.exec(w.up);
    if (comp) item.usage = `COMP${comp[1] ?? ""}`;
    else if (USAGES.has(w.up)) item.usage = w.up === "PACKED-DECIMAL" ? "COMP-3" : w.up;
    else if (w.up === "PIC" || w.up === "PICTURE") {
      skip("IS");
      const parts: string[] = [];
      while (i < words.length && words[i]!.kind === "word" && (parts.length === 0 || words[i]!.glued)) parts.push(words[i++]!.up);
      item.picture = parts.join("");
    } else if (w.up === "SIGN" || w.up === "LEADING" || w.up === "TRAILING") {
      if (w.up === "SIGN") skip("IS");
      else i--;
      if (words[i]?.up === "LEADING" || words[i]?.up === "TRAILING") item.sign = words[i++]!.up;
      if (words[i]?.up === "SEPARATE") {
        item.separate = true;
        i++;
      }
    } else if (w.up === "SYNC" || w.up === "SYNCHRONIZED") item.sync = true;
    else if (w.up === "OCCURS") {
      item.occurs = true;
      item.min = item.max = count(words[i]);
      if (words[i]?.up === "UNBOUNDED") item.odd ||= "OCCURS UNBOUNDED has no highest number";
      i++;
      if (words[i]?.up === "TO") {
        item.max = words[i + 1]?.up === "UNBOUNDED" ? null : count(words[i + 1]);
        i += 2;
      }
      skip("TIMES");
    } else if (w.up === "DEPENDING") {
      skip("ON");
      item.depending = words[i++]?.up ?? "";
      if (item.min === item.max) item.min = item.max === null ? null : 1; // OCCURS 10 DEPENDING ON N
    } else if (w.up === "REDEFINES") item.redefines = words[i++]?.up ?? "";
    else if (w.up === "RENAMES") {
      const from = words[i++]?.up ?? "";
      while ((words[i]?.up === "OF" || words[i]?.up === "IN") && words[i + 1]) i += 2;
      const thru = words[i]?.up === "THRU" || words[i]?.up === "THROUGH";
      item.renames = [from, thru ? words[i + 1]?.up ?? "" : from];
      if (thru) i += 2;
    } else if (w.up === "VALUE" || w.up === "VALUES" || w.up === "CONSTANT") {
      skip("IS", "ARE", "AS", "ALL", "GLOBAL");
      const v = words[i];
      if (v?.kind === "literal") item.value = literalText(v.text);
      if ((w.up === "CONSTANT" || item.level === 78) && v && /^\d+$/.test(v.text)) item.constant = Number(v.text);
      if (w.up === "CONSTANT") item.level = 78;
      if (v && v.kind !== "stop") i++;
    } else if (w.up === "GROUP-USAGE") {
      skip("IS");
      item.usage = words[i++]?.up ?? "";
    } else if (w.up === "OBJECT") {
      item.usage = "OBJECT REFERENCE";
      while (i < words.length && words[i]!.kind !== "stop" && !CLAUSES.has(words[i]!.up)) i++;
    } else if (["SQL", "TYPE", "TYPEDEF", "LIKE", "ANY", "DYNAMIC"].includes(w.up)) {
      const from = i - 1;
      while (i < words.length && words[i]!.kind !== "stop") i++;
      item.odd ||= `${words.slice(from, i).map((x) => x.text).join(" ")} has no size this reader knows`;
    } else if (["KEY", "INDEXED"].includes(w.up)) {
      skip("IS", "BY");
    }
  }
  return { item, next: i + 1 };
}

// ---- sizes ----

interface Picture { digits: number; chars: number; wide: number; utf8: number; signed: boolean; /** Only 9, S, V and P. */ numeric: boolean }

function pictureOf(text: string, constants: ReadonlyMap<string, number>): Picture | null {
  const p: Picture = { digits: 0, chars: 0, wide: 0, utf8: 0, signed: false, numeric: true };
  const re = /(CR|DB|[ABEGNPSUVXZ09*+\-/,.$])(?:\(([\w-]+)\))?/y;
  let at = 0;
  while (at < text.length) {
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) return null;
    at = re.lastIndex;
    const n = m[2] === undefined ? 1 : /^\d+$/.test(m[2]) ? Number(m[2]) : constants.get(m[2]);
    if (n === undefined) return null;
    const c = m[1]!;
    if (c === "S") p.signed = true;
    else if (c === "9") {
      p.digits += n;
      p.chars += n;
    } else if (c !== "V" && c !== "P") {
      p.numeric = false;
      if (c === "N" || c === "G") p.wide += n;
      else if (c === "U") p.utf8 += n;
      else p.chars += n * c.length;
    }
  }
  return text === "" ? null : p;
}

/** Bytes of an elementary item, or the reason there is no number. `wide` is LP(64): addresses take 8 bytes. */
function sizeOf(item: Item, usage: string, separate: boolean, constants: ReadonlyMap<string, number>, symbols: string, lp64: boolean): number | string {
  if (item.odd) return item.odd;
  const fixed: Readonly<Record<string, number>> = {
    "COMP-1": 4, "COMP-2": 8, INDEX: lp64 ? 8 : 4, POINTER: lp64 ? 8 : 4, "POINTER-32": 4, "FUNCTION-POINTER": lp64 ? 8 : 4, "PROCEDURE-POINTER": 8, "OBJECT REFERENCE": lp64 ? 8 : 4,
    "BINARY-CHAR": 1, "BINARY-SHORT": 2, "BINARY-LONG": 4, "BINARY-DOUBLE": 8, "FLOAT-SHORT": 4, "FLOAT-LONG": 8,
  };
  if (fixed[usage] !== undefined && item.picture === "") return fixed[usage];
  if (item.picture === "") return "it has no PICTURE and no items under it";
  for (const s of symbols) if (item.picture.includes(s)) return `picture ${item.picture} uses a currency symbol whose length is not worked out`;
  const p = pictureOf(item.picture, constants);
  if (!p) return `picture ${item.picture} is not one this reader knows`;
  const plain = p.numeric && p.digits > 0;
  switch (usage) {
    case "":
    case "DISPLAY":
      if (p.utf8 > 0) return p.chars + p.wide > 0 ? `picture ${item.picture} is not one this reader knows` : p.utf8 * 4;
      if (p.wide > 0) return (p.chars + p.wide) * 2;
      return p.chars + (separate && p.signed ? 1 : 0);
    case "UTF-8":
      return (p.utf8 || p.chars) * 4;
    case "NATIONAL":
    case "DISPLAY-1":
      return (p.chars + p.wide + (separate && p.signed ? 1 : 0)) * 2;
    case "COMP-3":
      if (plain) return Math.floor(p.digits / 2) + 1;
      break;
    case "COMP-6":
      if (plain && !p.signed) return Math.ceil(p.digits / 2);
      break;
    case "COMP-X":
      if (plain && !p.signed && p.digits <= 18) return Math.ceil((p.digits * Math.log2(10)) / 8);
      if (!p.numeric && /^X/.test(item.picture)) return p.chars;
      break;
    case "COMP":
    case "BINARY":
    case "COMP-4":
    case "COMP-5":
      if (plain && p.digits <= 18) return p.digits <= 4 ? 2 : p.digits <= 9 ? 4 : 8;
      if (usage === "COMP-5" && /^X/.test(item.picture)) return p.chars;
  }
  return `picture ${item.picture} with usage ${usage} has no size this reader knows`;
}

/** The boundary SYNCHRONIZED puts an item on. */
function boundary(usage: string, bytes: number | null, lp64: boolean): number {
  if (["COMP", "BINARY", "COMP-4", "COMP-5"].includes(usage)) return bytes === 2 ? 2 : 4;
  if (usage === "COMP-1") return 4;
  if (usage === "COMP-2") return 8;
  if (["INDEX", "POINTER", "PROCEDURE-POINTER", "FUNCTION-POINTER", "OBJECT REFERENCE"].includes(usage)) return lp64 ? 8 : 4;
  return usage === "POINTER-32" ? 4 : 1;
}

// ---- records ----

export interface LayoutOptions { unit: string; facts: Facts; miss: Miss; lp64: boolean; /** A copybook on its own may start below level 01. */ fragment: boolean }

/** Takes the entries of one program or copybook in order, and writes the fields of each record once it is complete. */
export class Records {
  readonly constants = new Map<string, number>();
  /** Letters that CURRENCY SIGN ... PICTURE SYMBOL defines. */
  symbols = "";
  private root: Item | null = null;
  private open: Item[] = [];
  private renames: Item[] = [];
  private gap: string | null = null;
  constructor(private readonly o: LayoutOptions) {}

  read(words: readonly Word[], at: number): { item: Item; next: number } {
    const got = readEntry(words, at, this.constants);
    this.add(got.item);
    return got;
  }

  /** A copybook that is not there: it may add anything to the items that are open. */
  missing(name: string): void {
    this.gap = name;
    for (const i of this.open) if (!isElementary(i)) i.hole = Math.min(i.hole, i.children.length);
    if (this.root) this.root.hole = Math.min(this.root.hole, this.root.children.length);
  }

  private add(item: Item): void {
    if (item.level === 78) {
      if (item.constant !== null) this.constants.set(item.name, item.constant);
      return;
    }
    if (item.level === 88) return;
    if (item.level === 66) {
      this.renames.push(item);
      return;
    }
    if (item.level === 1 || item.level === 77) {
      this.close();
      this.gap = null;
      this.root = newItem(0, item);
    } else if (item.level < 1 || item.level > 49) {
      this.o.miss(item.file, item.line, `level ${item.level} is not a level number: ${item.name} is left out`);
      return;
    } else if (!this.root) {
      this.root = newItem(0, item);
      if (this.gap !== null) this.root.hole = 0;
      else if (!this.o.fragment) this.o.miss(item.file, item.line, `${item.name} stands in no record: its offset counts from the first such item`);
    }
    while (this.open.length > 0 && this.open.at(-1)!.level >= item.level) this.open.pop();
    const above = this.open.at(-1);
    if (above && isElementary(above)) {
      if (this.gap === null) this.o.miss(item.file, item.line, `${item.name} stands under ${above.name}, which has a length of its own`);
      else { // the record it belongs to starts in the missing copybook
        this.close();
        this.root = newItem(0, item);
        this.root.hole = 0;
      }
    }
    const parent = this.open.at(-1) ?? this.root!;
    item.parent = parent === this.root ? null : parent;
    parent.children.push(item);
    this.open.push(item);
  }

  /** The record is complete: works out its layout and writes its fields. */
  close(): void {
    const root = this.root;
    const renames = this.renames;
    this.root = null;
    this.open = [];
    this.renames = [];
    if (!root) return;
    this.measure(root, "", { sign: "", separate: false }, false);
    const placed = root.children.some((c) => c.level === 1 || c.level === 77);
    // Slack bytes in a piece of a record depend on where the piece is copied to.
    const known = placed || root.align === 1;
    if (!known) this.o.miss(root.file, root.line, "items with SYNCHRONIZED in a copybook that does not start a record: their offsets depend on the record it is copied into");
    this.place(root, 0, known);
    const byName = new Map<string, Item>();
    const write = (i: Item, path: string): void => {
      const name = path ? `${path}.${i.name}` : i.name;
      if (!byName.has(i.name)) byName.set(i.name, i);
      this.o.facts.field({ unit: this.o.unit, name, type: typeOf(i), offset: i.offset, bytes: i.bytes, file: i.file, line: i.line });
      if (i.max === null && i.occurs && !i.odd) this.o.miss(i.file, i.line, `the OCCURS number of ${i.name} is not known: the offsets after it are not given`);
      if (i.depending) this.o.miss(i.file, i.line, `${i.name} varies in length with ${i.depending}: the offsets after it and the length of its record are not given`);
      for (const c of i.children) write(c, name);
    };
    for (const c of root.children) write(c, "");
    for (const r of renames) {
      const from = byName.get(r.renames?.[0] ?? ""), to = byName.get(r.renames?.[1] ?? "");
      const end = to && to.offset !== null && to.total !== null ? to.offset + to.total : null;
      const start = from?.offset ?? null;
      if (!from || !to) this.o.miss(r.file, r.line, `${r.name} RENAMES an item that is not in the record before it`);
      this.o.facts.field({
        unit: this.o.unit, name: root.children[0] ? `${root.children[0].name}.${r.name}` : r.name, type: `RENAMES ${[...new Set(r.renames)].join(" THRU ")}`,
        offset: start, bytes: start === null || end === null ? null : end - start, file: r.file, line: r.line,
      });
    }
  }

  /** Sizes of elementary items, and the boundary each group needs. USAGE, SIGN and SYNCHRONIZED of a group hold for the items in it. */
  private measure(i: Item, usage: string, sign: { sign: string; separate: boolean }, sync: boolean): void {
    i.usage ||= usage;
    if (i.sign) sign = { sign: i.sign, separate: i.separate };
    i.sync ||= sync;
    if (i.children.length === 0) {
      if (i.hole !== Infinity) return; // the missing copybook may hold its items, or start something new
      i.separate = sign.separate;
      i.sign = sign.sign;
      const size = sizeOf(i, i.usage, sign.separate, this.constants, this.symbols, this.o.lp64);
      if (typeof size === "number") i.bytes = i.low = i.high = size;
      else this.o.miss(i.file, i.line, `the length of ${i.name} is not known: ${size}`);
      i.align = i.sync ? boundary(i.usage, i.bytes, this.o.lp64) : 1;
      return;
    }
    for (const c of i.children) {
      this.measure(c, i.usage, sign, i.sync);
      i.align = Math.max(i.align, c.align);
    }
  }

  /** `at` counts from the start of the record; `known` is false once something before the item has no fixed length. */
  private place(i: Item, at: number, known: boolean): void {
    i.offset = known ? at : null;
    if (i.children.length > 0) {
      let pos = at, here = known, exact = known || i.align === 1;
      let low: number | null = 0, high: number | null = 0;
      let before: Item | null = null;
      const names = new Map<string, Item>();
      i.children.forEach((c, n) => {
        if (n === i.hole) here = exact = false;
        if (c.redefines) {
          const target = names.get(c.redefines);
          if (!target) {
            if (c.level !== 1 && c.level !== 77) this.o.miss(c.file, c.line, `${c.name} REDEFINES ${c.redefines}, which is not beside it: its offset is not given`);
            this.place(c, 0, c.level === 1 || c.level === 77);
          } else {
            const start = target.offset;
            const fits = start === null || start % lead(c) === 0;
            if (!fits) this.o.miss(c.file, c.line, `${c.name} REDEFINES ${c.redefines}, which is not on the boundary its SYNCHRONIZED item needs: its offsets are not given`);
            this.place(c, start ?? 0, start !== null && fits);
            if (c.total === null) here = exact = false;
            else if (start !== null) {
              pos = Math.max(pos, start + c.total);
              if (target.total !== null && c.total > target.total) low = high = null;
            }
            else if (target.total === null || c.total > target.total) exact = false;
          }
          names.set(c.name, c);
          return;
        }
        const need = lead(c);
        if (here && pos % need !== 0) {
          const slack = need - (pos % need);
          grow(before, slack);
          pos += slack;
        }
        this.place(c, pos, here);
        if (c.total === null) here = exact = false;
        else pos += c.total;
        low = low === null || c.low === null || c.min === null ? null : low + c.low * c.min;
        high = high === null || c.high === null || c.max === null ? null : high + c.high * c.max;
        names.set(c.name, c);
        before = c;
      });
      if (i.hole !== Infinity) {
        exact = false;
        low = high = null;
      }
      i.bytes = exact ? pos - at : null;
      if (i.bytes !== null && i.occurs && i.align > 1) i.bytes += (i.align - (i.bytes % i.align)) % i.align; // so that every occurrence starts alike
      i.low = i.align === 1 ? low : null;
      i.high = i.align === 1 ? high : null;
    }
    i.total = i.bytes === null || i.max === null || i.depending ? null : i.bytes * i.max;
  }
}

/** The boundary the first elementary item in it needs. */
function lead(i: Item): number {
  let at = i;
  while (at.children[0]) at = at.children[0];
  return at.align;
}

/** Slack bytes take the level of the elementary item before them, so they count in the groups that end with it. */
function grow(before: Item | null, slack: number): void {
  const groups: Item[] = [];
  for (let at = before; at && at.children.length > 0; at = at.children.at(-1)!) {
    if (at.occurs || at.children.at(-1)!.redefines) return;
    groups.push(at);
  }
  for (const g of groups) {
    if (g.bytes !== null) g.bytes += slack;
    if (g.total !== null) g.total += slack;
  }
}

function typeOf(i: Item): string {
  const parts: string[] = [];
  if (i.children.length > 0 || (i.picture === "" && i.usage === "")) {
    parts.push("GROUP");
    if (i.bytes === null && i.low !== null && i.high !== null && i.low !== i.high) parts.push(`OF ${i.low} TO ${i.high} BYTES`);
  } else {
    if (i.picture) parts.push(`PIC ${i.picture}`);
    if (i.usage && i.usage !== "DISPLAY") parts.push(i.usage);
    if (i.sign && i.picture.includes("S")) parts.push(`SIGN ${i.sign}${i.separate ? " SEPARATE" : ""}`);
    if (i.sync) parts.push("SYNC");
  }
  if (i.occurs) parts.push(`OCCURS ${i.depending ? `${i.min ?? "?"} TO ` : ""}${i.max ?? "?"}${i.depending ? ` DEPENDING ON ${i.depending}` : ""}`);
  if (i.redefines) parts.push(`REDEFINES ${i.redefines}`);
  return parts.join(" ");
}
