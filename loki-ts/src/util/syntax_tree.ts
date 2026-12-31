// THE SYNTAX TREE OF A SOURCE FILE, read by tree-sitter with the grammar files its own maintainers publish (loki-ts/data/grammars, with their licences). New file: no other module holds a parser.
// It never guesses: a file that has no grammar here, a grammar file that is missing or is not the one named below, gives no tree and the reason in plain words. No network, no writes.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import type { Language, Node as RawNode, Parser } from "web-tree-sitter";
import { REPO_ROOT } from "./paths.ts";

/** One node: `start` to `end` are places in the text. `field`: what it is to its parent. `gap`: the text here is not the language's (an error), or something is missing here. */
export interface SyntaxNode { type: string; field: string | null; named: boolean; start: number; end: number; parent: SyntaxNode | null; children: SyntaxNode[]; gap?: true }
export type Tree = { root: SyntaxNode } | { why: string };

/** The npm package, its exact version and the SHA-256 of the file in it. Each is kept brotli-compressed (<name>.br) to keep the install small; the sum is of the published bytes. */
const FILES = {
  runtime: ["web-tree-sitter.wasm", "b64cf74c14a04c90fd4fc8a343632fd25a29ef9d91ae0ada0fe3eaf80cdcd658"], // web-tree-sitter 0.27.3
  javascript: ["tree-sitter-javascript.wasm", "5fb488d0cabb4775a594bab85682de5ad6ce83c0d6ac997a9f82dd084d571240"], // tree-sitter-javascript 0.25.0
  typescript: ["tree-sitter-typescript.wasm", "778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d"], // tree-sitter-typescript 0.23.2
  tsx: ["tree-sitter-tsx.wasm", "79e5da75ea62855a0cd67177685f0164eac87d5f630b3cbe1e0a099751ad30f8"], // tree-sitter-typescript 0.23.2
} as const;
type Grammar = Exclude<keyof typeof FILES, "runtime">;
const grammarOf = (path: string): Grammar | null => (/\.tsx$/.test(path) ? "tsx" : /\.[cm]?ts$/.test(path) ? "typescript" : /\.[cm]?jsx?$/.test(path) ? "javascript" : null);

/** Where the grammar files are; LOKI_GRAMMARS_DIR is for tests. */
const file = (name: keyof typeof FILES): Uint8Array => {
  const [at, sum] = FILES[name]; let bytes: Uint8Array;
  try { bytes = readFileSync(join(process.env["LOKI_GRAMMARS_DIR"] || join(REPO_ROOT, "loki-ts", "data", "grammars"), `${at}.br`)); } catch { throw new Error(`the grammar file ${at} is missing from this install`); }
  try { bytes = brotliDecompressSync(bytes); } catch { bytes = new Uint8Array(); } // a damaged file fails the sum below
  if (createHash("sha256").update(bytes).digest("hex") !== sum) throw new Error(`the grammar file ${at} is not the one Loki was built with`);
  return bytes;
};
let made: Promise<typeof import("web-tree-sitter")> | null = null;
const loaded = new Map<Grammar, Promise<Language>>();
async function parserFor(g: Grammar): Promise<Parser> {
  made ??= (async () => { const m = await import("web-tree-sitter"); await m.Parser.init({ wasmBinary: file("runtime") }); return m; })();
  const m = await made; let l = loaded.get(g); if (!l) loaded.set(g, (l = m.Language.load(file(g))));
  const p = new m.Parser(); p.setLanguage(await l); return p;
}
/** The tree of one file, by its ending. */
export async function treeOf(path: string, text: string): Promise<Tree> {
  const g = grammarOf(path); if (g === null) return { why: "Loki has no grammar for its language" };
  let p: Parser; try { p = await parserFor(g); } catch (e) { return { why: (e as Error).message.split("\n")[0]!.slice(0, 200) }; }
  try {
    let read = text, js: string | null | undefined;
    const only = (spans: readonly [number, number][]): string | null => { const t = blank(read, spans); if (t === read) return null; if (js === undefined) js = emitted(g, text); return js !== null && emitted(g, t) === js ? t : null; };
    for (;;) {
      const root = plain(p, read); if (!root) return { why: "its text could not be parsed" };
      const off = g === "javascript" ? [] : loose(root, read);
      if (off.length > 0) { const t = only(off); if (t === null) return { why: "a place the grammar misreads is not only a type" }; read = t; continue; }
      const all = [...nodesOf(root, (n) => !n.gap)], was = read;
      // a type the grammar cannot read: the place itself, or, where it says something is missing, what ends there (the largest first)
      for (const n of all) if (n.gap) for (const x of n.end > n.start ? [n] : all.filter((x) => x.end === n.start && x.end > x.start)) { const t = only([[x.start, x.end]]); if (t !== null) { read = t; break; } }
      if (read === was) return { root }; // with the gaps that are more than a type, if any
    }
  } catch (e) { return { why: `its text could not be parsed: ${(e as Error).message.slice(0, 120)}` }; } finally { p.delete(); }
}
const blank = (text: string, spans: readonly [number, number][]): string => { for (const [a, b] of spans) text = text.slice(0, a) + text.slice(a, b).replace(/[^\n]/g, " ") + text.slice(b); return text; }; // the places stay
/** The JavaScript Bun makes of the text, which has no types in it. Spaces may stand for a part of the text only when this stays the same to the byte: then the part was a type, and does nothing when the program runs.
 *  Null when Bun cannot read the text, or there is no Bun. */
