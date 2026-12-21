// Reads a SCIP index, the open format the adopted indexers write (scip-code/scip, scip.proto, Apache-2.0). Only the fields Loki needs: each document's
// path and, for each occurrence, its line, its symbol and whether it is a definition. The wire format is protobuf; unknown fields are skipped, as the format asks.
export interface ScipOccurrence {
  symbol: string;
  /** 1-based. */
  line: number;
  definition: boolean;
}
export interface ScipDocument {
  path: string;
  occurrences: ScipOccurrence[];
}
/** The package a symbol belongs to and its name, from the symbol string. */
export interface ScipSymbol {
  pkg: string;
  /** The name a person would search for: the last named part. */
  name: string;
  /** The parts after the file, so the same symbol matches when one index saw the source file and another the published one. */
  tail: string;
}

class Reader {
  at = 0;
  constructor(readonly b: Uint8Array) {}
  get done(): boolean {
    return this.at >= this.b.length;
  }
  varint(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      const byte = this.b[this.at++];
      if (byte === undefined) throw new Error("the SCIP index ends in the middle of a value");
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 128;
    }
    throw new Error("the SCIP index holds a number that is too long");
  }
  bytes(): Uint8Array {
    const n = this.varint();
    if (this.at + n > this.b.length) throw new Error("the SCIP index ends in the middle of a value");
    const out = this.b.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.at += 8;
    else if (wire === 2) this.bytes();
    else if (wire === 5) this.at += 4;
    else throw new Error(`the SCIP index holds an unknown value type ${wire}`);
  }
}
const utf8 = new TextDecoder();

function fields(b: Uint8Array, on: (field: number, wire: number, r: Reader) => boolean): void {
  const r = new Reader(b);
  while (!r.done) {
    const tag = r.varint();
    const wire = tag % 8;
    if (!on(Math.floor(tag / 8), wire, r)) r.skip(wire);
  }
}

function firstNumber(b: Uint8Array): number {
  let line = 0;
  fields(b, (f, wire, r) => {
    if (f !== 1 || wire !== 0) return false;
    line = r.varint();
    return true;
  });
  return line;
}

function occurrence(b: Uint8Array): ScipOccurrence {
  let symbol = "";
  let roles = 0;
  let old: number | null = null;
  let typed: number | null = null;
  fields(b, (f, wire, r) => {
    if (f === 1 && wire === 2) old = new Reader(r.bytes()).varint();
    else if (f === 1 && wire === 0) old = old ?? r.varint();
    else if (f === 2 && wire === 2) symbol = utf8.decode(r.bytes());
    else if (f === 3 && wire === 0) roles = r.varint();
    else if ((f === 8 || f === 9) && wire === 2) typed = firstNumber(r.bytes());
    else return false;
    return true;
  });
  return { symbol, line: (typed ?? old ?? 0) + 1, definition: roles % 2 === 1 };
}

function document(b: Uint8Array): ScipDocument {
  const doc: ScipDocument = { path: "", occurrences: [] };
  fields(b, (f, wire, r) => {
    if (wire !== 2) return false;
    if (f === 1) doc.path = utf8.decode(r.bytes());
    else if (f === 2) doc.occurrences.push(occurrence(r.bytes()));
    else return false;
    return true;
  });
  return doc;
}

export function readScip(b: Uint8Array): ScipDocument[] {
  const docs: ScipDocument[] = [];
  fields(b, (f, wire, r) => {
    if (f !== 2 || wire !== 2) return false;
    docs.push(document(r.bytes()));
    return true;
  });
  return docs;
}

/** `<scheme> <manager> <package> <version> <descriptors>`; a double space is an escaped space. Null for a symbol local to one file. */
export function parseSymbol(s: string): ScipSymbol | null {
  if (s.startsWith("local ")) return null;
  const parts: string[] = [];
  let word = "";
  let i = 0;
  while (i < s.length && parts.length < 4) {
    if (s[i] !== " ") {
      word += s[i++];
      continue;
    }
    if (s[i + 1] === " ") {
      word += " ";
      i += 2;
      continue;
    }
    parts.push(word);
    word = "";
    i += 1;
  }
  if (parts.length < 4) return null;
  const tail = s.slice(i).replace(/^(?:(?:`(?:[^`]|``)*`|[\w+$-]+)\/)+/, "");
  const names = [...tail.matchAll(/`((?:[^`]|``)*)`|([\w+$-]+)/g)].map((m) => (m[1] ?? m[2] ?? "").replaceAll("``", "`"));
  const name = names.at(-1) ?? "";
  if (name === "") return null;
  return { pkg: parts[2] === "." ? "" : parts[2]!, name, tail };
}
