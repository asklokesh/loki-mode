import "./home-guard.ts";
// Finds code hidden behind a trailing line comment: a `//` comment that follows code on its own line and whose text ends like a
// property list or a statement. The house style packs several fields on one line, so a comment added in the middle silently removes
// everything after it (2026-12-09: `last_run` was always null in GET /v1/changes, and fix.round lost fix_resume and cache_read_tokens
// for three weeks). Comment ranges come from the TypeScript parser, so `//` inside a string, a template or a regular expression is
// never read as a comment. Usage: bun comment-swallow.ts <repo root> <file>...   Prints one line per hit and "hits N in M files".
import { readFileSync } from "node:fs";
const ts = (await import(process.argv[2]! + "/loki-ts/node_modules/typescript/lib/typescript.js")).default;
const files = process.argv.slice(3);
const CODE_END = /(?:[A-Za-z_$][\w$]*\??: [^:]{1,120}(?:\?\?|\|\||&&|===|\?\.)[^:]{0,80},|[A-Za-z_$][\w$]*\??: [\w$.?()!\[\]"'` -]{1,80},\s*[A-Za-z_$][\w$]*\??: [\w$.?()!\[\]"'` -]{1,80},?|\b(?:const|let|return|await|throw)\b [^.]{1,160};)\s*$/;
let hits = 0;
for (const f of files) {
  const text = readFileSync(f, "utf8");
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, false, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const seen = new Set<number>();
  const check = (r: { kind: number; pos: number; end: number }) => {
    if (r.kind !== ts.SyntaxKind.SingleLineCommentTrivia || seen.has(r.pos)) return; seen.add(r.pos);
    const ls = text.lastIndexOf("\n", r.pos - 1) + 1;
    if (!text.slice(ls, r.pos).trim()) return; // a comment on its own line
    const body = text.slice(r.pos + 2, r.end);
    if (CODE_END.test(body)) { hits++; const { line } = sf.getLineAndCharacterOfPosition(r.pos); console.log(`${f}:${line + 1}: ${body.trim().slice(-120)}`); }
  };
  const visit = (n: any) => {
    const kids = n.getChildren(sf);
    if (kids.length === 0) for (const r of ts.getTrailingCommentRanges(text, n.getEnd()) ?? []) check(r); // every token: a trailing comment follows a comma or brace as often as a node
    for (const k of kids) visit(k);
  };
  visit(sf);
}
console.log(`hits ${hits} in ${files.length} files`);
