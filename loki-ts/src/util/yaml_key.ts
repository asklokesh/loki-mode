// loki-ts/src/util/yaml_key.ts -- a two-level yaml key reader (no YAML dependency).
// yamlKey(text, "budgets", "run_cap_s") reads `budgets:` then `  run_cap_s: v`. Only a key at the
// block's FIRST-CHILD indent counts, so `budgets.per_stage.run_cap_s` (a deeper key of the same
// name) is ignored. A one-line flow map (`budgets: { per_run: 5 }`) is read too. CRLF is normalized; a trailing comment is stripped; quotes are removed.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { escapeRegex } from "./regex_escape.ts";

/** The text of each existing, readable loki.yaml then loki.yml in repoDir (unreadable files skipped). { yamlOnly: true } reads loki.yaml only. */
export function lokiYamlTexts(repoDir: string, opts: { yamlOnly?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const f of opts.yamlOnly ? ["loki.yaml"] : ["loki.yaml", "loki.yml"]) {
    const p = join(repoDir, f);
    if (!existsSync(p)) continue;
    try { out.push(readFileSync(p, "utf8")); } catch { /* unreadable */ }
  }
  return out;
}

// A whole quoted scalar (a comment may follow) keeps its " #" and loses its escapes; anything else drops the comment and one outer quote pair.
const QUOTED = /^(?:"((?:\\.|[^"\\])*)"|'((?:''|[^'])*)')(?:[ \t]+#.*)?$/;
const ESC: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", " ": " ", t: "\t", n: "\n", N: "\u0085", L: "\u2028", P: "\u2029" };
const unescape = (s: string): string => s.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (all, e: string) => e.length > 1 ? (parseInt(e.slice(1), 16) <= 0x10ffff ? String.fromCodePoint(parseInt(e.slice(1), 16)) : all) : ESC[e] ?? all);
const clean = (v: string): string => {
  const s = v.trim(), m = QUOTED.exec(s);
  if (m) return m[1] !== undefined ? unescape(m[1]) : m[2]!.replace(/''/g, "'");
  return v.replace(/(^|[ \t]+)#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
};

/** A scalar folded over more deeply indented lines (the Hub's settings save wraps at 80 columns), joined; also the index of its last line. */
function folded(lines: string[], i: number, first: string, indent: number): [string, number] {
  let v = first.trim(), j = i;
  const quote = v[0] === '"' || v[0] === "'" ? v[0] : "";
  const done = (): boolean => (quote ? QUOTED.test(v) : /(^|[ \t])#/.test(v));
  if (v === "" || /^[|>&*![{#]/.test(v) || done()) return [first, i];
  let blank = 0;
  for (let k = i + 1; k < lines.length; k++) {
    const l = lines[k]!, t = l.trim();
    if (t === "") { blank++; continue; }
    if (l.search(/\S/) <= indent || (!quote && t.startsWith("#"))) break;
    const escapedBreak = quote === '"' && !blank && /\\*$/.exec(v)![0].length % 2 === 1;
    v = escapedBreak ? v.slice(0, -1) + t : v + (blank ? "\n".repeat(blank) : " ") + t;
    blank = 0; j = k;
    if (done()) break;
  }
  return [v, j];
}

/** The value of `key` in a one-line flow map body ("a: 1, b: 'x,y'"); commas inside quotes do not split. */
function flowKey(body: string, key: string): string | null {
  const parts: string[] = [];
  let cur = "";
  let q: string | null = null;
  for (const c of body) {
    if (q) { if (c === q) q = null; cur += c; }
    else if (c === '"' || c === "'") { q = c; cur += c; }
    else if (c === ",") { parts.push(cur); cur = ""; }
    else cur += c;
  }
  parts.push(cur);
  const want = new RegExp(`^\\s*${escapeRegex(key)}\\s*:\\s*(.*)$`);
  for (const part of parts) {
    const kv = want.exec(part);
    if (kv) { const v = clean(kv[1]!); return v === "" ? null : v; }
  }
  return null;
}

export function yamlKey(text: string, parent: string, key: string): string | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const flow = new RegExp(`^${escapeRegex(parent)}:[ \\t]*\\{(.*)\\}[ \\t]*(?:#.*)?$`);
  for (const l of lines) { const fm = flow.exec(l); if (fm) return flowKey(fm[1]!, key); }
  const head = new RegExp(`^${escapeRegex(parent)}:[ \\t]*(?:#.*)?$`);
  const start = lines.findIndex((l) => head.test(l));
  if (start < 0) return null;
  const want = new RegExp(`^${escapeRegex(key)}:[ \\t]*(.*)$`);
  let indent: string | null = null;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.trim() === "" || /^[ \t]*#/.test(l)) continue;
    const m = /^([ \t]+)(\S.*)$/.exec(l);
    if (!m) break; // back at column 0: the parent block ended
    if (indent === null) indent = m[1]!;
    if (m[1] !== indent) continue; // deeper or inconsistent: not a first-child key
    const kv = want.exec(m[2]!);
    if (!kv) continue;
    const v = clean(folded(lines, i, kv[1]!, indent.length)[0]);
    return v === "" ? null : v;
  }
  return null;
}

/** A list under a top-level key (`key: [a, b]` or `key:` then `  - item` lines), or under `parent:` when parent is given. Comments are stripped, quotes removed; absent gives []. */
export function yamlList(text: string, parent: string | null, key: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = -1, indent = "";
  if (parent === null) i = lines.findIndex((l) => new RegExp(`^${escapeRegex(key)}:`).test(l));
  else {
    const start = lines.findIndex((l) => new RegExp(`^${escapeRegex(parent)}:[ \\t]*(?:#.*)?$`).test(l));
    for (let j = start + 1; start >= 0 && j < lines.length; j++) {
      const l = lines[j]!;
      if (l.trim() === "" || /^[ \t]*#/.test(l)) continue;
      const m = /^([ \t]+)(\S.*)$/.exec(l);
      if (!m) break;
      if (indent === "") indent = m[1]!;
      if (m[1] === indent && new RegExp(`^${escapeRegex(key)}:`).test(m[2]!)) { i = j; break; }
    }
  }
  if (i < 0) return [];
  let rest = lines[i]!.replace(new RegExp(`^[ \\t]*${escapeRegex(key)}:[ \\t]*`), "").replace(/[ \t]+#.*$/, "").trim();
  if (rest.startsWith("[")) for (let j = i + 1; j < lines.length && !rest.endsWith("]") && /^[ \t]/.test(lines[j]!); j++) rest += ` ${lines[j]!.replace(/[ \t]+#.*$/, "").trim()}`;
  const flow = /^\[(.*)\]$/.exec(rest);
  if (flow) return flow[1]!.split(",").map((x) => clean(x)).filter((x) => x !== "");
  const items: string[] = [];
  for (let j = i + 1; j < lines.length; j++) {
    const t = lines[j]!;
    if (t.trim() === "" || /^[ \t]*#/.test(t)) continue;
    const it = /^([ \t]*)-[ \t]+(.*)$/.exec(t);
    if (!it || (parent !== null && it[1]!.length < indent.length)) break; // dashes at the key's own indent are still its items
    const [whole, end] = folded(lines, j, it[2]!, it[1]!.length);
    j = end;
    const v = clean(whole);
    if (v !== "") items.push(v);
  }
  return items;
}