function emitted(g: Grammar, text: string): string | null {
  if (typeof Bun === "undefined") return null;
  try { return new Bun.Transpiler({ loader: g === "typescript" ? "ts" : g === "tsx" ? "tsx" : "jsx", deadCodeElimination: false }).transformSync(text); } catch { return null; }
}
function plain(p: Parser, text: string): SyntaxNode | null {
  const tree = p.parse(text); if (!tree) return null;
  const c = tree.walk(), node = (n: RawNode, parent: SyntaxNode | null): SyntaxNode => ({ type: n.type, field: c.currentFieldName, named: n.isNamed, start: n.startIndex, end: n.endIndex, parent, children: [], ...(n.isError || n.isMissing ? { gap: true as const } : {}) });
  const root = node(c.currentNode, null); let at = root;
  for (let down = true; ;) { // no recursion: a long chain of operators is deep
    if (down && c.gotoFirstChild()) { const x = node(c.currentNode, at); at.children.push(x); at = x; continue; }
    if (c.gotoNextSibling()) { const x = node(c.currentNode, at.parent); at.parent!.children.push(x); at = x; down = true; continue; }
    if (!c.gotoParent()) break; at = at.parent!; down = false;
  }
  c.delete(); tree.delete();
  // a comment behind a statement is no part of it, though the grammar may put it there
  const all = [...nodesOf(root)], was = new Map<SyntaxNode, number>(); for (let i = all.length - 1; i >= 0; i--) { const n = all[i]!, full = n.children.filter((x) => x.end > x.start), z = full.at(-1), y = full.findLast((x) => x.type !== "comment"); if (z && y && (z !== y || was.has(y)) && n.end === (was.get(z) ?? z.end)) { was.set(n, n.end); n.end = y.end; } }
  return root;
}
/** What the TypeScript grammar (0.23.2) binds otherwise than the language: `!`, `as T`, `satisfies T` and the type arguments of a call to all of `a && b` or `await b`, where they belong to `b` alone, and `tag<T>`text``
 *  as two comparisons. It only proposes: the text is read again with spaces there when that takes nothing but a type away (emitted). */
function loose(root: SyntaxNode, text: string): [number, number][] {
  const out: [number, number][] = [], LOW = /^(?:binary|unary|await|yield|ternary|as|satisfies)_expression$/, sign = (n: SyntaxNode | undefined): string => (n?.type === "binary_expression" ? childOf(n, "operator")?.type ?? "" : "");
  for (const n of nodesOf(root)) {
    const of = n.children[0], types = n.type === "call_expression" ? n.children.find((c) => c.type === "type_arguments") : undefined;
    if (n.type === "non_null_expression" && LOW.test(of?.type ?? "")) out.push([text.lastIndexOf("!", n.end - 1), n.end]);
    else if (/^(?:as|satisfies)_expression$/.test(n.type) && /^(?:[=!]==?|&&?|\|\|?|\^|\?\?)$/.test(sign(of))) out.push([n.children.find((c) => c.type === "as" || c.type === "satisfies")!.start, n.end]);
    else if (types && LOW.test(childOf(n, "function")?.type ?? "")) out.push([types.start, types.end]);
    else if (sign(n) === ">" && childOf(n, "right")?.type === "template_string") { let x: SyntaxNode | undefined = n; while (x!.field === "right" && /^[|&]$/.test(sign(x!.parent ?? undefined))) x = x!.parent!; for (x = x === n ? of : x; /^[|&]$/.test(sign(x)); ) x = childOf(x!, "left"); if (sign(x) === "<") out.push([childOf(x!, "operator")!.start, childOf(n, "operator")!.end]); }
  }
  return out;
}
/** Every node, in the order of the text; `into` false leaves out what is inside one. */
export function* nodesOf(root: SyntaxNode, into: (n: SyntaxNode) => boolean = () => true): Generator<SyntaxNode> {
  const todo = [root]; while (todo.length > 0) { const n = todo.pop()!; yield n; if (n === root || into(n)) for (let i = n.children.length - 1; i >= 0; i--) todo.push(n.children[i]!); }
}
/** The child that is `field` to its parent. */
export const childOf = (n: SyntaxNode, field: string): SyntaxNode | undefined => n.children.find((c) => c.field === field);
/** True when `next` is `was` with texts put in at `puts` and nothing else: every node of `was`, by its type and its first and last word (a comment is none), is in `next`, and `next` has no error `was` has not. */
export function sameShape(was: SyntaxNode, next: SyntaxNode, puts: readonly { at: number; text: string }[]): boolean {
  const order = [...puts].sort((a, b) => a.at - b.at), words = new Map<number, number>(), known = new Set<string>(), leaf = (n: SyntaxNode): boolean => n.children.length === 0 && n.end > n.start && n.type !== "comment"; let k = 0, more = 0, count = 0;
  for (const n of nodesOf(was)) if (leaf(n)) { while (order[k] && order[k]!.at <= n.start) { more += order[k]!.text.length; k++; } words.set(n.start + more, count++); }
  const spans = (root: SyntaxNode, id: (n: SyntaxNode) => number | undefined, each: (key: string, n: SyntaxNode) => void): void => {
    const ends = new Map<SyntaxNode, [number, number]>(), all = [...nodesOf(root)];
    for (let i = all.length - 1; i >= 0; i--) { const n = all[i]!; let e = ends.get(n); if (leaf(n)) { const w = id(n); e = w === undefined ? undefined : [w, w]; if (e) ends.set(n, e); } if (!e) continue; each(`${n.type} ${e[0]} ${e[1]}`, n); if (n.parent) { const p = ends.get(n.parent); ends.set(n.parent, p ? [Math.min(p[0], e[0]), Math.max(p[1], e[1])] : [e[0], e[1]]); } }
  };
  const gaps = (root: SyntaxNode): number => { let g = 0; for (const n of nodesOf(root)) if (n.gap) g++; return g; }; if (gaps(next) > gaps(was)) return false;
  let good = true, at = 0; spans(next, (n) => words.get(n.start), (key) => known.add(key)); const own = new Map<SyntaxNode, number>(); for (const n of nodesOf(was)) if (leaf(n)) own.set(n, at++);
  spans(was, (n) => own.get(n), (key) => { if (!known.has(key)) good = false; });
  return good;
}
