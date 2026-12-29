// STUBS OF THE ADDED NAMES (#890). A test that calls a name the change adds fails on the base commit because the name is not there, whatever the test checks.
// To learn whether it checks behavior, the base commit is given a stand-in for each added name: one that exists, can be called, and returns a value that is
// equal to nothing (Go: the zero values of its results). A test that then fails on an assertion asks something of the code; one that passes, or fails for another reason, only shows that a name
// is new. New file: no other module makes stand-ins for code (util/wall_cases.ts writes tests, never code). No I/O.
import { escapeRegex } from "./regex_escape.ts";
import { codeText } from "./check_result.ts";
import { symbolSpans } from "./context_pack.ts";
import { childOf, nodesOf, sameShape, type SyntaxNode, treeOf } from "./syntax_tree.ts";

export type StubLanguage = "js" | "py" | "go";
/** The language stubs can be written in for a file, or null: a test that needs a stub in any other language does not count. */
export function stubLanguage(path: string): StubLanguage | null {
  if (/\.[cm]?[jt]sx?$/.test(path)) return "js";
  return path.endsWith(".py") ? "py" : path.endsWith(".go") ? "go" : null;
}
export const NO_STUB_LANGUAGE = "stub run not supported";
/** One file of the base commit with the stand-ins added: its whole new text. */
export interface Stub { path: string; text: string; names: string[] }
/** A changed source file: its text on the base commit (null when the change adds it) and on the change. */
export interface ChangedSource { path: string; base: string | null; head: string }

const JS_VALUE = "__lokiStubValue";
const PY_VALUE = "_loki_stub_value";
const JS_DECL = /^[ \t]*export\s+(default\s+)?(?:declare\s+)?(?:(?:async\s+)?(function)\s*\*?|(?:abstract\s+)?(class)|(?:const\s+)?(enum)|(const|let|var))\s+([A-Za-z_$][\w$]*)([^\n]*)/gm;
const JS_LIST = /^[ \t]*export\s*\{([^}]*)\}([^\n]*)/gm;
const JS_CJS_ONE = /^[ \t]*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/gm;
const JS_CJS_ALL = /^[ \t]*module\.exports\s*=\s*\{([^}]*)\}/m;
const LOCAL_NAME = (n: string): RegExp => new RegExp(`^[ \\t]*(?:export\\s+)?(?:async\\s+)?(?:function\\s*\\*?|class|const|let|var)\\s+${n.replace(/\$/g, "\\$")}(?![\\w$])`, "m");

type Kind = "function" | "class" | "value";
interface JsExport { name: string; kind: Kind }
interface JsModule { exports: Map<string, JsExport>; again: string[]; cjs: boolean }
/** Everything a JS or TS module gives to an importer, read from its export statements. `again`: re-export statements of a relative module, word for word. */
function jsModule(src: string): JsModule {
  const out: JsModule = { exports: new Map(), again: [], cjs: false };
  const add = (name: string, kind: Kind): void => {
    if (!out.exports.has(name)) out.exports.set(name, { name, kind });
  };
  for (const m of src.matchAll(JS_DECL)) {
    const callable = m[2] !== undefined || (m[5] !== undefined && /=\s*(?:async\s*)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/.test(m[7]!));
    const kind: Kind = m[3] !== undefined ? "class" : callable ? "function" : "value";
    add(m[1] === undefined ? m[6]! : "default", kind);
  }
  if (/^[ \t]*export\s+default\s/m.test(src)) add("default", "function");
  for (const m of src.matchAll(JS_LIST)) {
    if (/\bfrom\s*["']\./.test(m[2]!)) {
      out.again.push(m[0].trim());
      continue;
    }
    if (/\bfrom\b/.test(m[2]!)) continue;
    for (const part of m[1]!.split(",")) {
      const [local, as] = part.trim().split(/\s+as\s+/);
      if (!local || local.startsWith("type ")) continue;
      const isClass = new RegExp(`^[ \\t]*(?:abstract\\s+)?class\\s+${local.replace(/\$/g, "\\$")}(?![\\w$])`, "m").test(src);
      add((as ?? local).trim(), isClass ? "class" : "function");
    }
  }
  const one = [...src.matchAll(JS_CJS_ONE)].map((m) => m[1]!);
  const all = JS_CJS_ALL.exec(src)?.[1]?.split(",").map((x) => x.trim().split(/\s*:/)[0]!.trim()).filter((x) => /^[A-Za-z_$][\w$]*$/.test(x)) ?? [];
  if (out.exports.size === 0 && one.length + all.length > 0) {
    out.cjs = true;
    for (const n of [...one, ...all]) add(n, new RegExp(`^[ \\t]*class\\s+${n.replace(/\$/g, "\\$")}(?![\\w$])`, "m").test(src) ? "class" : "function");
  }
  return out;
}
interface Member { name: string; how: "method" | "static" | "get" }
/** The members of each class of a file, from the spans the context pack reads. */
function membersOf(path: string, src: string): Map<string, Member[]> {
  const lines = src.split("\n");
  const out = new Map<string, Member[]>();
  for (const s of symbolSpans(path, src)) {
    const parts = s.name.split(".");
    if (parts.length !== 2) continue;
    const at = lines.slice(Math.max(0, s.start - 1), s.start + 3).find((l) => new RegExp(`(?<![\\w$])${parts[1]!.replace(/\$/g, "\\$")}\\s*[(<=]`).test(l)) ?? "";
    const above = lines.slice(Math.max(0, s.start - 3), s.start + 2).join("\n");
    const isGet = /^\s*(?:(?:public|static|override)\s+)*get\s/.test(at) || /^\s*@(?:functools\.)?(?:cached_)?property\b/m.test(above);
    const isStatic = /^\s*(?:(?:public|override|async)\s+)*static\s/.test(at) || /^\s*@(?:static|class)method\b/m.test(above);
    out.set(parts[0]!, [...(out.get(parts[0]!) ?? []), { name: parts[1]!, how: isGet ? "get" : isStatic ? "static" : "method" }]);
  }
  return out;
}
const jsFunction = "function () { return __lokiStubValue; }";
/** The members of an existing class that the change adds, put on the base commit's class. */
function jsMembers(cls: string, members: readonly Member[]): string[] {
  return members.map((m) => {
    if (m.how === "get") return `Object.defineProperty(${cls}.prototype, ${JSON.stringify(m.name)}, { configurable: true, get() { return ${JS_VALUE}; } });`;
    return `${cls}${m.how === "static" ? "" : ".prototype"}.${m.name} = ${jsFunction};`;
  });
}
function jsClass(members: readonly Member[]): string {
  const own = members.filter((m) => m.name !== "constructor").map((m) => (m.how === "get" ? `get ${m.name}() { return ${JS_VALUE}; }` : `${m.how === "static" ? "static " : ""}${m.name}() { return ${JS_VALUE}; }`));
  return `class { constructor() {} ${own.join(" ")} }`;
}
function jsStub(f: ChangedSource): Stub | null {
  const head = jsModule(f.head);
  const base = jsModule(f.base ?? "");
  const members = membersOf(f.path, f.head);
  const had = membersOf(f.path, f.base ?? "");
  const lines: string[] = [];
  const names: string[] = [];
  let k = 0;
  for (const e of head.exports.values()) {
    if (base.exports.has(e.name)) continue;
    names.push(e.name);
    const value = e.kind === "class" ? jsClass(members.get(e.name) ?? []) : e.kind === "function" ? jsFunction : JS_VALUE;
    if (head.cjs) lines.push(`module.exports.${e.name} = ${value};`);
    else if (e.name === "default") lines.push(`export default ${e.kind === "value" ? value : `(${value})`};`);
    else if (f.base !== null && LOCAL_NAME(e.name).test(f.base)) lines.push(`export { ${e.name} };`);
    else {
      k++;
      lines.push(`const __lokiStub${k} = ${value};`, `export { __lokiStub${k} as ${e.name} };`);
    }
  }
  for (const [cls, ms] of f.base === null ? [] : members) {
    if (!LOCAL_NAME(cls).test(f.base!)) continue;
    const fresh = ms.filter((m) => m.name !== "constructor" && !(had.get(cls) ?? []).some((x) => x.name === m.name));
    lines.push(...jsMembers(cls, fresh));
    names.push(...fresh.map((m) => `${cls}.${m.name}`));
  }
  const again = head.again.filter((s) => !base.again.includes(s));
  if (names.length + again.length === 0) return null;
  const own = f.base ?? "";
  const start = own.startsWith("#!") ? own.indexOf("\n") + 1 : 0; // a program's first line stays first
  const text = `${own.slice(0, start)}// @ts-nocheck\n${own.slice(start)}\nconst ${JS_VALUE} = Object.freeze({ lokiStub: true });\n${[...again, ...lines].join("\n")}\n`;
  return { path: f.path, text, names };
}

const PY_TOP = /^(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?/;
const PY_ASSIGN = /^([A-Za-z_]\w*)\s*(?::[^=\n]+)?=(?!=)/;
interface PyName { name: string; kind: Kind; async: boolean; bases: string }
function pyNames(src: string): Map<string, PyName> {
  const out = new Map<string, PyName>();
  for (const l of src.split("\n")) {
    const d = PY_TOP.exec(l);
    if (d) out.set(d[2]!, { name: d[2]!, kind: d[1] === "class" ? "class" : "function", async: l.startsWith("async"), bases: d[3] ?? "" });
    const a = d ? null : PY_ASSIGN.exec(l);
    if (a && !out.has(a[1]!)) out.set(a[1]!, { name: a[1]!, kind: "value", async: false, bases: "" });
  }
  return out;
}
const PY_RELATIVE = /^from\s+\.[\w.]*\s+import\s+(?:\([^)]*\)|[^\n(]+)/gm;
function pyMember(m: Member): string {
  if (m.how === "get") return `property(lambda self: ${PY_VALUE})`;
  return m.how === "static" ? `staticmethod(lambda *a, **k: ${PY_VALUE})` : `lambda self, *a, **k: ${PY_VALUE}`;
}
function pyStub(f: ChangedSource): Stub | null {
  const head = pyNames(f.head);
  const base = pyNames(f.base ?? "");
  const members = membersOf(f.path, f.head);
  const had = membersOf(f.path, f.base ?? "");
  const lines: string[] = [];
  const names: string[] = [];
  for (const n of head.values()) {
    if (base.has(n.name)) continue;
    names.push(n.name);
    if (n.kind === "value") lines.push(`${n.name} = ${PY_VALUE}`);
    else if (n.kind === "function") lines.push(`${n.async ? "async " : ""}def ${n.name}(*a, **k):`, `    return ${PY_VALUE}`);
    else {
      const raised = /(?:Error|Exception|Warning)\b/.test(`${n.bases} ${n.name}`);
      lines.push(`class ${n.name}${raised ? "(Exception)" : ""}:`, "    def __init__(self, *a, **k):", "        pass");
      for (const m of members.get(n.name) ?? []) if (m.name !== "__init__") lines.push(`    ${m.name} = ${pyMember(m)}`);
    }
  }
  for (const [cls, ms] of f.base === null ? [] : members) {
    if (base.get(cls)?.kind !== "class") continue;
    const fresh = ms.filter((m) => m.name !== "__init__" && !(had.get(cls) ?? []).some((x) => x.name === m.name));
    lines.push(...fresh.map((m) => `${cls}.${m.name} = ${pyMember(m)}`));
    names.push(...fresh.map((m) => `${cls}.${m.name}`));
  }
  const again = [...f.head.matchAll(PY_RELATIVE)].map((m) => m[0]).filter((s) => !(f.base ?? "").includes(s));
  const isPackage = f.base === null && f.path.endsWith("__init__.py");
  if (names.length + again.length === 0 && !isPackage) return null;
  const text = `${f.base ?? ""}\n\n\nclass _LokiStubValue:\n    pass\n\n\n${PY_VALUE} = _LokiStubValue()\n${[...again, ...lines].join("\n")}\n`;
  return { path: f.path, text, names };
}

// ---- Go: the added functions, methods and types, each function giving the zero values of its results --------------------------------------------------------
/** The end of the bracket that opens at `i`, or -1. */
function closes(code: string, i: number): number {
  let depth = 0;
  for (let k = i; k < code.length; k++) { if ("([{".includes(code[k]!)) depth++; else if (")]}".includes(code[k]!) && --depth === 0) return k; }
  return -1;
}
/** The parts of a list between brackets, split at its own commas. */
function listed(text: string): string[] {
  const out: string[] = []; let depth = 0, from = 0;
  for (let k = 0; k < text.length; k++) { const c = text[k]!; if ("([{<".includes(c)) depth++; else if (")]}>".includes(c) && text[k - 1] !== "=") depth--; else if (c === "," && depth === 0) { out.push(text.slice(from, k)); from = k + 1; } }
  return [...out, text.slice(from)].map((x) => x.trim()).filter((x) => x !== "");
}
interface GoDecl { name: string; type: boolean; text: string }
function goDecls(src: string): GoDecl[] {
  const code = codeText(src, "x.go"), out: GoDecl[] = [];
  for (const m of code.matchAll(/^func\s+(?:\(\s*(?:\w+\s+)?\*?\s*(\w+)[^)]*\)\s*)?(\w+)\s*(\[[^\]]*\]\s*)?\(/gm)) {
    const params = closes(code, m.index + m[0].length - 1);
    let open = params + 1;
    while (open < code.length && !(code[open] === "{" && !/\b(?:interface|struct)\s*$/.test(code.slice(params, open)))) { if (code[open] === "\n") break; open = "({[".includes(code[open]!) ? closes(code, open) + 1 : open + 1; if (open === 0) break; }
    if (params < 0 || code[open] !== "{") continue;
    const result = src.slice(params + 1, open).trim(), inner = result.startsWith("(") ? listed(result.slice(1, -1)) : result === "" ? [] : [result];
    const named = result.startsWith("(") && inner.length > 0 && /^\w+\s+\S/.test(inner.at(-1)!) && !/^(?:chan|func|map|struct|interface)\b/.test(inner.at(-1)!);
    const gives = inner.length === 0 || named ? "return" : `return ${inner.map((t) => `*new(${t})`).join(", ")}`;
    out.push({ name: m[1] ? `${m[1]}.${m[2]}` : m[2]!, type: false, text: `${src.slice(m.index, open)}{ ${gives} }` });
  }
  for (const m of code.matchAll(/^type\s+(\w+)\b[^\n]*/gm)) {
    const at = m.index + m[0].search(/[{(]\s*$/), end = /[{(]\s*$/.test(m[0]) ? closes(code, at) + 1 : m.index + m[0].length;
    out.push({ name: m[1]!, type: true, text: src.slice(m.index, end) });
  }
  return out;
}
function goStub(f: ChangedSource): Stub | null {
  const had = new Set(goDecls(f.base ?? "").map((d) => d.name)), fresh = goDecls(f.head).filter((d) => !had.has(d.name) && d.name !== "main" && d.name !== "init"), pkg = /^package\s+\w+/m.exec(f.head)?.[0];
  if (fresh.length === 0 || !pkg) return null;
  const body = fresh.map((d) => d.text).join("\n\n"), used = codeText(body, "x.go"), imports: string[] = [];
  for (const m of f.head.matchAll(/^\s*(?:import\s+)?(?:([\w.]+)\s+)?"([^"\n]+)"\s*$/gm)) { const local = m[1] ?? m[2]!.split("/").filter((x) => !/^v\d+$/.test(x)).pop()!.replace(/^go-|\.go$/g, ""); if (new RegExp(`(?<![\\w.])${local.replace(/\W/g, "\\$&")}\\.`).test(used)) imports.push(`import ${m[1] ? `${m[1]} ` : ""}"${m[2]}"`); }
  // beside the file and not in it: the base commit's file keeps its own imports. A file the change adds is not there yet, so the stand-in takes its place
  const path = f.base === null ? f.path : f.path.replace(/([^/]+)\.go$/, "loki_stub_$1.go");
  return { path, text: `${[pkg, ...imports, body].join("\n\n")}\n`, names: fresh.map((d) => d.name) };
}
/** The base commit's version of each changed source file with a stand-in for every name the change adds to it. A file that gains no name is left out, and so
 *  is one in a language stubs are not written in. */
export function stubsFor(files: readonly ChangedSource[]): Stub[] {
  return files.flatMap((f) => {
    const lang = stubLanguage(f.path);
    const s = lang === "js" ? jsStub(f) : lang === "py" ? pyStub(f) : lang === "go" ? goStub(f) : null;
    return s ? [s] : [];
  });
}

// ---- the base commit made to look like the change -------------------------------------------------------------------------------------------------------------
// A check that reads the text of the code, counts parameters or asks whether a file is there passes on a change that does nothing. So the base commit gets
// everything about the change that is not behaviour: a stand-in for each added name, each added file, the changed text as comments (inside each changed function
// and at the end of its file), the longer parameter list and the docstring. What still fails there fails for what the code does.
const markOf = (path: string): string => (/\.(?:py|rb|r|jl|exs?|nim|pl|pm)$/i.test(path) ? "#" : /\.(?:lua|hs)$/i.test(path) ? "--" : /\.clj[cs]?$/i.test(path) ? ";" : /\.erl$/i.test(path) ? "%" : /\.vb$/i.test(path) ? "'" : "//");
const asLines = (text: string, mark: string, lead = ""): string => text.split("\n").map((l) => `${lead}${mark} ${l}`).join("\n");
/** The names a parameter list gains at its end, or [] when its first ones are not the ones it had. */
function moreParams(was: string, now: string): string[] {
  const a = listed(was), b = listed(now), plainOf = (x: string): string => x.replace(/\s+/g, "");
  return b.length > a.length && a.every((x, k) => plainOf(x) === plainOf(b[k]!)) && !/[*.]/.test(a.at(-1)?.[0] ?? "") ? b.slice(a.length).filter((x) => /^[A-Za-z_$]/.test(x)) : [];
}
const DOCSTRING = /^\s*[rRuU]?(?:"""[\s\S]*?"""|\x27\x27\x27[\s\S]*?\x27\x27\x27|"(?:\\.|[^"\\\n])*"|\x27(?:\\.|[^\x27\\\n])*\x27)[ \t]*(?:\n|$)/;
/** One function of the base commit with what the change shows of it: `was` and `now` are its text on both sides. */
function dressed(path: string, was: string, now: string): string {
  const lang = stubLanguage(path), code = codeText(was, path), codeNow = codeText(now, path), p = code.indexOf("("), q = codeNow.indexOf("("), arrow = /=>/.exec(code)?.index ?? -1;
  const end = p < 0 || (arrow >= 0 && arrow < p) ? -1 : closes(code, p), endNow = q < 0 ? -1 : closes(codeNow, q);
  if (end < 0) return lang === "js" && arrow >= 0 ? `${was.slice(0, arrow + 2)} /* ${now.replace(/\*\//g, "* /")} */ ${was.slice(arrow + 2)}` : was;
  const more = endNow < 0 ? [] : moreParams(was.slice(p + 1, end), now.slice(q + 1, endNow)).map((x) => { const name = /^[\w$]+/.exec(x)![0]; return lang === "py" ? `${name}=None` : /=(?!>)/.test(x) ? `${name} = undefined` : name; });
  const kept = was.slice(p + 1, end).replace(/,\s*$/, ""), head = `${was.slice(0, p + 1)}${more.length === 0 ? was.slice(p + 1, end) : [...(kept.trim() === "" ? [] : [kept]), ...more].join(", ")}`, rest = was.slice(end), restCode = code.slice(end);
  if (lang === "js") {
    const to = /=>/.exec(restCode)?.index ?? -1, brace = restCode.indexOf("{"), line = /\{[ \t]*(?:\n|$)/.exec(restCode)?.index ?? -1;
    const at = to >= 0 && (brace < 0 || to < brace) ? to + 2 : /^\)\s*:/.test(restCode) && line >= 0 ? line + 1 : brace < 0 ? -1 : brace + 1;
    return at < 0 ? head + rest : `${head}${rest.slice(0, at)} /* ${now.replace(/\*\//g, "* /")} */ ${rest.slice(at)}`;
  }
  const opens = /:[ \t]*(?:#[^\n]*)?\n/.exec(rest); // a def on one line has no room for more
  if (!opens) return head + rest;
  const bodyAt = opens.index + opens[0].length, body = rest.slice(bodyAt), nowOpen = /:[ \t]*(?:#[^\n]*)?\n/.exec(now.slice(endNow)), doc = nowOpen ? DOCSTRING.exec(now.slice(endNow + nowOpen.index + nowOpen[0].length))?.[0] : undefined;
  const had = DOCSTRING.exec(body)?.[0] ?? "", left = body.slice(had.length), lead = /^[ \t]*/.exec(body.split("\n").find((l) => l.trim() !== "") ?? "    ")![0];
  return `${head}${rest.slice(0, bodyAt)}${(doc ?? had).replace(/([^\n])$/, "$1\n")}${asLines(now, "#", lead)}\n${left.trim() === "" ? `${lead}pass` : left}`;
}
/** The base commit's version of each changed source file, dressed as the change: see above. A file whose dressed text no longer reads as code keeps its stand-ins alone. */
export function lookAlikes(files: readonly { path: string; base: string | null; head: string | null }[]): Stub[] {
  return files.flatMap((f) => {
    if (f.head === null) return [];
    const lang = stubLanguage(f.path), own = stubsFor([{ ...f, head: f.head }])[0], beside = own !== undefined && own.path !== f.path ? [own] : [], start = own && beside.length === 0 ? own.text : f.base ?? (lang === "go" ? `${/^package\s+\w+/m.exec(f.head)?.[0] ?? "package main"}\n` : "");
    const lines = start.split("\n"), now = f.head.split("\n"), spans = f.base === null || lang === null || lang === "go" ? [] : symbolSpans(f.path, start).filter((x) => !x.container).sort((a, b) => b.start - a.start), after = symbolSpans(f.path, f.head);
    for (const x of spans) {
      const y = after.find((z) => z.name === x.name && !z.container); if (!y) continue;
      const was = lines.slice(x.start - 1, x.end).join("\n"), is = now.slice(y.start - 1, y.end).join("\n");
      if (was !== is) lines.splice(x.start - 1, x.end - x.start + 1, ...dressed(f.path, was, is).split("\n"));
    }
    const said = f.head === f.base ? "" : `\n${asLines(f.head, markOf(f.path))}\n`, text = `${lines.join("\n")}${said}`, reads = lang !== "js" || parses(f.path, text);
    return [{ path: f.path, text: unchecked(f.path, reads ? text : `${start}${said}`), names: beside.length > 0 ? [] : own?.names ?? [] }, ...beside];
  });
}
/** A TypeScript text whose types nobody reads: a stand-in has none. */
const unchecked = (path: string, text: string): string => (/\.[cm]?tsx?$/.test(path) && !/^(?:#!|\/\/ @ts-nocheck)/.test(text) ? `// @ts-nocheck\n${text}` : text);
function parses(path: string, text: string): boolean {
  try { new Bun.Transpiler({ loader: /\.[cm]?ts$/.test(path) ? "ts" : /\.tsx$/.test(path) ? "tsx" : "jsx" }).scan(text); return true; } catch { return false; }
}

// ---- the change without what it made up for its check to find --------------------------------------------------------------------------------------------------
const literalSet = /^[ \t]*([A-Za-z_$][\w$.]*)\.([A-Za-z_$][\w$]*)\s*=\s*(?:[\d.]+|true|false|null|None|True|False|"[^"\n]*"|'[^'\n]*')\s*;?[ \t]*(?:(?:\/\/|#).*)?$/;
/** Each changed file whose text differs without them: a made-up function that no code of the product uses is gone, or gives a stand-in value when a test names it (the
 *  file of that test has to load), and a constant hung on something under a new name that no code reads is not there. `asked`: whether the task has the name in its words. */
export function withoutMadeUp(files: readonly { path: string; base: string | null; head: string | null }[], invented: readonly string[], asked: (name: string) => boolean, tested: (name: string) => boolean): { path: string; text: string }[] {
  const code = files.map((f) => codeText(f.head ?? "", f.path).replace(/^\s*export\s*\{[^}]*\}.*$/gm, "").replace(/^\s*module\.exports\s*=\s*\{[^}]*\}/gm, "")), was = files.map((f) => f.base ?? "").join("\n");
  const word = (n: string): RegExp => new RegExp(`(?<![\\w$])${n.replace(/\$/g, "\\$")}(?![\\w$])`, "g"), uses = (n: string): number => code.reduce((k, t) => k + (t.match(word(n))?.length ?? 0), 0);
  return files.flatMap((f) => {
    const lang = stubLanguage(f.path); if (f.head === null || lang === null) return [];
    const lines = f.head.split("\n"), out = new Map<number, string>();
    for (const x of symbolSpans(f.path, f.head)) {
      if (x.container || x.name.includes(".") || !invented.includes(x.name) || /^__/.test(x.name)) continue;
      const text = lines.slice(x.start - 1, x.end).join("\n"), blank = codeText(text, f.path), inside = blank.match(word(x.name))?.length ?? 0;
      if (uses(x.name) > inside || /^[ \t]*@/.test(lines[x.start - 1]!) || /^[ \t]*@/.test(lines[x.start - 2] ?? "")) continue; // a decorator hands it to whoever calls it
      const all = codeText(f.head, f.path).match(word(x.name))?.length ?? 0;
      if (lang !== "go" && all === inside && !tested(x.name)) { for (let k = x.start; k <= x.end; k++) out.set(k, "\u0000"); continue; }
      const p = blank.indexOf("("), end = p < 0 ? -1 : closes(blank, p), rest = blank.slice(end + 1); if (end < 0) continue;
      let next: string | null = null;
      if (lang === "go") { const d = goDecls(text).find((g) => g.name === x.name); next = d ? `${d.text.slice(0, -2)}; ${text.slice(text.indexOf("{", d.text.lastIndexOf("{ ")) + 1)}` : null; }
      else if (lang === "py") { const o = /:[ \t]*(?:#[^\n]*)?\n([ \t]+)/.exec(text.slice(end)); if (o) { const at = end + o.index + o[0].length - o[1]!.length; next = `${text.slice(0, at)}${o[1]}return object()\n${text.slice(at)}`; } }
      else { const to = /^\s*(?::[^={]*)?=>\s*/.exec(rest), brace = /\{/.exec(rest); if (to && rest[to[0].length] !== "{") next = `${text.slice(0, p + 1)}...lokiArgs${text.slice(end, end + 1 + to[0].length)}true ? Object.freeze({ lokiStub: true }) : ${text.slice(end + 1 + to[0].length)}`; else if (brace) next = `${text.slice(0, p + 1)}...lokiArgs${text.slice(end, end + 1 + brace.index + 1)} return Object.freeze({ lokiStub: true }); ${text.slice(end + 1 + brace.index + 1)}`; }
      if (next !== null) for (let k = x.start; k <= x.end; k++) out.set(k, k === x.start ? next : "\u0000");
    }
    if (lang !== "go") for (const [k, l] of lines.entries()) {
      const m = literalSet.exec(l); if (!m || out.has(k + 1) || /(?:^|\.)(?:exports|prototype)$/.test(m[1]!) || word(m[2]!).test(was) || asked(m[2]!)) continue;
      if (!code.some((t) => new RegExp(`\\.${m[2]!.replace(/\$/g, "\\$")}(?![\\w$])(?!\\s*=(?!=))`).test(t))) out.set(k + 1, `${/^[ \t]*/.exec(l)![0]}${lang === "py" ? "pass" : ";"}`);
    }
    if (out.size === 0) return [];
    const text = lines.flatMap((l, k) => (out.get(k + 1) === "\u0000" ? [] : [out.get(k + 1) ?? l])).join("\n");
    return lang !== "js" || parses(f.path, text) ? [{ path: f.path, text: unchecked(f.path, text) }] : [];
  });
}


// ---- the code before the change, answering only what the request states ------------------------------------------------------------------------------------
// A check that asks only the request's own example passes on any change that answers that example, right or not. So the base commit gets the change for exactly
// those inputs and keeps its own answer for every other one: a check that still fails there asks something the request does not hand it.
/** A call the request writes with fixed arguments. */
export interface StatedCall { name: string; args: string[] }
const lastOf = (n: string): string => n.split(".").pop()!;
const wordRe = (n: string, flags = ""): RegExp => new RegExp(`(?<![\\w$])${n.replace(/\$/g, "\\$")}(?![\\w$])`, flags);
const besideName = (path: string): string => path.replace(/([^/]+)$/, "loki_change_$1");
const tokenOf = (path: string): string => path.split("/").pop()!.replace(/\.[^.]+$/, "");
/** The change's file under a name beside the old one, reading the change's other files the same way; null when it reads one of them in a way that cannot be told. */
function besideText(f: ChangedSource, all: readonly ChangedSource[], js: boolean): string | null {
  let ok = true;
  const text = f.head.split("\n").map((l) => all.reduce((line, o) => {
    if (o.path === f.path || !wordRe(tokenOf(o.path)).test(line) || !/\b(?:import|from|require)\b/.test(line)) return line;
    const t = escapeRegex(tokenOf(o.path)), next = js ? line.replace(new RegExp(`(["'][^"']*\\/)(${t}(?:\\.[cm]?[jt]sx?)?["'])`), "$1loki_change_$2") : line.replace(new RegExp(`^(\\s*from\\s+[\\w.]*?)(?<![\\w])(${t}\\s+import\\b)`), "$1loki_change_$2");
    if (next === line) ok = false;
    return next;
  }, l)).join("\n");
  return ok ? text : null;
}
function jsAnswers(f: ChangedSource, all: readonly ChangedSource[], calls: readonly StatedCall[]): { path: string; text: string }[] | null {
  const own = stubsFor([f])[0], head = besideText(f, all, true); if (head === null) return null;
  let text = own?.text ?? f.base ?? "";
  const cjs = !/\.m[jt]s$/.test(f.path) && !/^\s*(?:import|export)\b/m.test(f.head), beside = besideName(f.path), out: string[] = [];
  for (const name of new Set(calls.map((c) => lastOf(c.name)))) {
    const alias = new RegExp(`export \\{ (__lokiStub\\d+) as ${name.replace(/\$/g, "\\$")} \\}`).exec(text)?.[1], local = alias ?? name;
    if (!LOCAL_NAME(local).test(text) && !(cjs && new RegExp(`exports\\.${name}\\s*=`).test(text))) return null;
    const inputs = JSON.stringify(calls.filter((c) => lastOf(c.name) === name).map((c) => c.args.map(jsValue)));
    const made = (was: string): string => `function (...a) { return ${inputs}.some((x) => JSON.stringify(x) === JSON.stringify(a.slice(0, x.length)) && a.length === x.length) ? __lokiChange.${name}.apply(this, a) : ${was}.apply(this, a); }`;
    if (!LOCAL_NAME(local).test(text)) { out.push(`{ const was = module.exports.${name}; module.exports.${name} = ${made("was")}; }`); continue; }
    text = text.replace(new RegExp(`^([ \\t]*(?:export\\s+)?)const(\\s+${local.replace(/\$/g, "\\$")}(?![\\w$]))`, "m"), "$1let$2");
    out.push(`{ const was = ${local}; ${local} = ${made("was")}; }`, ...(cjs ? [`if (module.exports && ${JSON.stringify(name)} in module.exports) module.exports.${name} = ${local};`] : []));
  }
  const from = `./${beside.split("/").pop()!}`;
  const whole = `${text}\n${cjs ? `const __lokiChange = require(${JSON.stringify(from)});` : `import * as __lokiChange from ${JSON.stringify(from)};`}\n${out.join("\n")}\n`;
  return parses(f.path, whole) ? [{ path: f.path, text: unchecked(f.path, whole) }, { path: beside, text: unchecked(beside, head) }] : null;
}
const jsValue = (lit: string): unknown => (/^["']/.test(lit) ? lit.slice(1, -1) : Number(lit));
function pyAnswers(f: ChangedSource, all: readonly ChangedSource[], calls: readonly StatedCall[]): { path: string; text: string }[] | null {
  const own = stubsFor([f])[0], head = besideText(f, all, false), text = own?.text ?? f.base ?? "", beside = besideName(f.path), mod = tokenOf(beside), names = [...new Set(calls.map((c) => lastOf(c.name)))];
  if (head === null || names.some((n) => !new RegExp(`^(?:async\\s+)?def\\s+${n}\\b`, "m").test(text))) return null;
  const load = ["def _loki_change():", "    import importlib.util as u, os, sys", `    n = (__package__ + "." if __package__ else "") + ${JSON.stringify(mod)}`, `    s = u.spec_from_file_location(n, os.path.join(os.path.dirname(os.path.abspath(__file__)), ${JSON.stringify(`${mod}.py`)}))`, "    m = u.module_from_spec(s)", "    sys.modules[n] = m", "    s.loader.exec_module(m)", "    return m",
    "def _loki_answers(was, name, inputs):", "    import functools, inspect", "    @functools.wraps(was)", "    def run(*a, **k):", "        change = getattr(_loki_change(), name)", "        try:", "            given = tuple(inspect.signature(change).bind(*a, **k).arguments.values())", "        except (TypeError, ValueError):", "            given = a", "        return change(*a, **k) if given in inputs else was(*a, **k)", "    return run"];
  const wraps = names.map((n) => `${n} = _loki_answers(${n}, ${JSON.stringify(n)}, [${calls.filter((c) => lastOf(c.name) === n).map((c) => `(${c.args.map((a) => `${a},`).join(" ")})`).join(", ")}])`);
  return [{ path: f.path, text: `${text}\n\n${[...load, ...wraps].join("\n")}\n` }, { path: beside, text: head }];
}
/** The parameter names of a Go or Rust function, or null when one of them is no plain name. */
function typedParams(list: string, go: boolean): string[] | null {
  const parts = listed(list).map((p) => (go ? /^(\w+)(?:\s+\S.*)?$/ : /^(?:mut\s+)?(\w+)\s*:/).exec(p)?.[1] ?? null);
  return parts.every((p): p is string => p !== null) ? parts : null;
}
const ONE_LINE_DECL = /^(?:pub(?:\([^)]*\))?\s+)?(?:const|static|var|type)\s+(\w+)\b[^\n]*[^\n{(]$/gm;
function typedAnswers(f: ChangedSource, calls: readonly StatedCall[]): { path: string; text: string }[] | null {
  const go = f.path.endsWith(".go"), stub = go ? goStub(f) : null, extra = stub && stub.path !== f.path ? stub : null;
  let text = stub && !extra ? stub.text : f.base ?? "", side = extra?.text ?? "";
  const lines = f.head.split("\n"), had = new Map(symbolSpans(f.path, f.base ?? "").filter((x) => !x.container && !x.name.includes(".")).map((x) => [x.name, (f.base ?? "").split("\n").slice(x.start - 1, x.end).join("\n")]));
  const fresh = symbolSpans(f.path, f.head).filter((x) => !x.container && !x.name.includes(".")).map((x) => ({ name: x.name, text: lines.slice(x.start - 1, x.end).join("\n") })).filter((x) => had.get(x.name) !== x.text && !/^\s*#\[/.test(x.text) && new RegExp(`\\b(?:func|fn)\\s+${x.name}\\b`).test(x.text));
  const decls = [...f.head.matchAll(ONE_LINE_DECL)].filter((m) => !(f.base ?? "").includes(m[0])).map((m) => ({ name: m[1]!, text: m[0] })), names = [...new Set(calls.map((c) => lastOf(c.name)))];
  for (const name of names) {
    if (!fresh.some((x) => x.name === name)) return null;
    const enter = (src: string): string | null => {
      const code = codeText(src, f.path), at = new RegExp(`^(?:pub(?:\\([^)]*\\))?\\s+)?(?:func|fn)\\s+${name}\\s*\\(`, "m").exec(code); if (!at) return null;
      const open = at.index + at[0].length - 1, end = closes(code, open), body = end < 0 ? -1 : code.indexOf("{", end), params = end < 0 ? null : typedParams(src.slice(open + 1, end), go); if (body < 0 || !params) return null;
      const ifs = calls.filter((c) => lastOf(c.name) === name && c.args.length === params.length && c.args.length > 0).map((c) => `if ${params.map((p, i) => `${p} == ${c.args[i]!.replace(/^'(.*)'$/, '"$1"')}`).join(" && ")} { return ${go ? `lokiChange_${name}` : `loki_change::${name}`}(${params.join(", ")})${go ? "" : ";"} }`);
      return ifs.length === 0 ? null : `${src.slice(0, body + 1)}\n${ifs.join("\n")}\n${src.slice(body + 1)}`;
    };
    const inBase = enter(text), inSide = inBase === null && side ? enter(side) : null; if (inBase === null && inSide === null) return null;
    if (inBase !== null) text = inBase; else side = inSide!;
  }
  if (!go) {
    const uses = [...f.head.matchAll(/^use\s[^;]*;/gm)].map((m) => m[0]).filter((u) => !(f.base ?? "").includes(u));
    return [{ path: f.path, text: `${text}\n#[allow(warnings)]\nmod loki_change {\n    use super::*;\n${[...uses, ...decls.map((d) => d.text), ...fresh.map((x) => (/^\s*pub/.test(x.text) ? x.text : `pub ${x.text}`))].join("\n")}\n}\n` }];
  }
  const all = [...decls, ...fresh], body = all.map((x) => all.reduce((t, n) => t.replace(wordRe(n.name, "g"), `lokiChange_${n.name}`), x.text)).join("\n\n"), used = codeText(body, "x.go"), imports: string[] = [];
  for (const m of f.head.matchAll(/^\s*(?:import\s+)?(?:([\w.]+)\s+)?"([^"\n]+)"\s*$/gm)) if (wordRe((m[1] ?? m[2]!.split("/").pop()!)).test(used)) imports.push(`import ${m[1] ? `${m[1]} ` : ""}"${m[2]}"`);
  return [{ path: f.path, text }, ...(extra ? [{ path: extra.path, text: side }] : []), { path: besideName(f.path), text: `${[/^package\s+\w+/m.exec(f.head)?.[0] ?? "package main", ...imports, body].join("\n\n")}\n` }];
}
/** The files of the base commit in which each stated call gets the change's answer and every other call the old one, and the calls that could not be given it. */
export function answersStated(files: readonly ChangedSource[], calls: readonly StatedCall[]): { texts: { path: string; text: string }[]; left: StatedCall[] } {
  const out: { path: string; text: string }[] = [], left = new Set(calls);
  for (const f of files) {
    const code = codeText(f.head, f.path), has = (n: string): boolean => new RegExp(`(?:\\b(?:function|def|func|fn|const|let|var)\\s+|exports\\.)${n.replace(/\$/g, "\\$")}(?![\\w$])`).test(code), exported = (n: string): string => n[0]!.toUpperCase() + n.slice(1); // an issue may write a Go name with its first letter small
    const of = new Map([...left].flatMap((c): [StatedCall, StatedCall][] => { const n = lastOf(c.name); return has(n) ? [[c, c]] : f.path.endsWith(".go") && has(exported(n)) ? [[c, { ...c, name: exported(n) }]] : []; })), mine = [...of.values()]; if (mine.length === 0) continue;
    const lang = stubLanguage(f.path), made = lang === "js" ? jsAnswers(f, files, mine) : lang === "py" ? pyAnswers(f, files, mine) : lang === "go" || f.path.endsWith(".rs") ? typedAnswers(f, mine) : null;
    if (made === null) continue;
    out.push(...made); for (const c of of.keys()) left.delete(c);
  }
  return { texts: out, left: [...left] };
}

// ---- the change with a mark in every branch it adds or edits ----------------------------------------------------------------------------------------------------
export interface Branch { n: number; path: string; line: number; text: string; /** Set on the mark of a function whose body the change edits or adds: its name, "" for one without a name. */ fn?: string; /** A function of which no run can be made that leaves its work out. */ fixed?: true; /** It gives nothing (or, in Go, only an error): what it does is all there is to ask. */ still?: true }
/** What a run plants: what one of these functions gives, or does, is not what it was. `kinds`: the marks of the functions to plant and how; null plants nothing and only writes down what the functions
 *  give, and whether the check itself asked for it. `product`: the program files of the repository; a value they take is no answer to a check. `said`: the texts the request writes. `built`: the
 *  program runs from what a build wrote, so a file in such a folder is the program's too. */
export type NearKind = "fraction more" | "fraction less" | "one more" | "one less" | "as a number" | "other case" | "more spaces" | "cut short" | "without its spaces" | "as the request writes it" | "the opposite" | "other values" | "one more element" | "something" | "another error" | "not done" | "not done n" | "not done i" | "not done b" | "not done a" | "not done T";
export interface Near { kinds: ReadonlyMap<number, NearKind> | null; product: readonly string[]; said: readonly string[]; built?: boolean }
const HALF = /\+\s*0?\.5\s*\)$/;
/** A program one step away from the change: one operation it brings in is another of its kind. `name` says how, and nothing of the change. */
export interface Neighbour { path: string; line: number; name: string; text: string; requireAssertion?: boolean }
/** Missing use is evidence of a gap, never evidence of correct behavior.
 * Limit this reading to unchanged public Rust interfaces and simple numeric
 * expressions. A single letter in ordinary prose does not name an input. */
export function unaccountedInputs(files: readonly { path: string; head: string; changed: ReadonlySet<number>; base?: string | null }[], brief: string): { name: string; path: string; line: number }[] {
  const out: { name: string; path: string; line: number }[] = [];
  const intentional = /\b(?:ignor(?:e[ds]?|ing)|unused|reserved|deprecated|irrelevant|placeholder|disregard|omit(?:ted)?|do not use)\b/i;
  if (!brief || intentional.test(brief)) return out;
  const numeric = /^(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))$/;
  const owner = (s: string) => brief.includes("`" + s + "`") ||
    new RegExp("[[(,]\\s*" + s + "\\s*[,\\])]|\\w\\s*[+*/<>=-]\\s*" + s + "\\b|\\b" + s + "\\s*[+*/<>=-]\\s*\\w").test(brief);
  const declarations = (src: string, path: string) => {
    const code = codeText(src, path), visible = new Map<string, RegExpExecArray>();
    if (/[#"'!]|\b(?:trait|impl|mod|use|type|struct|enum|union|extern)\b/.test(code)) return visible;
    let depth = 0;
    for (const m of code.matchAll(/^(pub\s+fn\s+\w+\s*\(([^()]*)\)\s*->\s*(\w+)\s*)\{([^{}]*)\}|[{}]/gm)) {
      if (!m[1]) depth += m[0] === "{" ? 1 : -1;
      else if (depth === 0) visible.set(m[1], m);
    }
    return visible;
  };
  for (const f of files) {
    if (!f.base || !f.path.endsWith(".rs") || !f.changed.size || intentional.test(f.base)) continue;
    const before = declarations(f.base, f.path), { touches, lineAt } = sheetOf(f, "", 0);
    for (const [sig, m] of declarations(f.head, f.path)) {
      const old = before.get(sig), body = m[4]!.trim().replace(/^return\s+([^;]+);$/, "$1");
      if (!old || !numeric.test(m[3]!) || old[4]!.trim() === m[4]!.trim() ||
          !touches(m.index, m.index + m[0].length - 1) || /[^\s\w.+*/%(),-]|\b(?:let|move|match|fn)\b/.test(body)) continue;
      const args = m[2]!.trim().replace(/,$/, "").split(",").map(p => /^\s*([a-zA-Z]\w*)\s*:\s*(\w+)\s*$/.exec(p));
      if (args.length < 2 || !args.every(a => a && numeric.test(a[2]!))) continue;
      const names = args.map(a => a![1]!), words = new Set(body.match(/\b\w+\b/g));
      if (!names.some(s => words.has(s))) continue;
      for (const name of names) if (!words.has(name) && owner(name))
        out.push({ name, path: f.path, line: lineAt(m.index) });
    }
  }
  return out;
}

/** When an arithmetic edit trades an input for a number, try the new operation on
 *  the original input. A check using only that very number cannot tell the two apart.
 *  Keep the same statement shape. Empty lines and comments can move it. */
function restoredOperand(f: { path: string; head: string; changed: ReadonlySet<number>; base?: string | null }): Neighbour[] {
  if (!f.base || !f.changed.size || !/\.(?:[cm]?[jt]sx?|py|go|rs)$/.test(f.path)) return [];
  const old = codeText(f.base, f.path).split("\n").filter(x => x.trim()), code = codeText(f.head, f.path), lines = code.split("\n");
  if (lines.filter(x => x.trim()).length !== old.length) return [];
  const out: Neighbour[] = [], names = new Set(code.match(/[A-Za-z_$][\w$]*/g));
  // Only two simple inputs, no calls, property access, casts or partial numbers.
  const number = /^(?:-?\d+(?:\.\d+)?|\(\s*-?\d+(?:\.\d+)?\s*\))$/;
  const edit = /^(.*?\b(?:return|yield)\s+|\s*|.*?=>\s*)(\(\s*-?[\w$.]+\s*\)|-?[\w$.]+)(\s*[+*-]\s*)(\(\s*-?[\w$.]+\s*\)|-?[\w$.]+)(\s*;?\s*}?\s*)$/;
  let start = 0, index = 0;
  for (const [i, line] of lines.entries()) {
    const at = start;
    start += line.length + 1;
    if (!line.trim()) continue;
    const before = old[index++]!;
    if (!f.changed.has(i + 1)) continue;
    const a = edit.exec(before), b = edit.exec(line);
    if (!a || !b || a[1] !== b[1] || a[5]!.trim() !== b[5]!.trim() || a[2] === a[4]) continue;
    const left = number.test(b[2]!), stable = left ? 4 : 2, changed = left ? 2 : 4, input = a[changed]!;
    if (a[stable] !== b[stable] || !/^[A-Za-z_$][\w$]*$/.test(a[stable]!) ||
        !names.has(input) || !number.test(b[changed]!)) continue;
    const begin = at + b[1]!.length + (left ? 0 : b[2]!.length + b[3]!.length);
    out.push({ path: f.path, line: i + 1, name: "uses the earlier input in place of a fixed number", requireAssertion: true,
      text: f.head.slice(0, begin) + input + f.head.slice(begin + b[changed]!.length) });
  }
  return out;
}

/** A literal bound has two behaviors. Check that an independent assertion distinguishes
 *  the real rule both from using the input unchanged and from always using the bound.
 *  Simple operands keep these alternatives free of new calls and side effects. */
function limitAlternatives(a: string, b: string, put: (value: string, name: string) => void): void {
  const whole = /^-?(?:0|[1-9]\d*)$/, plain = /^[A-Za-z_$][\w$]*$/;
  const [input, bound] = whole.test(a) ? [b, a] : [a, b];
  if (!plain.test(input) || !whole.test(bound) || !Number.isSafeInteger(Number(bound)) ||
      /^(?:true|false|null|undefined|NaN|Infinity|True|False|None|nil)$/.test(input)) return;
  put(input, "ignores the limit");
  put(bound, "always uses the limit");
}
/** NEAR NEIGHBOURS of what the change itself does, on its changed lines: a rounding that truncates, a truncation (or a rounding down or up) that rounds, a limit that takes the limit itself the other way,
 *  and, for a whole number, one that lies one further. A line the changed files had before is moved and not the change's own; the bound of a loop is no limit a request states; one that gives the same for every input (sameAtLimit: a value cut to its limit, the greater
 *  of two; the middle of a search by halves), or that no value tells (a random number), is no neighbour. JavaScript, Python, Go and Rust, as the marks; JavaScript and TypeScript from their syntax tree (jsNeighbours), and a file without one has none here: its marks hold the label. */
export async function neighboursOf(files: readonly { path: string; head: string; changed: ReadonlySet<number>; base?: string | null }[]): Promise<Neighbour[]> {
  const out: Neighbour[] = [], times = (texts: readonly string[]): Map<string, number> => { const m = new Map<string, number>(); for (const l of texts.flatMap((x) => x.split("\n"))) m.set(l.trim(), (m.get(l.trim()) ?? 0) + 1); return m; };
  const was = times(files.map((f) => f.base ?? "")), is = times(files.map((f) => f.head)); // a line the change only moved, also from another of its files, is no new one; one written a second time is
  for (const f of files) {
    out.push(...restoredOperand(f));
    if (/\.[cm]?[jt]sx?$/.test(f.path)) {
      const t = f.changed.size > 0 ? await treeOf(f.path, f.head) : { why: "" }, { lineAt } = sheetOf(f, "", 0), rows = f.head.split("\n"); if ("why" in t) continue;
      jsNeighbours(t.root, f.head, (i) => { const k = lineAt(i), row = rows[k - 1]!.trim(); return f.changed.has(k) && (was.get(row) ?? 0) < is.get(row)!; }, (i, a, b, by, name, requireAssertion) => { out.push({ path: f.path, line: lineAt(i), name, ...(requireAssertion ? { requireAssertion } : {}), text: f.head.slice(0, a) + by + f.head.slice(b) }); });
      continue;
    }
    const lang = f.path.endsWith(".py") ? "py" : f.path.endsWith(".go") ? "go" : f.path.endsWith(".rs") ? "rs" : ""; if (!lang) continue;
    const code = codeText(f.head, f.path), rows = f.head.split("\n"); let at = 0;
    const close = (i: number): number => { for (let k = i, depth = 0; k < code.length; k++) { if ("([{".includes(code[k]!)) depth++; else if (")]}".includes(code[k]!) && --depth === 0) return k; } return -1; };
    const open = (i: number): number => { for (let k = i, depth = 0; k >= 0; k--) { if (")]}".includes(code[k]!)) depth++; else if ("([{".includes(code[k]!) && --depth === 0) return k; } return -1; };
    const put = (line: number, a: number, b: number, by: string, name: string, requireAssertion = false): void => { out.push({ path: f.path, line, name, ...(requireAssertion ? { requireAssertion } : {}), text: f.head.slice(0, a) + by + f.head.slice(b) }); };
    const cuts = wholeDivisions(f.head, code, lang, open, close);
    for (const [i, row] of rows.entries()) {
      const start = at, l = code.slice(at, at + row.length); at += row.length + 1; if (!f.changed.has(i + 1) || (was.get(row.trim()) ?? 0) >= is.get(row.trim())!) continue;
      const call = lang === "rs"
        ? /(?<![\w.:])(?:std|core)::cmp::(?:min|max)\s*\(\s*(-?\d+|\w+)\s*,\s*(-?\d+|\w+)\s*\)/g
        : /(?<![\w.])(?:min|max)\s*\(\s*(-?\d+|\w+)\s*,\s*(-?\d+|\w+)\s*\)/g;
      const bound = (m: RegExpMatchArray): void => {
        const a = start + m.index!, b = a + m[0].length;
        limitAlternatives(m[1]!, m[2]!, (value, name) => put(i + 1, a, b, "(" + value + ")", name, true));
      };
      for (const m of l.matchAll(call)) bound(m);
      if (lang === "rs") for (const m of l.matchAll(/(?<![\w.:])(\w+)\.(?:min|max)\s*\(\s*(-?\d+)\s*\)/g)) bound(m);
      const CUT = "truncates instead of rounding", back: Record<string, string> = { trunc: "rounds instead of truncating", floor: "rounds instead of rounding down", ceil: "rounds instead of rounding up" };
      for (const m of l.matchAll(lang === "rs" ? /\.(round|trunc|floor|ceil)(?=\(\))/g : lang === "go" ? /\bmath\.(Round|Trunc|Floor|Ceil)(?=\()/g : /\bmath\.(trunc|floor|ceil)(?=\()/g)) {
        const a = start + m.index, b = a + m[0].length, kind = m[1]!.toLowerCase(), inner = code.slice(b, close(b) + 1), to = kind === "round" ? "trunc" : "round"; if (kind === "floor" && (HALF.test(inner) || HALF.test(code.slice(start, a)))) continue; // a rounding written by hand, read below
        if (/\brandom\(/.test(inner) || halves(code, l)) continue;
        put(i + 1, a, b, lang === "rs" ? `.${to}` : lang === "go" ? `math.${to === "trunc" ? "Trunc" : "Round"}` : "round", kind === "round" ? CUT : back[kind]!);
      }
      // a conversion to a whole number that cuts what a calculation gives, and a rounding written as one with a half added
      if (/\b(?:int(?:\d+)?|floor|trunc)\(|\bas\s+[iu]\d+|\.floor\(/i.test(l)) for (const m of l.matchAll(/\s*\+\s*0?\.5(?=\s*\))/g)) put(i + 1, start + m.index, start + m.index + m[0].length, "", CUT);
      for (const m of l.matchAll(lang === "py" ? /(?<![\w.])int(?=\()/g : lang === "go" ? /(?<![\w.])int(?:32|64)?(?=\()/g : /(?!)/g)) {
        const a = start + m.index, b = a + m[0].length, e = close(b), x = code.slice(b, e + 1); if (e < 0 || HALF.test(x) || !fraction(code, x, lang)) continue;
        if (lang === "go") put(i + 1, e, e, " + 0.5", back["trunc"]!); else put(i + 1, a, b, "round", back["trunc"]!);
      }
      while (cuts[0] && cuts[0].at < start + row.length) { const c = cuts.shift()!; if (c.at >= start && !halves(code, l)) put(i + 1, c.a, c.b, c.by, c.floor ? back["floor"]! : back["trunc"]!); }
      if (lang === "rs") for (const m of l.matchAll(/\)(?=\s+as\s+[iu](?:\d+|size)\b)/g)) { const e = start + m.index, x = code.slice(open(e), e + 1); if (/\d\.\d/.test(x) && !HALF.test(x)) put(i + 1, e + 1, e + 1, ".round()", back["trunc"]!); }
      if (lang === "py") for (const m of l.matchAll(/(?<![\w.])round(?=\()/g)) {
        const a = start + m.index, b = a + 5, e = close(b); if (e < 0) continue; let comma = -1; for (let k = b + 1; k < e; k++) { if ("([{".includes(code[k]!)) k = close(k); else if (code[k] === ",") { comma = k; break; } }
        const x = f.head.slice(b + 1, comma < 0 ? e : comma), n = comma < 0 ? "" : f.head.slice(comma + 1, e).replace(/^\s*ndigits\s*=/, "").trim(); put(i + 1, a, e + 1, n ? `(int((${x}) * 10 ** (${n})) / 10 ** (${n}))` : `int(${x})`, CUT);
      }
      if (/^\s*(?:\}\s*)?(?:async\s+)?(?:for|while)\b/.test(l)) continue;
      const types = lang === "rs" ? bracketsOfTypes(l) : null;
      for (const m of l.matchAll(/(?<![<>=\-!])([<>])(=?)(?![<>=]|-(?=\s))/g)) {
        const a = start + m.index, b = a + m[0].length, rest = l.slice(m.index + m[0].length), before = l.slice(0, m.index), spaced = /\S\s+$/.test(before) && /^\s+\S/.test(rest); if (!spaced && (types?.has(m.index) || !/[\w$)\]"'`]\s*$/.test(before) || /(?<![\w$])(?:return|case|typeof|yield|await)\s*$/.test(before) || !/^\s*[\w$("'`[.!+-]/.test(rest))) continue;
        if (sameAtLimit(f.head, code, lang, start, l, m.index, m.index + m[0].length, close)) continue;
        const tied = lang === "go" && goTiedLimit(code, start, a, b);
        if (tied) {
          // Toggling equality is unobservable. Instead require a failing assertion with each arm forced.
          // OR with zero is an integer identity. If a type name was shadowed, a build failure earns no credit.
          const test = "((" + tied.left + ") | 0) " + m[0] + " ((" + tied.right + ") | 0)";
          put(i + 1, tied.from, tied.to, test + " || 0 == 0", "always applies the limit", true);
          put(i + 1, tied.from, tied.to, test + " && 0 != 0", "never applies the limit", true);
          continue;
        }
        put(i + 1, a, b, m[2] ? m[1]! : `${m[1]}=`, "takes the limit itself the other way");
        const n = /^(\s*)(-?\d+)(?![\w.])/.exec(rest); if (n) put(i + 1, b + n[1]!.length, b + n[0].length, String(Number(n[2]) + ((m[1] === ">") === (m[2] === "") ? 1 : -1)), "puts the limit one further");
      }
    }
  }
  return out;
}
/** True when a line halves the way between two bounds that move to it (a search by halves): how it rounds is no part of what it gives. */
function halves(code: string, l: string): boolean {
  const m = /([\w$]+)\s*(?::?=)\s*[^=]*?\(\s*([\w$]+)\s*\+\s*([\w$]+)\s*\)\s*\/\/?\s*2\b/.exec(l); if (!m) return false;
  return [m[2]!, m[3]!].every((b) => new RegExp(`(?<![\\w$.])${escapeRegex(b)}(?:\\s*,\\s*[\\w$]+)?\\s*=\\s*(?:[\\w$]+\\s*,\\s*)?${escapeRegex(m[1]!)}(?![\\w$])`).test(code));
}
/** True when a text gives a number that may have a fraction: it multiplies or divides, or holds a name that the file gives a quotient or a number with one. */
function fraction(code: string, x: string, lang: string): boolean {
  if (/[\w$)\]]\s*[*/]\s*[\w$(]/.test(x)) return true;
  const by = lang === "py" ? String.raw`(?<!/)/(?![/=])` : String.raw`/(?!=)`;
  return [...new Set([...x.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*(?![\w$]|\s*\()/g)].map((m) => m[0]))].some((n) => new RegExp(`(?<![\\w$.])${escapeRegex(n)}(?![\\w$])\\s*(?::[^=\\n]*)?(?:(?<!/)/=|(?:[-+*]|:)?=(?![=>])[^;\\n]*(?:${by}|\\d\\.\\d))`).test(code));
}
/** One division that gives a whole number, and the same with the other rounding: `by` in place of `a` to `b`. `at`: its sign. */
interface Whole { at: number; a: number; b: number; by: string; floor?: true }
/** EVERY WHOLE DIVISION of a file, in the order it stands, written as a sign, as an assignment (`x //= y`) or as a call: "//" and divmod in Python, "/" and the div methods in Go and Rust. Both sides are read whole, over line ends too. Go and Rust: with values that are no whole numbers the other one does not build, and is no neighbour. */
function wholeDivisions(head: string, code: string, lang: string, open: (i: number) => number, close: (i: number) => number): Whole[] {
  const out: Whole[] = [], inBrackets = (i: number): boolean => { for (let k = i - 1; k >= 0; k--) { if (")]}".includes(code[k]!)) { k = open(k); if (k < 0) return false; } else if ("([{".includes(code[k]!)) return code[k] !== "{" || lang === "py"; } return false; };
  const trimmed = (b: number): number => { while (/[\s\\]/.test(code[b - 1] ?? "x")) b--; return b; }, text = (a: number, b: number): string => head.slice(a, trimmed(b)).trim(), // a comment behind it is no part of it
    small = (y: string): boolean => /^\d/.test(y) && Number(y.replace(/_|[iu](?:\d+|size)$/g, "")) < 2;
  // A floating divisor cannot be halved by the integer literal 2. Trust only a plain parameter
  // in its own body, before any possible rebinding. Keep ambiguous and cast expressions in play.
  const primitive = lang === "rs" && !/\b(?:(?:type|struct|enum|union|trait)\s+|use\b[^;]*\b)f(?:32|64)\b/.test(code);
  const floats = primitive ? [...code.matchAll(/\bfn\s+\w+\s*\(([^(){}]*)\)[^;{}]*\{/g)].flatMap((m) => {
    const names = listed(m[1]!).map((p) => /^(?:mut\s+)?(\w+)\s*:\s*f(?:32|64)$/.exec(p)?.[1]).filter(Boolean);
    const start = m.index + m[0].length - 1;
    return names.length ? [{ start, end: close(start), names }] : [];
  }) : [];
  /** The left side with half of the right one added; null where the two are no whole numbers, or there is no half to add. */
  const more = (x: string, y: string, at: number): string | null => {
    if (small(y) || !x || !y) return null;
    if (floats.some((f) => f.start < at && at < f.end && f.names.includes(y) && !/\b(?:let|for|fn|use|const|static|match)\b|\||=>/.test(code.slice(f.start, at)))) return null;
    if (lang === "rs") return /^\d[\d_]*\.\d|^\d\w*f(?:32|64)$/.test(y) || (/\d\.\d|\bf(?:32|64)\b/.test(x) && !/\bas\s+[iu](?:\d+|size)\b/.test(x)) ? null : `(${x} + (${y})/2)`;
    return /\bmath\.|\bfloat|\d\.\d/.test(`${x} ${y}`.replace(/\bu?int(?:8|16|32|64)?\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, "")) ? null : `(${x} + (${y})/2 + 0*((${y})%2))`;
  };
  for (const m of code.matchAll(lang === "py" ? /(?<!\/)\/\/(=?)|(?<![\w.])divmod(?=\()/g : lang === "rs" ? /(?<![/*])\/(=?)(?![/*])|\.(?:\w+_)?div(?:_\w+)?(?=\()/g : /(?<![/*])\/(=?)(?![/*])/g)) {
    const at = m.index, end = at + m[0].length, sign = m[0], gives = sign.length > 1 && sign.endsWith("="), b = trimmed(at);
    if (sign === "divmod") { const e = close(end); let k = end + 1; k = operandEnd(code, k, lang, true, true); if (e < 0 || code[k] !== ",") continue; const x = text(end + 1, k), y = text(k + 1, e).replace(/,$/, ""); out.push({ at, a: at, b: e + 1, by: `(round((${x}) / (${y})), (${x}) % (${y}))`, floor: true }); continue; }
    if (sign.startsWith(".")) { const e = close(end), a = factorsBefore(code, at, open, lang, true), by = e < 0 || a >= at ? null : more(text(a, at), text(end + 1, e).replace(/,$/, ""), at); if (by) out.push({ at, a, b: at, by }); continue; }
    const a = gives ? factorsBefore(code, b, open, lang, true) : factorsBefore(code, b, open, lang); if (a >= b) continue;
    const x = text(a, b);
    const e = gives ? trimmed(operandEnd(code, end, lang, true, inBrackets(at))) : operandAfter(code, end, close, lang), y = text(end, e); if (e <= end || !y) continue;
    if (lang === "py") { out.push({ at, a, b: e, by: `${gives ? `${x} = ` : ""}round((${x}) / (${y}))`, floor: true }); continue; }
    const by = more(x, y, at); if (by) out.push(gives ? { at, a, b: e, by: `${x} = ${by} / (${y})` } : { at, a, b, by });
  }
  return out;
}
/** Where the factors that end at `b` begin: names, calls and brackets, joined by "*", "/", "%" and "**", over line ends too. `one`: only the last of them, as an assignment has on its left. */
function factorsBefore(code: string, b: number, open: (i: number) => number, lang: string, one = false): number {
  const back = (k: number): number => { while (/[\s\\]/.test(code[k - 1] ?? "x")) k--; return k; }, ends = (k: number, re: RegExp): boolean => re.test(code.slice(Math.max(0, k - 12), k));
  let a = b, good = b;
  for (;;) {
    const from = back(a); let k = from;
    for (;;) {
      const c = code[k - 1] ?? "\n", type = lang === "rs" && c === ">" ? /::<[^()<>]*>$/.exec(code.slice(code.lastIndexOf("\n", k) + 1, k)) : null;
      if (c === ")" || c === "]") { const o = open(k - 1); if (o < 0) return b; k = o; }
      else if (c === "." && code[k - 2] === ".") break; // a range
      else if (/[\w$.]/.test(c)) k--; else if (type) k -= type[0].length;
      else if (lang === "rs" && c === ":" && code[k - 2] === ":") k -= 2;
      else if (lang === "rs" && (c === "?" || (c === "!" && "([".includes(code[k] ?? " ")))) k--;
      else if (code[k] === "." && /[A-Za-z_]/.test(code[k + 1] ?? "") && /\s/.test(c) && k < from) k = back(k); // a call written on the next line
      else break;
    }
    if (k === from || /^(?:return|yield|in|and|or|not|if|else|as)$/.test(code.slice(k, from))) return good;
    let p = back(k); if (lang === "rs" && ends(p, /(?<![\w.])as$/)) { a = p - 2; continue; } // Rust: "x as i64" is one factor
    good = k; if (ends(p, /(?<![\w$.])await$/)) { good = p - 5; p = back(good); }
    const s = code[p - 1] ?? ""; if (!"*/%".includes(s) || s === "") return good;
    let q = p - 1; while (code[q - 1] === s) q--; const r = back(q);
    if (one || !/[\w$)\]?>"']/.test(code[r - 1] ?? " ") || ends(r, /(?<![\w$.])(?:return|yield|in|and|or|not|if|else|match|while)$/)) return s === "*" && lang !== "py" ? q : good; // what a pointer points to
    a = q;
  }
}
/** Where the one operand that begins at `e` ends: with its sign, its type (Rust: "y as i64") and its power, over line ends too. */
function operandAfter(code: string, e: number, close: (i: number) => number, lang: string): number {
  let k = e + /^(?:[\s\\]|[-+*&!~]|await\s)*/.exec(code.slice(e, e + 400))![0].length; const first = k;
  for (;;) {
    const c = code[k] ?? "\n"; if (c === "(" || c === "[") { const o = close(k); if (o < 0) return e; k = o + 1; } else if (c === "." && code[k + 1] === ".") break; else if (/[\w$.]/.test(c)) k++;
    else if (lang === "rs" && c === ":" && code[k + 1] === ":") { k += 2; if (code[k] === "<") { const t = /^<[^()<>]*>/.exec(code.slice(k, k + 400)); if (!t) return e; k += t[0].length; } }
    else if (lang === "rs" && (c === "?" || (c === "!" && "([".includes(code[k + 1] ?? " ")))) k++; else break;
  }
  if (k === first) return e;
  const on = (lang === "rs" ? /^\s+as(?=\s)|^\s*(?=\n\s*\.[A-Za-z_])/ : lang === "go" ? /(?!)/ : /^\s*\*\*(?!=)/).exec(code.slice(k, k + 400)); if (!on) return k;
  const z = operandAfter(code, k + on[0].length, close, lang); return z > k + on[0].length ? z : k;
}
/** Where a line has "<" and ">" as brackets around types or as a tag, not as comparisons. */
function bracketsOfTypes(l: string): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < l.length; i++) if (l[i] === "<" && !/[<=]/.test(l[i + 1] ?? "") && l[i - 1] !== "<") for (let k = i, depth = 0; k < l.length; k++) {
    if (l[k] === ";" || /^(?:&&|\|\|)/.test(l.slice(k, k + 2))) break;
    if (l[k] === "<") depth++; else if (l[k] === ">" && !/[=-]/.test(l[k - 1] ?? "") && --depth === 0) { out.add(i); out.add(k); break; }
  }
  return out;
}
/** Two exact identities on local Go integers. At equality, assigning one operand to the other
 *  leaves it unchanged, and their difference is zero. Do not extrapolate to a shifted literal,
 *  a call, a shared location, a compound condition or a second statement in the branch. */
function goTiedLimit(code: string, start: number, sign: number, after: number) {
  if (sign - start > 1024) return null;
  const prefix = code.slice(start, sign);
  const first = /^\s*if\s+([a-zA-Z_]\w*(?:\s*[-+]\s*[a-zA-Z_]\w*)?)\s*$/.exec(prefix);
  if (!first) return null;
  const suffix = code.slice(after, after + 4096);
  const rest = /^[ \t]*([a-zA-Z_]\w*(?:[ \t]*[-+][ \t]*[a-zA-Z_]\w*)?)[ \t]*\{([^{}]*)\}[ \t]*\r?\n/.exec(suffix);
  if (!rest) return null;
  const compact = (s: string): string => s.replace(/\s/g, "");
  const left = compact(first[1]!), right = compact(rest[1]!);
  const arm = rest[2]!.trim().replace(/;$/, "").trim();
  const assign = /^(\w+)\s*=\s*(.+)$/.exec(arm);
  if (assign) {
    const [dest, value] = [assign[1], compact(assign[2]!)];
    if (!(dest === left && value === right || dest === right && value === left)) return null;
  } else {
    if (!/^return\s+0$/.test(arm) || !/^\w+$/.test(left) || !/^\w+$/.test(right)) return null;
    const difference = /^\s*return\s+(\w+)\s*-\s*(\w+)[ \t]*;?[ \t]*\r?\n/.exec(suffix.slice(rest[0].length));
    if (!difference || !(difference[1] === left && difference[2] === right || difference[1] === right && difference[2] === left)) return null;
  }
  // Accept only by-value parameters and locals in a straight-line arithmetic prefix.
  const before = code.slice(Math.max(0, start - 8192), start);
  const begin = before.lastIndexOf("\nfunc ");
  if (begin < 0 && start > before.length) return null;
  const lines = before.slice(begin + 1).trim().split("\n");
  const fn = /^func\s+\w+\((\w+(?:\s*,\s*\w+)*)\s+(u?int(?:8|16|32|64)?)\)\s+\2\s*\{$/.exec(lines.shift()!.trim());
  if (!fn) return null;
  const local = new Set(fn[1]!.split(",").map(x => x.trim()));
  let inBlock = false;
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    if (s === "}" && inBlock) { inBlock = false; continue; }
    const guard = /^if\s+([\w \t+-]+[<>]=?[\w \t+-]+)\{$/.exec(s);
    const binding = /^(\w+)\s*(:?=)\s*([\w \t+*/%-]+)$/.exec(s);
    const expr = guard?.[1] ?? binding?.[3];
    if (!expr || (expr.match(/[a-zA-Z_]\w*/g) ?? []).some(x => !local.has(x))) return null;
    if (guard && !inBlock) inBlock = true;
    else if (binding?.[2] === ":=" && !inBlock) local.add(binding[1]!);
    else if (!binding || binding[2] !== "=" || !local.has(binding[1]!)) return null;
  }
  if (inBlock || ![...left.split(/[-+]/), ...right.split(/[-+]/)].every(x => local.has(x))) return null;
  return { left, right, from: start + prefix.indexOf(first[1]!, prefix.indexOf("if") + 2), to: after + rest[0].indexOf(rest[1]!) + rest[1]!.length };
}

/** True when what follows when a comparison of A and B holds and what follows when it does not are one text once one side is written for the other. */
function sameArms(A: string, B: string, yes: string, no: string): boolean {
  const norm = (t: string, x: string, y: string): string => {
    let u = t.replace(new RegExp(`(?<![\\w$.])${escapeRegex(x)}(?![\\w$])`, "g"), () => y).replace(/^\s*return\b/, "").replace(/(?<=\W)\s+|\s+(?=\W)/g, "").replace(/;+$/, "").trim().replace(/(?<![\w)\].])-0(?:\.0*)?(?![\w.])/g, "0").replace(/(?<![\w.])0\.0*(?![\w.])/g, "0");
    for (;;) { let d = 0, e = -1; if (u[0] === "(") for (let k = 0; k < u.length; k++) if (u[k] === "(") d++; else if (u[k] === ")" && --d === 0) { e = k; break; } if (e < 1 || e !== u.length - 1) break; u = u.slice(1, -1); }
    const m = /^([^=]+)=([^=].*)$/.exec(u); return m && m[1] === m[2] ? "" : u;
  };
  return [[A, B], [B, A]].some(([x, y]) => !x!.startsWith("-") && norm(yes, x!, y!) === norm(no, x!, y!));
}
/** True when a comparison gives the same whether or not it takes its limit: what follows when it holds and what follows when it does not are one text once one side is written for the other. So it is
 *  for a value cut to its limit, the greater of two, and a sign taken off. `from` to `to`: the comparison sign in line `l`, which begins at `start`. Both sides and both arms are read whole, to where the
 *  expression or statement ends (operandEnd); one that is cut off, or is only a part, is not the same. */
function sameAtLimit(head: string, code: string, lang: string, start: number, l: string, from: number, to: number, close: (i: number) => number): boolean {
  const one = String.raw`-?[\w$][\w$.]*(?:\[[\w$.]*\])?`, at = start + to, left = l.slice(0, from), skip = (k: number): number => { while (/\s/.test(code[k] ?? "")) k++; return k; };
  const A = new RegExp(`(?:[^\\w$.\\s*/%+\\])-]|[^\\w$.*/%+\\])-]\\s+|\\b(?:if|and|or|not|return|elif)\\s+)(${one})\\s*$`).exec(left)?.[1], B = code.slice(at, operandEnd(code, at, lang, false, true)).trim(); if (!A || !new RegExp(`^${one}$`).test(B)) return false;
  if (/(?:(?<!&)&|(?<!\|)\||\^|<<|>>)\s*$/.test(left.slice(0, left.lastIndexOf(A)))) return false;
  const text = (a: number, b: number): string => (/["'`]/.test(code.slice(a, b)) ? head : code).slice(a, b), line = (k: number): number => { const e = code.indexOf("\n", k); return e < 0 ? code.length : e; };
  const told = (yes: string, no: string): boolean => sameArms(A, B, yes, no);
  if (lang === "py") { // yes if c else no
    const word = [...left.matchAll(/\bif\b/g)].at(-1)?.index, own = word !== undefined && left.slice(0, word).trim() === "";
    if (word !== undefined && !own) {
      let a = start + word, depth = 0, inside = false; for (let k = a - 1, d = 0; k >= 0; k--) if (")]}".includes(code[k]!)) d++; else if ("([{".includes(code[k]!) && d-- === 0) { inside = true; break; }
      for (; a > 0; a--) { const c = code[a - 1]!; if (")]}".includes(c)) depth++; else if ("([{".includes(c)) { if (depth-- === 0) break; } else if (depth === 0 && (",:;".includes(c) || (c === "\n" && !inside && code[a - 2] !== "\\") || (c === "=" && !/[=!<>]/.test(code[a - 2] ?? "") && code[a] !== "=") || /\b(?:return|yield|else)$/.test(code.slice(Math.max(0, a - 7), a)))) break; }
      if (/\belse$/.test(code.slice(Math.max(0, a - 5), a))) return false;
      const e = operandEnd(code, at, lang, true, inside); if (!/^else\b/.test(code.slice(e, e + 5))) return false;
      const z = operandEnd(code, e + 4, lang, true, inside); return !/^if\b/.test(code.slice(z, z + 3)) && told(text(a, start + word), text(e + 4, z));
    }
    if (!/^\s*(?:el)?if\b/.test(l)) return false;
    const deep = /^\s*/.exec(l)![0].length, even = (t: string): boolean => [...t].reduce((d, c) => d + ("([{".includes(c) ? 1 : ")]}".includes(c) ? -1 : 0), 0) === 0 && !/\\\s*(?:;|$)/.test(t);
    const block = (k: number): { yes: string; next: number } | null => { if (code.slice(k, line(k)).trim()) { const e = operandEnd(code, k, lang, true); return /^\n?$/.test(code[e] ?? "") ? { yes: text(k, e), next: e + 1 } : null; } let n = line(k) + 1, out = ""; while (n < code.length) { const t = text(n, line(n)); if (t.trim()) { if (/^\s*/.exec(t)![0].length <= deep) break; out += `${t.trim()};`; } n = line(n) + 1; } return even(out) ? { yes: out, next: n } : null; };
    let k = at; for (; k < code.length && code[k] !== ":" && code[k] !== "\n"; k++) if ("([{".includes(code[k]!)) { const c = close(k); if (c < 0) return false; k = c; } if (code[k] !== ":" || /:/.test(left.replace(/[([{][^)\]}]*[)\]}]/g, ""))) return false;
    const a = block(k + 1); if (!a) return false;
    while (a.next < code.length && !code.slice(a.next, line(a.next)).trim()) a.next = line(a.next) + 1;
    const next = text(a.next, line(a.next)), level = /^\s*/.exec(next)![0].length === deep; if (level && /^\s*elif\b/.test(next)) return false;
    if (level && /^\s*else\s*:/.test(next)) { const b = block(a.next + next.indexOf(":") + 1); return b !== null && told(a.yes, b.yes); }
    if (!/^\s*return\b/.test(a.yes)) return told(a.yes, "");
    const z = operandEnd(code, a.next, lang, true); return level && /^\s*return\b/.test(next) && /^\n?$/.test(code[z] ?? "") && told(a.yes, text(a.next, z));
  }
  const kw = [...left.matchAll(/\bif\b/g)].at(-1)?.index; if (kw === undefined) return false;
  /** What one arm holds, and where it ends; null when its end was not found. */
  const arm = (k: number): { yes: string; next: number; tail: boolean } | null => {
    k = skip(k); if (code[k] === "{") { const e = close(k); return e < 0 ? null : { yes: text(k + 1, e), next: e + 1, tail: false }; }
    const e = operandEnd(code, k, lang, true), z = code[e] ?? "}"; return k >= code.length || e <= k || !";\n}".includes(z) ? null : { yes: text(k, e), next: z === "}" ? e : e + 1, tail: code[skip(e)] === "}" };
  };
  if (left.slice(kw).includes("{")) return false; let k = at; while (k < code.length && code[k] !== "{") { if ("([".includes(code[k]!)) { const c = close(k); if (c < 0) return false; k = c; } k++; }
  const a = arm(k); if (!a) return false;
  const other = /^\s*else\b\s*(if\b)?/.exec(code.slice(a.next)); if (other?.[1]) return false;
  if (other) { const b = arm(a.next + other[0].length); return b !== null && told(a.yes, b.yes); }
  if (!/^\s*return\b/.test(a.yes)) return told(a.yes, "");
  const b = code[skip(a.next)] === "{" ? null : arm(a.next); return b !== null && (/^\s*return\b/.test(b.yes) || (lang === "rs" && b.tail)) && told(a.yes, b.yes);
}
/** True when a statement, outside brackets, ends at the line end `k`, by the rule of the language. Python: always, but for a backslash. Go: by the last sign of the line. Rust: never, but after a block. */
function endsLine(code: string, k: number, lang: string): boolean {
  let b = k, n = k; while (b > 0 && /\s/.test(code[b - 1]!)) b--; while (n < code.length && /\s/.test(code[n]!)) n++;
  const last = code[b - 1] ?? "", next = code[n] ?? "", said = code.slice(Math.max(0, b - 12), b), to = code.slice(n, n + 12);
  if (lang === "py") return code[k - 1] !== "\\";
  if (next === "" || last === "") return true;
  if (lang === "go") return /[\w)\]}"'`]|[^\x00-\x7f]/.test(last) || /(?:\+\+|--)$/.test(said);
  return last === "}" && !/^(?:[-+*/%&|^<>=.?]|!=|(?:as|else)\b)/.test(to);
}
/** `code` with each closing bracket that closes nothing blanked: what is left of a Python f-string holds such ones. */
function paired(code: string): string {
  const open: string[] = [], out = [...code.split("")];
  for (let i = 0; i < out.length; i++) { const c = out[i]!, k = ")]}".indexOf(c); if ("([{".includes(c)) open.push(c); else if (k >= 0) { if (open.at(-1) === "([{"[k]) open.pop(); else out[i] = " "; } }
  return out.join("");
}
/** `code` with what stands inside its brackets, and the brackets, replaced by "_": what is left is the top level. */
function topLevel(code: string): string {
  let depth = 0, out = "";
  for (const c of code) { if ("([{".includes(c)) { depth++; out += "_"; } else if (")]}".includes(c)) { depth--; out += "_"; } else out += depth > 0 ? "_" : c; }
  return out;
}
/** True when an operand is a comparison at its top level, so its value is true or false. An arrow, a shift, a type argument and a tag are not one. */
function compares(x: string, lang: string): boolean {
  const t = topLevel(x).replace(/[\w$](?:::)?<[^<>]*>(?=_)/g, "_");
  if (/^\s*</.test(t) || /=>|\blet\b/.test(t)) return false;
  return /(?<![=<>!-])(?:[=!]==?|[<>]=?)(?![=<>])/.test(t) || (lang === "py" && /\S\s+(?:not\s+in|in|is)\s/.test(t));
}
/** Where the operand that begins at `a` ends: the next join, bracket, comma or end of the statement outside brackets. `whole`: a join does not end it. `inner`: it stands in brackets, so a line end does not end it. */
function operandEnd(code: string, a: number, lang: string, whole = false, inner = false): number {
  for (let k = a, depth = 0; k < code.length; k++) {
    const c = code[k]!, two = code.slice(k, k + 2);
    if ("([".includes(c) || (c === "{" && (depth > 0 || whole || lang === "py"))) { if (c === "{" && depth === 0 && lang === "go" && whole) return k; depth++; continue; }
    if (")]}".includes(c)) { if (depth-- === 0) return k; continue; }
    if (depth > 0) continue;
    if (c === "," || c === ";" || c === "{" || (!whole && (two === "=>" || two === "||" || two === "&&"))) return k;
    if (lang === "go" && !whole && c === ":" && code[k + 1] !== "=") return k; // the end of a case
    if (lang === "py" && ((c === ":" && code[k + 1] !== "=") || (/[^\w.]/.test(code[k - 1] ?? " ") && (whole ? /^(?:else|if|for|async)\b/ : /^(?:or|and|if|else|for|async)\b/).test(code.slice(k, k + 6))))) return k;
    if (c === "\n" && !inner && code[k - 1] !== "\\" && code.slice(a, k).trim() !== "" && endsLine(code, k, lang)) return k;
  }
  return code.length;
}
/** Where the operand that ends at `b` begins. */
function operandStart(code: string, b: number, lang: string, inner = false): number {
  let k = b - 1; for (let depth = 0; k >= 0; k--) {
    const c = code[k]!, two = code.slice(k - 1, k + 1);
    if (")]".includes(c) || (c === "}" && lang === "py")) { depth++; continue; }
    if ("([".includes(c) || (c === "{" && lang === "py")) { if (depth-- === 0) break; continue; }
    if (depth > 0) continue;
    if (",;{}".includes(c) || (c === "?" && code[k + 1] !== ".") || two === "||" || two === "&&" || two === "=>" || (c === ":" && (lang !== "rs" || (code[k - 1] !== ":" && code[k + 1] !== ":"))) || (c === "=" && !"=!<>".includes(code[k - 1] ?? "") && code[k + 1] !== "=")) break;
    if (c === "|" && lang === "rs") break; // the bar of a closure's parameters
    const word = /[\w$.]/.test(code[k - 1] ?? " ") ? null : (lang === "py" ? /^(?:or|and|return|if|elif|else|while|in|yield|assert|lambda)\b/ : /^(?:return|if|else|while|for|in|match|case)\b/).exec(code.slice(k, k + 7));
    if (word && !(word[0] === "in" && !/\bfor\s[^()[\]{}\n]*$/.test(code.slice(Math.max(0, k - 200), k)))) { k += word[0].length - 1; break; }
    if (c === "\n" && !inner && code.slice(k, b).trim() !== "" && endsLine(code, k, lang)) break;
  }
  return k + 1;
}
/** A value written out, standing alone as the right side of a fallback. */
const WRITTEN = /\s*(-?\d[\w.]*|"[ \n]*"|'[ \n]*'|\([ \n]*\)|(?:true|false|null|None|True|False)\b|\[\s*\]|\{\s*\})(?=\s*(?:[,;)\]}:?]|\|\||&&|$)|[ \t]*\n(?!\s*[.+*/%<>=[(-])|\s+(?:as|if|else|or|and|for|satisfies)\b)/y;
const DECLARES = /\b(?:def|fn|func(?:\s*\([^)]*\))?|const|let|var)\s+([A-Za-z_]\w*)/g;
const RUST_OR = `trait LokiOr<T> { fn loki_or(self, ran: fn() -> bool, d: T) -> T; }\nimpl<T> LokiOr<T> for Option<T> { fn loki_or(self, ran: fn() -> bool, d: T) -> T { match self { Some(v) => v, None => { ran(); d } } } }\nimpl<T, E> LokiOr<T> for Result<T, E> { fn loki_or(self, ran: fn() -> bool, d: T) -> T { match self { Ok(v) => v, Err(_) => { ran(); d } } } }\n`;
type Marked = { text: string; found: Branch[]; next: number; go?: string; near?: string };
/** The change's files with a line written to `log` when a branch the change adds or edits is first entered: an if, an else, a case, a match arm, a catch, the body of a loop, a
 *  filter, each side of a ternary, a fallback to a written value, a call behind `&&`, and each comparison that an `or` or an `and` joins to others (it has to decide once).
 *  Every function whose body the change edits or adds has a mark too (Branch.fn), written again each time it is entered, so it can be told which step entered it; a closure in Rust, a lambda in
 *  Python and a nameless one-expression arrow inside another function are part of the function they stand in. `near`: these functions also hand a check a value that is a little off (Near).
 *  `changed`: the changed lines of each file. A mark keeps every value. A lookup in a table is not read. A file in another language, one with a changed branch no mark fits, or
 *  one whose marked text does not read as code, is in `unread`, with why where that is known. JavaScript and TypeScript are read from their syntax tree (syntax_tree.ts), never from patterns. */
export async function markBranches(files: readonly { path: string; head: string; changed: ReadonlySet<number>; base?: string | null }[], log: string, near?: Near): Promise<{ texts: { path: string; text: string }[]; branches: Branch[]; unread: string[] }> {
  const texts: { path: string; text: string }[] = [], branches: Branch[] = [], unread: string[] = [], declared = new Set<string>(), roots = new Map<string, SyntaxNode | string>(); let n = 0;
  const named = (f: { path: string; head: string }): string => { const by = /\.\w+$/.test(f.path) ? undefined : /^#!.*\b(python|node)(?=[\d.]*(?:\s|$))/.exec(f.head)?.[1]; return by ? `${f.path}.${by === "node" ? "js" : "py"}` : f.path; }; // a program with no ending is in the language its first line names
  for (const f of files) {
    if (stubLanguage(named(f)) === "js") { const t = f.changed.size > 0 ? await treeOf(named(f), f.head) : { why: "" }; roots.set(f.path, "root" in t ? t.root : t.why); if ("root" in t) for (const d of declaredIn(t.root, f)) declared.add(d); continue; }
    const L = f.head.split("\n"); for (const l of f.changed) for (const m of (L[l - 1] ?? "").matchAll(DECLARES)) declared.add(m[1]!);
  }
  for (const f of files) {
    if (f.changed.size === 0) continue;
    const root = roots.get(f.path), as = { ...f, path: named(f) }; let r: Marked | string | null = null;
    try { r = typeof root === "string" ? root : root ? await markJs(as, root, JSON.stringify(log), n, declared, near) : markFile(as, JSON.stringify(log), n, declared, near); } catch { /* not read: the label holds */ }
    if (r === null || typeof r === "string") { unread.push(r ? `${f.path}: ${r}` : f.path); continue; }
    if (r.found.length === 0) continue;
    for (const b of r.found) b.path = f.path;
    n = r.next; texts.push({ path: f.path, text: r.text }); branches.push(...r.found);
    const own = f.path.replace(/[^/]+$/, "loki_ran.go"); if (r.go && !texts.some((x) => x.path === own)) texts.push({ path: own, text: r.go });
    const beside = f.path.replace(/[^/]+$/, "loki_near.go"); if (r.near && !texts.some((x) => x.path === beside)) texts.push({ path: beside, text: r.near });
  }
  return { texts, branches, unread };
}
/** A function of a file: `start` to `end` is the whole of it, `from` to `to` what stands in its body. `expr`: the body is one expression. `gen`: what it returns is no value of its own (a
 *  generator, a constructor, a setter). `result`: its result as Go and Rust write it. Python: `defAt`, the line of its `def`, and `indent`, its body's. */
interface Body { name: string; nameAt: number; start: number; end: number; from: number; to: number; expr?: true; gen?: boolean; async?: boolean; result?: string; inline?: boolean; indent?: string; defAt?: number; }
/** Every function of a Python, Go or Rust file that has a body, read from the text with its strings and comments blanked. */
function bodiesOf(x: { lang: string; src: string; code: string; mate: Int32Array; within: Int32Array; starts: number[]; lineAt: (i: number) => number; exprEnd: (a: number) => number }): Body[] {
  const { lang, src, code, mate, within, starts, lineAt } = x, out: Body[] = [], size = code.length, skip = (i: number): number => { while (i < size && /\s/.test(code[i]!)) i++; return i; };
  const generic = (i: number): number => { if (code[i] !== "<") return i; for (let depth = 0; i < size; i++) { const c = code[i]!; if ("([{".includes(c) && mate[i]! >= 0) i = mate[i]!; else if (c === "<") depth++; else if (c === ">" && !"-=".includes(code[i - 1]!) && --depth === 0) return i + 1; } return size; };
  if (lang === "py") {
    const rows = code.split("\n");
    for (const [i, l] of rows.entries()) {
      const m = /^(\s*)(?:async\s+)?def\s+(\w+)/.exec(l); if (!m || within[starts[i]!]! >= 0) continue;
      let b = -1; for (let k = starts[i]! + m[0].length; k < size; k++) { const c = code[k]!; if ("([{".includes(c) && mate[k]! >= 0) k = mate[k]!; else if (c === ":") { b = k; break; } }
      if (b < 0) continue;
      const own = lineAt(b) - 1; let last = own, first = i; for (let k = own + 1; k < rows.length; k++) { if (rows[k]!.trim() === "" || within[starts[k]!]! >= 0) continue; if (/^\s*/.exec(rows[k]!)![0].length <= m[1]!.length) break; last = k; }
      while (last + 1 < rows.length && src.slice(starts[last + 1]!, starts[last + 1]! + 1) !== "" && within[starts[last + 1]!]! >= 0) last++;
      while (first > 0 && (within[starts[first - 1]!]! >= 0 || new RegExp(`^${m[1]}@`).test(rows[first - 1]!))) first--;
      const end = starts[last]! + rows[last]!.length, inline = rows[own]!.slice(b + 1 - starts[own]!).trim() !== ""; let from = inline ? b + 1 : starts[own + 1] ?? end;
      if (!inline) { const doc = /^(?:[ \t]*\n)*[ \t]*[rRuU]?(?:"""[\s\S]*?"""|\'\'\'[\s\S]*?\'\'\'|"[^"\n]*"|'[^'\n]*')[ \t]*(?:#[^\n]*)?(?:\n|$)/.exec(src.slice(from, end + 1)); if (doc) from += doc[0].length; while (from < end && rows[lineAt(from) - 1]!.trim() === "") from = starts[lineAt(from)] ?? end; }
      if (from >= end) continue;
      const body = code.slice(from, end); out.push({ name: m[2]!, nameAt: starts[i]! + m[1]!.length, start: starts[first]!, end, from, to: end, inline, indent: /^\s*/.exec(rows[lineAt(from) - 1]!)![0], defAt: starts[i]!, gen: /(?<![\w.])yield\b/.test(body) });
    }
    // a lambda outside every def, one a def returns and one that gets a name are functions of their own; any other is a part of the def it stands in
    for (const m of code.matchAll(/(?<![\w.])lambda\b/g)) {
      let b = m.index + 6; for (; b < size && code[b] !== ":"; b++) if ("([{".includes(code[b]!) && mate[b]! >= 0) b = mate[b]!;
      const lead = code.slice(Math.max(0, m.index - 200), m.index), named = /(\w+)\s*(?::[^=\n]*)?=\s*$/.exec(lead)?.[1]; if (out.some((d) => d.from <= m.index && d.to > m.index) && !named && !/\breturn[\s(]*$/.test(lead)) continue;
      const box = within[m.index]!; let e = b + 1; for (; e < size; e++) { const c = code[e]!; if ("([{".includes(c) && mate[e]! >= 0) e = mate[e]!; else if (",)]};:".includes(c) || (c === "\n" && box < 0 && code[e - 1] !== "\\") || (/\W/.test(code[e - 1]!) && /^for\b/.test(code.slice(e, e + 4)))) break; }
      const from = b + 1 + /^\s*/.exec(code.slice(b + 1))![0].length, to = code.slice(0, e).trimEnd().length; if (to > from) out.push({ name: named ?? "", nameAt: m.index, start: m.index, end: to, from, to, expr: true });
    }
    return out;
  }
  {
    const tests = lang === "go" ? [] : [...code.matchAll(/#\[cfg\([^\]]*\btest\b[^\]]*\]\s*(?:pub\s+)?mod\s+\w+\s*\{/g)].map((m) => [m.index, mate[m.index + m[0].length - 1]!] as const);
    for (const m of code.matchAll(lang === "go" ? /\bfunc\b/g : /\bfn\s+(\w+)\s*/g)) {
      let i = lang === "go" ? skip(m.index + 4) : generic(m.index + m[0].length), name = m[1] ?? "", start = m.index;
      if (lang === "go") { const named = within[m.index]! < 0 && /(?:^|\n)[ \t]*$/.test(code.slice(Math.max(0, m.index - 200), m.index)) ? /^(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*/.exec(code.slice(i, i + 400)) : null; if (!named) name = /([\w.]+)\s*(?::?=|:)\s*$/.exec(code.slice(Math.max(0, m.index - 200), m.index))?.[1] ?? ""; if (named) { name = named[1]!; i += named[0].length; if (code[i] === "[") i = mate[i]! + 1; } }
      i = skip(i); if (code[i] !== "(" || mate[i]! < 0) continue;
      i = mate[i]! + 1; const at = i; let open = -1;
      for (; i < size; i++) { const c = code[i]!; if (c === "{") { if (lang === "go" && /\b(?:interface|struct)\s*$/.test(code.slice(at, i)) && mate[i]! >= 0) { i = mate[i]!; continue; } open = i; break; } if ("([".includes(c) && mate[i]! >= 0) i = mate[i]!; else if (c === ";" || c === ")" || c === "}" || (lang === "go" && (c === "\n" || c === ","))) break; }
      if (open < 0 || mate[open]! < 0) continue;
      const lead = lang === "rs" ? /(?:(?:pub(?:\s*\([^)]*\))?|const|async|unsafe|default|extern(?:\s*"[^"]*")?)\s+)*$/.exec(code.slice(Math.max(0, m.index - 120), m.index))![0] : ""; start -= lead.length;
      if (tests.some(([a, b]) => start > a && start < b) || (lang === "rs" && /#\[(?:\w+::)?test\b[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*$/.test(code.slice(Math.max(0, start - 200), start)))) continue; // a test in the product's file
      const result = lang === "go" ? code.slice(at, open).trim() : (/^\s*->\s*([\s\S]*?)(?:\bwhere\b[\s\S]*)?$/.exec(code.slice(at, open))?.[1] ?? "").trim();
      out.push({ name, nameAt: m.index, start, end: mate[open]! + 1, from: open + 1, to: mate[open]!, result, gen: /\b(?:async|extern|const)\b/.test(lead) });
    }
    if (lang === "rs") for (const m of code.matchAll(/(?:\breturn\s+|\b(?:Box|Rc|Arc)::new\(\s*|[{;}]\s*)(?=(?:move\s+)?\|[^|;{}]*\|)/g)) { // a closure a function gives back is a function of its own
      const start = m.index + m[0].length, head = /^(?:move\s+)?\|[^|]*\|\s*(?:->\s*[^{]*)?/.exec(code.slice(start))![0], from = start + head.length, to = code.slice(0, x.exprEnd(from)).trimEnd().length;
      if (to > from) out.push({ name: "", nameAt: start, start, end: to, from, to, expr: true });
    }
    return out;
  }
}
/** The type of each result of a Go function, as it is written. */
function goResults(result: string): string[] {
  if (!result.startsWith("(")) return result ? [result] : [];
  const flat = topLevel(result.slice(1, -1)), parts: string[] = []; let from = 0; for (let k = 0; k <= flat.length; k++) if (k === flat.length || flat[k] === ",") { parts.push(result.slice(1 + from, 1 + k).trim()); from = k + 1; }
  const all = parts.filter(Boolean), pair = /^[A-Za-z_]\w*\s+(?=\S)/, isPair = (t: string): boolean => pair.test(t) && !/^(?:chan|func|map|struct|interface)\b/.test(t); if (!all.some(isPair)) return all;
  const types = all.map((t) => (isPair(t) ? t.replace(pair, "") : "")); for (let i = types.length - 2; i >= 0; i--) if (types[i] === "") types[i] = types[i + 1]!; return types; // (a, b int)
}
/** The helpers of a run that plants (Near), in each language: who asked for the value, and the value a little off. A number over 10000 moves by two millionths of itself, so a check as exact as a usual
 *  test library's own "about equal" sees it. The class each writes down, with a "-" behind it when the program and not the check took the value: n a number, i a whole number of a typed language, N a
 *  text that reads as a number, S one with spaces around it, C one the request writes in other case or spacing, T any other text; b true or false, a a list, o anything else that has parts, u nothing,
 *  x an error, r the answer of a web server it was handed, z what no run can move. "P": what was planted took the place of what there was. */
const nearJs = (at: string, near: Near, esm: boolean): string => String.raw`function __lokiSay(n, c) { const seen = (__lokiSay.seen ??= new Map()), now = Date.now(), key = n + ":" + c; if (!seen.has(key) || !(now - seen.get(key) < 5)) { seen.set(key, now); ${esm ? "__lokiAppend" : `require("node:fs").appendFileSync`}(${at}, key + "\n"); } }
function __lokiOff(n, kind, args) { if (!kind.startsWith("not done")) return false; __lokiSay(n, "P"); const web = args.find(([, a]) => a && typeof a.end === "function" && "writableEnded" in a); if (web) web[1].end(); else for (const [name, a] of args) if (typeof a === "function" && /^(?:cb|callback|done|next|resolve)$/.test(name)) a(); return true; } // who waits for an answer or a call gets an empty one, so the run ends
function __lokiNone(kind, args) { return { "not done n": 0, "not done i": 0n, "not done b": false, "not done a": [], "not done T": "" }[kind] ?? args.map(([, a]) => a).find((a) => a && typeof a.end === "function" && "writableEnded" in a); }
function __lokiWho(n) { const c = (__lokiWho.c ??= {}); if ((c[n] = (c[n] ?? 0) + 1) > 20000) return false; const P = ${JSON.stringify(near.product.map((p) => `/${p}:`))}, L = String(new Error().stack ?? "").split("\n").filter((l) => /^\s*at /.test(l)); for (const l of L.slice(2)) { if (/node:(?:internal|assert|test)|\(<anonymous>\)$|\bnative\b|__lokiRun/.test(l)) continue; if (/[( ]node:/.test(l)) return false; return !l.includes("/node_modules/") && !P.some((p) => l.includes(p))${near.built ? ` && !(/\\/(?:dist|build|out|lib|esm|cjs|\\.next)\\//.test(l) && !/[./_-](?:test|spec)s?[./_-]/.test(l.slice(l.search(/\\/(?:dist|build|out|lib|esm|cjs|\\.next)\\//))))` : ""}; } return false; }
function __lokiErr(n, direct, kind, e) { __lokiSay(n, direct ? "x" : "x-"); if (kind === "another error" && e instanceof Error) { const was = e.message; try { e.message = was + "~"; if (e.message !== was) { __lokiSay(n, "P"); if (typeof e.stack === "string") e.stack = e.stack.replace(was, () => was + "~"); } } catch { /* it cannot be changed */ } } return e; }
function __lokiMade(n, kind, o) { __lokiSay(n, "o"); if (kind !== "other values") return; for (const k of Object.keys(o)) { const st = { seen: new Map(), force: false }, x = __lokiMove(o[k], st); if (st.hit) try { o[k] = x; __lokiSay(n, "P"); } catch { /* it cannot be written */ } } }
function __lokiRun(n, direct, kind, f) { let v; try { v = f(); } catch (e) { throw __lokiErr(n, direct, kind, e); } return __lokiNear(n, direct, kind, v); }
function __lokiMove(v, st) {
  const t = typeof v, hit = (x) => { st.hit = true; return x; };
  if (t === "number") return hit(Number.isFinite(v) ? v + Math.max(1, Math.abs(v) * 2e-6) : 0); if (t === "bigint") return hit(v + 1n); if (t === "boolean") return hit(!v); if (t === "string") return hit(__lokiCase(v) + "~");
  if (v === null || v === undefined) return st.force ? hit(1) : v; if (t === "symbol") return v;
  if (st.seen.has(v)) return st.seen.get(v); const keep = (x) => { st.seen.set(v, x); return x; }, later = (x) => { const r = __lokiMove(x, { seen: new Map(), force: false }); return r; };
  if (t === "function") { hit(); return keep(new Proxy(v, { apply: (f, self, a) => later(Reflect.apply(f, self, a)), construct: (f, a, nt) => later(Reflect.construct(f, a, nt)) })); }
  if (Array.isArray(v)) { const out = keep([]); for (const x of v) out.push(__lokiMove(x, st)); if (v.length === 0 && st.force) { hit(); out.push(null); } return out; }
  if (v instanceof Date) return hit(keep(new Date(Number(v) + 90061001))); if (v instanceof Map) { const out = keep(new Map()); for (const [k, x] of v) out.set(k, __lokiMove(x, st)); if (v.size === 0 && st.force) { hit(); out.set("~", 1); } return out; }
  if (v instanceof Set) { const out = keep(new Set()); for (const x of v) out.add(__lokiMove(x, st)); if (v.size === 0 && st.force) { hit(); out.add("~"); } return out; }
  if (ArrayBuffer.isView(v) && !(v instanceof DataView)) { if (v.length === 0) return v; const out = keep(v.slice()); out[0] = typeof out[0] === "bigint" ? out[0] ^ 1n : out[0] === 0 ? 1 : 0; return hit(out); }
  const up = Object.getPrototypeOf(v);
  if (up === null || up === Object.prototype) { const out = keep(Object.create(up)), ks = Reflect.ownKeys(v); for (const k of ks) Object.defineProperty(out, k, { value: __lokiMove(v[k], st), enumerable: Object.prototype.propertyIsEnumerable.call(v, k), configurable: true, writable: true }); if (ks.length === 0 && st.force) { hit(); out["~"] = 1; } return out; }
  if (typeof v.then === "function") return v;
  hit(); const own = new Map(); // an object of a class: the same object, and each thing read from it is moved
  return keep(new Proxy(Object.create(up), { get: (_, k) => { const x = Reflect.get(v, k, v); if (k === "constructor" || typeof k === "symbol" && typeof x !== "function") return x; if (typeof x === "function") { if (!own.has(k)) own.set(k, (...a) => { const r = Reflect.apply(x, v, a); return r === v ? r : later(r); }); return own.get(k); } return later(x); }, set: (_, k, x) => Reflect.set(v, k, x, v), has: (_, k) => Reflect.has(v, k), ownKeys: () => Reflect.ownKeys(v), getOwnPropertyDescriptor: (_, k) => { const d = Reflect.getOwnPropertyDescriptor(v, k); return d && { value: later(v[k]), enumerable: d.enumerable, configurable: true, writable: true }; } }));
}
function __lokiCase(v) { return [...v].map((x) => (x === x.toLowerCase() ? x.toUpperCase() : x.toLowerCase())).join(""); }
function __lokiNear(n, direct, kind, v) { if (v instanceof Promise) return v.then((x) => __lokiNear(n, direct, kind, x), (e) => { throw __lokiErr(n, direct, kind, e); });
  const said = ${JSON.stringify(near.said)}, plain = (t) => t.trim().toLowerCase(), t = typeof v, text = t === "string" && v !== "", as = text ? said.find((x) => plain(x) === plain(v)) : undefined;
  const c = t === "number" && Number.isFinite(v) ? "n" : t === "bigint" ? "i" : text ? (v.trim() !== "" && Number.isFinite(Number(v)) ? "N" : as !== undefined && as !== v ? "C" : v !== v.trim() ? "S" : "T") : t === "boolean" ? "b" : v === null || v === undefined ? "u" : t === "symbol" || typeof v.then === "function" ? "z" : Array.isArray(v) ? "a" : typeof v.end === "function" && "writableEnded" in v ? "r" : "o"; __lokiSay(n, direct ? c : c + "-"); if (kind === "") return v;
  const put = (x) => { if (Object.is(x, v)) return v; __lokiSay(n, "P"); return x; }, m = c === "n" || c === "i" ? Math.abs(Number(v)) : 0, f = m < 1e4 ? 0.011 : m * 2e-6, o = Math.max(1, m * 2e-6);
  if (c === "n") return put(kind === "fraction more" ? v + f : kind === "fraction less" ? v - f : kind === "one more" ? v + o : kind === "one less" ? v - o : v);
  if (c === "i") return put(kind === "one more" ? v + BigInt(Math.ceil(o)) : kind === "one less" ? v - BigInt(Math.ceil(o)) : v);
  if (text) return put(kind === "as a number" && c === "N" ? Number(v) : kind === "as the request writes it" && c === "C" ? as : kind === "without its spaces" ? v.trim() : kind === "other case" ? __lokiCase(v) : kind === "more spaces" ? " " + v + " " : kind === "cut short" ? v.slice(0, -1) : v);
  if (kind === "the opposite" && c === "b") return put(!v); if (kind === "something" && c === "u") return put(1); if (kind === "one more element" && c === "a") return v.length > 0 || direct ? put([...v, v.length ? v[v.length - 1] : null]) : v;
  if (kind === "other values" && c !== "u" && c !== "b" && c !== "z" && c !== "r") { for (const force of direct ? [false, true] : [false]) { const st = { seen: new Map(), force }, x = __lokiMove(v, st); if (st.hit) return put(x); } }
  return v; }
`;
const nearPy = (at: string, near: Near): string => String.raw`_loki_said = {}
def _loki_say(n, c):
    import time
    t = time.monotonic()
    if (n, c) not in _loki_said or t - _loki_said[(n, c)] >= 0.005:
        _loki_said[(n, c)] = t
        with open(${at}, "a") as f:
            f.write(str(n) + ":" + c + "\n")
def _loki_off(n, kind):
    if not kind.startswith("not done"):
        return False
    _loki_say(n, "P")
    return True
def _loki_none(kind):
    return {"not done n": 0, "not done b": False, "not done a": [], "not done T": ""}.get(kind)
def _loki_err(n, w, kind, e):
    _loki_say(n, "x" if w else "x-")
    if kind == "another error" and e.args and isinstance(e.args[0], str):
        e.args = (e.args[0] + "~", *e.args[1:])
        _loki_say(n, "P")
def _loki_who(n, frame, loop=False, _c={}):
    import os
    _c[n] = _c.get(n, 0) + 1
    if frame is None or _c[n] > 20000:
        return False
    lib = os.path.dirname(os.path.abspath(os.__file__)) + os.sep
    while loop and frame.f_back is not None and frame.f_code.co_filename.startswith(lib + "asyncio"):
        frame = frame.f_back
    name = os.path.abspath(frame.f_code.co_filename) if not frame.f_code.co_filename.startswith("<") else frame.f_code.co_filename
    if "site-packages" in name or name.startswith(lib) or name.startswith("<frozen"):
        return False
    return not any(name.endswith("/" + p) for p in ${JSON.stringify(near.product)})
def _loki_move(v, st):
    import copy, datetime, decimal, enum, fractions, functools, math, types
    def hit(x):
        st["hit"] = True
        return x
    if v is None:
        return hit(1) if st["force"] else v
    if isinstance(v, bool):
        return hit(not v)
    if isinstance(v, enum.Enum):
        more = [x for x in type(v) if x is not v]
        return hit(more[0]) if more else v
    if isinstance(v, (int, float, decimal.Decimal, fractions.Fraction)):
        return hit(0.0 if isinstance(v, float) and not math.isfinite(v) else v + 1 if abs(v) < 500000 else v + type(v)(int(abs(v) * 2 // 1000000)))
    if isinstance(v, str):
        return hit(v.swapcase() + "~")
    if isinstance(v, (bytes, bytearray)):
        return hit(v + b"~")
    if isinstance(v, (datetime.date, datetime.timedelta)):
        return hit(v + datetime.timedelta(days=1))
    if id(v) in st["seen"]:
        return st["seen"][id(v)][1]
    def keep(x):
        st["seen"][id(v)] = (v, x)
        return x
    def later(x):
        return _loki_move(x, {"seen": {}, "force": False})
    if type(v) is list:
        out = keep([])
        out.extend([_loki_move(x, st) for x in v] or (hit([None]) if st["force"] else []))
        return out
    if isinstance(v, tuple):
        out = [_loki_move(x, st) for x in v]
        return type(v)._make(out) if hasattr(v, "_make") else tuple(out or (hit([None]) if st["force"] else []))
    if isinstance(v, dict):
        out = keep(copy.copy(v))
        for k in list(v):
            out[k] = _loki_move(v[k], st)
        if not v and st["force"]:
            hit(out)["~"] = 1
        return out
    if isinstance(v, (set, frozenset)):
        out = [_loki_move(x, st) for x in v]
        return type(v)(out or (hit(["~"]) if st["force"] else []))
    if isinstance(v, (types.FunctionType, types.MethodType, types.BuiltinFunctionType, functools.partial)):
        @functools.wraps(v)
        def moved(*a, **k):
            return later(v(*a, **k))
        return hit(keep(moved))
    if isinstance(v, types.GeneratorType):
        return hit(later(x) for x in v)
    if isinstance(v, (type, types.ModuleType)):
        return v
    names = list(getattr(v, "__dict__", {})) + [x for c in type(v).__mro__ for x in ([c.__dict__["__slots__"]] if isinstance(c.__dict__.get("__slots__"), str) else c.__dict__.get("__slots__", ())) if hasattr(v, x) and x not in ("__dict__", "__weakref__")]
    if names:
        out = keep(copy.copy(v))
        for k in names:
            try:
                object.__setattr__(out, k, _loki_move(getattr(v, k), st))
            except Exception:
                pass
        return out
    x = v + 1
    return hit(x) if type(x) is type(v) else v
def _loki_plant(n, direct, kind, v):
    import decimal, fractions, math
    said = None
    number = None
    if v is None:
        c = "u"
    elif isinstance(v, bool):
        c = "b"
    elif isinstance(v, str) and v != "":
        said = next((x for x in ${JSON.stringify(near.said)} if x.strip().lower() == v.strip().lower()), None)
        try:
            number = int(v)
        except ValueError:
            try:
                number = float(v)
            except ValueError:
                pass
        c = "N" if number is not None else "C" if said is not None and said != v else "S" if v != v.strip() else "T"
    elif isinstance(v, (int, float, decimal.Decimal, fractions.Fraction)) and math.isfinite(v):
        c = "n"
    else:
        c = "a" if type(v) in (list, tuple) else "z" if isinstance(v, type) else "o"
    _loki_say(n, c if direct else c + "-")
    if kind == "":
        return v
    x = v
    if c == "n":
        m = abs(float(v))
        by = {"fraction": 0.011 if m < 10000 else m * 2e-6, "one": max(1, m * 2e-6)}.get(kind.split(" ")[0])
        if by is not None:
            by = decimal.Decimal(repr(by)) if isinstance(v, decimal.Decimal) else fractions.Fraction(repr(by)) if isinstance(v, fractions.Fraction) else by
            x = v + by if kind.endswith("more") else v - by
    elif c in "NCST":
        x = number if kind == "as a number" and c == "N" else said if kind == "as the request writes it" and c == "C" else v.strip() if kind == "without its spaces" else v.swapcase() if kind == "other case" else " " + v + " " if kind == "more spaces" else v[:-1] if kind == "cut short" else v
    elif c == "b" and kind == "the opposite":
        x = not v
    elif c == "u" and kind == "something":
        x = 1
    elif c == "a" and kind == "one more element":
        x = type(v)([*v, v[-1] if v else None]) if v or direct else v
    elif c in "ao" and kind == "other values":
        for force in (False, True) if direct else (False,):
            st = {"seen": {}, "force": force}
            try:
                x = _loki_move(v, st)
            except Exception:
                x = v
            if "hit" in st:
                break
    if x is not v:
        _loki_say(n, "P")
    return x
def _loki_near(n, kind):
    def around(f):
        import functools, inspect, sys
        if inspect.iscoroutinefunction(f):
            @functools.wraps(f)
            async def later(*a, **k):
                if _loki_off(n, kind):
                    return _loki_none(kind)
                w = _loki_who(n, sys._getframe(1), True)
                try:
                    v = await f(*a, **k)
                except BaseException as e:
                    _loki_err(n, w, kind, e)
                    raise
                return _loki_plant(n, w, kind, v)
            return later
        @functools.wraps(f)
        def now(*a, **k):
            if _loki_off(n, kind):
                return _loki_none(kind)
            w = _loki_who(n, sys._getframe(1))
            try:
                v = f(*a, **k)
            except BaseException as e:
                _loki_err(n, w, kind, e)
                raise
            if f.__name__ == "__init__" and a:
                _loki_say(n, "o")
                for key, was in list(getattr(a[0], "__dict__", {}).items()) if kind == "other values" else ():
                    st = {"seen": {}, "force": False}
                    try:
                        x = _loki_move(was, st)
                        if "hit" in st:
                            object.__setattr__(a[0], key, x)
                            _loki_say(n, "P")
                    except Exception:
                        pass
                return v
            return _loki_plant(n, w, kind, v)
        return now
    return around
def _loki_lam(n, kind, f):
    import sys
    if _loki_off(n, kind):
        return _loki_none(kind)
    w = _loki_who(n, sys._getframe(2))
    try:
        v = f()
    except BaseException as e:
        _loki_err(n, w, kind, e)
        raise
    return _loki_plant(n, w, kind, v)
`;
const nearGo = (pkg: string, at: string, near: Near): string => String.raw`${pkg}

import (
	"errors"
	"fmt"
	"math"
	"os"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"
)

var lokiNearAt sync.Map

func lokiWho(n int) bool {
	_, file, _, ok := runtime.Caller(2)
	if !ok || strings.Contains(file, "/pkg/mod/") || strings.Contains(file, "/src/runtime/") || strings.Contains(file, "/src/net/") {
		return false
	}
	for _, p := range []string{${near.product.map((p) => JSON.stringify(p)).join(", ")}} {
		if strings.HasSuffix(file, "/"+p) || file == p {
			return false
		}
	}
	return true
}

func lokiSay(n int, c string) {
	key := fmt.Sprintf("%d:%s", n, c)
	t := time.Now().UnixMilli()
	if was, had := lokiNearAt.Load(key); had && t-was.(int64) < 5 {
		return
	}
	lokiNearAt.Store(key, t)
	if f, err := os.OpenFile(${at}, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
		fmt.Fprintln(f, key)
		f.Close()
	}
}

func lokiOff(n int, kind string) bool {
	if !strings.HasPrefix(kind, "not done") {
		return false
	}
	lokiSay(n, "P")
	return true
}

func lokiText(kind string, v string) (string, string) {
	c, as := "T", ""
	if v != strings.TrimSpace(v) {
		c = "S"
	}
	for _, x := range []string{${near.said.map((p) => JSON.stringify(p)).join(", ")}} {
		if x != v && strings.EqualFold(strings.TrimSpace(x), strings.TrimSpace(v)) {
			c, as = "C", x
		} else if x == v {
			c = "T"
			break
		}
	}
	if _, err := strconv.ParseFloat(v, 64); err == nil {
		c = "T"
	}
	switch kind {
	case "as the request writes it":
		if c == "C" {
			return c, as
		}
	case "without its spaces":
		return c, strings.TrimSpace(v)
	case "other case":
		if u := strings.ToUpper(v); u != v {
			return c, u
		}
		return c, strings.ToLower(v)
	case "more spaces":
		return c, " " + v + " "
	case "cut short":
		return c, v[:len(v)-1]
	}
	return c, v
}

var lokiError = reflect.TypeOf((*error)(nil)).Elem()

func lokiNear(n int, direct bool, kind string, ps ...interface{}) {
	by := "-"
	if direct {
		by = ""
	}
	var vs []reflect.Value
	failed := false
	for _, p := range ps {
		v := reflect.ValueOf(p).Elem()
		vs = append(vs, v)
		failed = failed || (v.Type() == lokiError && !v.IsNil())
	}
	if failed {
		lokiSay(n, "x"+by)
		for _, v := range vs {
			if kind == "another error" && v.Type() == lokiError && !v.IsNil() {
				lokiSay(n, "P")
				v.Set(reflect.ValueOf(errors.New(v.Interface().(error).Error() + "~")))
			}
		}
		return
	}
	strict := false
	for _, v := range vs {
		switch v.Kind() {
		case reflect.Float32, reflect.Float64:
			x := v.Float()
			if math.IsNaN(x) || math.IsInf(x, 0) {
				continue
			}
			strict = true
			lokiSay(n, "n"+by)
			m := math.Abs(x)
			f, o := 0.011, math.Max(1, m*2e-6)
			if m >= 10000 {
				f = m * 2e-6
			}
			d := map[string]float64{"fraction more": f, "fraction less": -f, "one more": o, "one less": -o}[kind]
			if d != 0 {
				lokiSay(n, "P")
				v.SetFloat(x + d)
			}
		case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64, reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
			strict = true
			lokiSay(n, "i"+by)
			d := map[string]int64{"one more": 1, "one less": -1}[kind]
			if d != 0 {
				lokiSay(n, "P")
				if v.Kind() < reflect.Uint {
					v.SetInt(v.Int() + d)
				} else {
					v.SetUint(v.Uint() + uint64(d))
				}
			}
		case reflect.String:
			if v.String() == "" {
				continue
			}
			strict = true
			c, x := lokiText(kind, v.String())
			lokiSay(n, c+by)
			if x != v.String() {
				lokiSay(n, "P")
				v.SetString(x)
			}
		}
	}
	if strict {
		return
	}
	for _, v := range vs {
		c, k := "o", "other values"
		switch v.Kind() {
		case reflect.Bool:
			c, k = "b", "the opposite"
		case reflect.Slice, reflect.Array:
			c = "a"
		case reflect.Ptr, reflect.Interface, reflect.Func:
			if v.IsNil() {
				c, k = "u", "something"
			}
		case reflect.Chan, reflect.UnsafePointer:
			c = "z"
		}
		if len(vs) > 1 && c == "u" && v.Type() == lokiError {
			continue
		}
		lokiSay(n, c+by)
		if kind == "one more element" && v.Kind() == reflect.Slice && (direct || v.Len() > 0) {
			lokiSay(n, "P")
			x := reflect.Zero(v.Type().Elem())
			if v.Len() > 0 {
				x = v.Index(v.Len() - 1)
			}
			v.Set(reflect.Append(v.Slice3(0, v.Len(), v.Len()), x))
		} else if kind == k && c == "u" && direct {
			if v.Type() == lokiError {
				lokiSay(n, "P")
				v.Set(reflect.ValueOf(errors.New("loki")))
			} else if v.Kind() == reflect.Ptr {
				lokiSay(n, "P")
				v.Set(reflect.New(v.Type().Elem()))
			}
		} else if kind == k && c != "u" && (direct || !((v.Kind() == reflect.Slice || v.Kind() == reflect.Map) && v.Len() == 0)) && lokiMove(v, 0) {
			lokiSay(n, "P")
		}
	}
}

func lokiMove(v reflect.Value, depth int) bool {
	if depth > 6 || !v.CanSet() {
		return false
	}
	hit := false
	switch v.Kind() {
	case reflect.Bool:
		v.SetBool(!v.Bool())
		return true
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		v.SetInt(v.Int() + 1)
		return true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		v.SetUint(v.Uint() + 1)
		return true
	case reflect.Float32, reflect.Float64:
		v.SetFloat(v.Float() + math.Max(1, math.Abs(v.Float())*2e-6))
		return true
	case reflect.String:
		v.SetString(strings.ToUpper(v.String()) + "~")
		return true
	case reflect.Slice:
		x := reflect.MakeSlice(v.Type(), v.Len(), v.Len())
		reflect.Copy(x, v)
		for i := 0; i < x.Len(); i++ {
			hit = lokiMove(x.Index(i), depth+1) || hit
		}
		if v.Len() == 0 {
			x, hit = reflect.Append(x, reflect.Zero(v.Type().Elem())), true
		}
		v.Set(x)
	case reflect.Array:
		for i := 0; i < v.Len(); i++ {
			hit = lokiMove(v.Index(i), depth+1) || hit
		}
	case reflect.Map:
		x := reflect.MakeMap(v.Type())
		for _, k := range v.MapKeys() {
			e := reflect.New(v.Type().Elem()).Elem()
			e.Set(v.MapIndex(k))
			hit = lokiMove(e, depth+1) || hit
			x.SetMapIndex(k, e)
		}
		if v.Len() == 0 {
			x.SetMapIndex(reflect.Zero(v.Type().Key()), reflect.Zero(v.Type().Elem()))
			hit = true
		}
		v.Set(x)
	case reflect.Struct:
		if t, ok := v.Interface().(time.Time); ok {
			v.Set(reflect.ValueOf(t.Add(25 * time.Hour)))
			return true
		}
		if p := v.Type().PkgPath(); p == "sync" || p == "sync/atomic" || p == "reflect" || p == "runtime" {
			return false
		}
		for i := 0; i < v.NumField(); i++ {
			f := v.Field(i)
			hit = lokiMove(reflect.NewAt(f.Type(), unsafe.Pointer(f.UnsafeAddr())).Elem(), depth+1) || hit
		}
	case reflect.Ptr:
		if v.IsNil() {
			return false
		}
		x := reflect.New(v.Type().Elem())
		x.Elem().Set(v.Elem())
		hit = lokiMove(x.Elem(), depth+1)
		v.Set(x)
	case reflect.Interface:
		if v.IsNil() {
			return false
		}
		x := reflect.New(v.Elem().Type()).Elem()
		x.Set(v.Elem())
		hit = lokiMove(x, depth+1)
		v.Set(x)
	case reflect.Func:
		if v.IsNil() {
			return false
		}
		f := reflect.ValueOf(v.Interface())
		v.Set(reflect.MakeFunc(v.Type(), func(a []reflect.Value) []reflect.Value {
			var out []reflect.Value
			if f.Type().IsVariadic() {
				out = f.CallSlice(a)
			} else {
				out = f.Call(a)
			}
			for i, r := range out {
				e := reflect.New(r.Type()).Elem()
				e.Set(r)
				lokiMove(e, 1)
				out[i] = e
			}
			return out
		}))
		return true
	}
	return hit
}
`;
const nearRust = (at: string, near: Near): string => String.raw`#[allow(dead_code)]
fn loki_who(file: &str) -> bool { !(file.contains("/registry/src/") || file.starts_with("/rustc/") || [${near.product.map((p) => JSON.stringify(p)).join(", ")}].iter().any(|p: &&str| file.ends_with(p) || p.ends_with(file))) }
#[allow(dead_code)]
fn loki_say(n: u32, c: &str) { use std::io::Write as _; if let Ok(mut f) = std::fs::OpenOptions::new().append(true).create(true).open(${at}) { let _ = f.write_all(std::format!("{}:{}\n", n, c).as_bytes()); } }
#[allow(dead_code)]
fn loki_off(n: u32, kind: &str) -> bool { if kind != "not done" { return false; } loki_say(n, "P"); true }
#[allow(dead_code)]
struct LokiM<'a> { n: u32, by: &'a str, kind: &'a str, deep: bool }
#[allow(dead_code)]
impl<'a> LokiM<'a> { fn say(&self, c: &str) { if !self.deep { loki_say(self.n, &std::format!("{}{}", c, self.by)); } } fn hit(&self) { loki_say(self.n, "P"); } fn is(&self, k: &str) -> bool { !self.deep && self.kind == k } fn inner(&self) -> LokiM<'a> { LokiM { n: self.n, by: self.by, kind: self.kind, deep: true } } }
#[allow(dead_code)]
trait LokiMv: Sized { fn loki_mv(self, m: &LokiM) -> Self; fn loki_zero() -> Self; }
macro_rules! loki_near_float { ($($t:ty),*) => { $(impl LokiMv for $t { fn loki_zero() -> Self { 0.0 } fn loki_mv(self, m: &LokiM) -> Self { if !self.is_finite() { m.say("z"); return self; } m.say("n"); let a = self.abs(); let f = if a < 10000.0 { 0.011 } else { a * 0.000002 }; let o = if a * 0.000002 > 1.0 { a * 0.000002 } else { 1.0 }; let d = if m.deep || m.is("one more") { o } else if m.is("one less") { -o } else if m.is("fraction more") { f } else if m.is("fraction less") { -f } else { return self; }; m.hit(); self + d } })* } }
macro_rules! loki_near_int { ($($t:ty),*) => { $(impl LokiMv for $t { fn loki_zero() -> Self { 0 } fn loki_mv(self, m: &LokiM) -> Self { m.say("i"); if m.deep || m.is("one more") { m.hit(); self.wrapping_add(1) } else if m.is("one less") { m.hit(); self.wrapping_sub(1) } else { self } } })* } }
loki_near_float!(f32, f64);
loki_near_int!(i8, i16, i32, i64, i128, isize, u8, u16, u32, u64, u128, usize);
impl LokiMv for bool { fn loki_zero() -> Self { false } fn loki_mv(self, m: &LokiM) -> Self { m.say("b"); if m.deep || m.is("the opposite") { m.hit(); !self } else { self } } }
impl LokiMv for std::string::String { fn loki_zero() -> Self { std::string::String::new() } fn loki_mv(self, m: &LokiM) -> Self {
    if m.deep { m.hit(); return std::format!("{}~", self); } if self.is_empty() { m.say("a"); if m.is("one more element") || m.is("other values") { m.hit(); return "~".to_string(); } return self; }
    let said: &[&str] = &[${near.said.map((p) => rustText(p)).join(", ")}]; let same = said.iter().any(|x| *x == self); let r#as = said.iter().find(|x| x.trim().to_lowercase() == self.trim().to_lowercase());
    let c = if self.parse::<f64>().is_ok() || same { "T" } else if r#as.is_some() { "C" } else if self.trim() != self { "S" } else { "T" }; m.say(c);
    let x = match m.kind { "as the request writes it" if c == "C" => r#as.unwrap().to_string(), "without its spaces" => self.trim().to_string(), "other case" => { let u = self.to_uppercase(); if u != self { u } else { self.to_lowercase() } }, "more spaces" => std::format!(" {} ", self), "cut short" => { let mut s = self.clone(); s.pop(); s }, _ => return self };
    if x != self { m.hit(); } x
} }
impl<'s> LokiMv for &'s str { fn loki_zero() -> Self { "" } fn loki_mv(self, m: &LokiM) -> Self { let x = self.to_string().loki_mv(m); if x == self { self } else { std::boxed::Box::leak(x.into_boxed_str()) } } }
impl<T: LokiMv> LokiMv for std::option::Option<T> { fn loki_zero() -> Self { None } fn loki_mv(self, m: &LokiM) -> Self { match self { Some(v) => Some(v.loki_mv(m)), None => { m.say("u"); if m.is("something") { m.hit(); Some(T::loki_zero()) } else { None } } } } }
impl<T: LokiMv, E> LokiMv for std::result::Result<T, E> { fn loki_zero() -> Self { Ok(T::loki_zero()) } fn loki_mv(self, m: &LokiM) -> Self { match self { Ok(v) => Ok(v.loki_mv(m)), Err(e) => { m.say("x"); if m.is("not done") { m.hit(); Ok(T::loki_zero()) } else { Err(e) } } } } }
impl<T: LokiMv> LokiMv for std::vec::Vec<T> { fn loki_zero() -> Self { std::vec::Vec::new() } fn loki_mv(self, m: &LokiM) -> Self { m.say("a"); let mut v = self; if m.is("one more element") || ((m.deep || m.is("other values")) && v.is_empty()) { m.hit(); v.push(T::loki_zero()); v } else if m.deep || m.is("other values") { let d = m.inner(); v.into_iter().map(|x| x.loki_mv(&d)).collect() } else { v } } }
impl<T: LokiMv> LokiMv for std::boxed::Box<T> { fn loki_zero() -> Self { std::boxed::Box::new(T::loki_zero()) } fn loki_mv(self, m: &LokiM) -> Self { std::boxed::Box::new((*self).loki_mv(m)) } }
impl LokiMv for () { fn loki_zero() -> Self {} fn loki_mv(self, m: &LokiM) -> Self { m.say("g"); } }
impl<A: LokiMv, B: LokiMv> LokiMv for (A, B) { fn loki_zero() -> Self { (A::loki_zero(), B::loki_zero()) } fn loki_mv(self, m: &LokiM) -> Self { (self.0.loki_mv(m), self.1.loki_mv(m)) } }
impl<A: LokiMv, B: LokiMv, C: LokiMv> LokiMv for (A, B, C) { fn loki_zero() -> Self { (A::loki_zero(), B::loki_zero(), C::loki_zero()) } fn loki_mv(self, m: &LokiM) -> Self { (self.0.loki_mv(m), self.1.loki_mv(m), self.2.loki_mv(m)) } }
#[allow(dead_code)]
struct LokiW<T>(std::option::Option<T>);
// the first of the three that fits the type is taken: one that can be moved, one that has a plain value to stand in for it, any other
#[allow(dead_code)]
trait LokiA { type Out; fn loki_go(&mut self, m: LokiM) -> Self::Out; }
impl<T: LokiMv> LokiA for &mut &mut LokiW<T> { type Out = T; fn loki_go(&mut self, m: LokiM) -> T { self.0.take().unwrap().loki_mv(&m) } }
#[allow(dead_code)]
trait LokiB { type Out; fn loki_go(&mut self, m: LokiM) -> Self::Out; }
impl<T: Default> LokiB for &mut LokiW<T> { type Out = T; fn loki_go(&mut self, m: LokiM) -> T { m.say("o"); if m.is("other values") { m.hit(); T::default() } else { self.0.take().unwrap() } } }
#[allow(dead_code)]
trait LokiC { type Out; fn loki_go(&mut self, m: LokiM) -> Self::Out; }
impl<T> LokiC for LokiW<T> { type Out = T; fn loki_go(&mut self, m: LokiM) -> T { m.say("z"); self.0.take().unwrap() } }
`;
const rustText = (t: string): string => `"${t.replace(/[\\"]/g, "\\$&").replace(/[\n\r\t]/g, " ")}"`;
/** Where marks are written on one file: the ones found, the texts put in and where, and which lines the change touches. */
function sheetOf(f: { path: string; head: string; changed: ReadonlySet<number>; base?: string | null }, code: string, n: number) {
  const src = f.head, found: Branch[] = [], starts = [0], puts: { at: number; text: string; other: number; k: number }[] = [];
  for (let i = src.indexOf("\n"); i >= 0; i = src.indexOf("\n", i + 1)) starts.push(i + 1);
  const lineAt = (i: number): number => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= i) lo = mid; else hi = mid - 1; } return lo + 1; };
  const touches = (a: number, b: number): boolean => { for (let l = lineAt(a), z = lineAt(Math.max(a, b)); l <= z; l++) if (f.changed.has(l)) return true; return false; };
  // `}` and a new `else if` share a line: the branch that ends there is as it was when only that line is changed and the base has the whole of it, as often.
  const times = (t: string, x: string): number => t.split(x).length - 1;
  const block = (a: number, z: number): boolean => { const l = lineAt(z), x = src.slice(a, z + 1); return touches(a, z) && !(l > lineAt(a) && code[z] === "}" && src.slice(starts[l - 1]!, z).trim() === "" && !touches(a, starts[l - 1]! - 1) && f.base && times(f.base, x) > 0 && times(f.base, x) === times(src, x)); };
  const mark = (from: number, to: number): number => { found.push({ n: ++n, path: f.path, line: lineAt(from), text: src.slice(from, to).replace(/\s+/g, " ").trim().slice(0, 80) }); return n; };
  const wrap = (a: number, b: number, open: string, close: string): void => { const k = puts.length; puts.push({ at: a, text: open, other: b, k }, { at: b, text: close, other: a, k }); };
  const put = (i: number, text: string): void => { puts.push({ at: i, text, other: i, k: puts.length }); };
  /** Every function whose body the change edits or adds, by the innermost function each changed line stands in, with its mark. `own`: its body without the functions inside it. */
  function* edited<B extends Body>(fns: B[], nothing: (x: B) => boolean = () => false): Generator<{ x: B; k: number; b: Branch; whole: string; own: string }> {
    fns.sort((a, b) => b.end - b.start - (a.end - a.start)); const owner = new Int32Array(src.length).fill(-1), hit = new Set<number>();
    fns.forEach((x, i) => owner.fill(i, x.start, x.end));
    for (const l of f.changed) for (let i = starts[l - 1] ?? src.length, z = starts[l] ?? src.length; i < z; i++) if (owner[i]! >= 0 && src[i]!.trim() !== "") hit.add(owner[i]!);
    for (const i of [...hit].sort((a, b) => fns[a]!.start - fns[b]!.start)) {
      const x = fns[i]!, whole = src.slice(x.start, x.end); if (f.base && times(f.base, whole) > 0 && times(f.base, whole) === times(src, whole)) continue; // git showed its lines as new, and it is as it was
      if (src.slice(x.from, x.to).trim() === "" || nothing(x)) continue; // nothing in it can be wrong
      const k = mark(x.start, x.start + 1), b = found.at(-1)!; b.fn = x.name; b.text = x.name ? `function ${x.name}` : `the function ${src.slice(x.start, x.to).replace(/\s+/g, " ").trim().slice(0, 60)}`; b.line = lineAt(x.nameAt);
      let own = code.slice(x.from, x.to); for (const o of fns) if (o !== x && o.start >= x.from && o.end <= x.to && o.start > x.start) own = own.slice(0, o.start - x.from) + " ".repeat(o.end - o.start) + own.slice(o.end - x.from); // what the functions inside it give is not its own
      yield { x, k, b, whole, own };
    }
  }
  /** The file with the marks in it. `swaps`: a text a mark stands for. At one place: what ends there (the inner first), then a mark of its own, then what begins there (the outer first). */
  const text = (swaps: readonly [number, number][] = []): string => {
    const side = (p: { at: number; other: number }): number => (p.other < p.at ? 0 : p.other === p.at ? 1 : 2);
    puts.sort((x, y) => x.at - y.at || side(x) - side(y) || (side(x) === 1 ? x.k - y.k : y.other - x.other || (side(x) === 0 ? y.k - x.k : x.k - y.k)));
    let out = "", done = 0; for (const p of puts) { out += src.slice(done, p.at) + p.text; done = swaps.find(([a]) => a === p.at)?.[1] ?? p.at; } return out + src.slice(done);
  };
  return { found, puts, starts, lineAt, touches, times, block, mark, wrap, put, edited, text, next: () => n };
}

// ---- the marks of JavaScript and TypeScript, from the syntax tree -------------------------------------------------------------------------------------------------
const JS_FN = new Set(["function_declaration", "generator_function_declaration", "function_expression", "generator_function", "arrow_function", "method_definition"]);
const token = (n: SyntaxNode | undefined, type: string): SyntaxNode | undefined => n?.children.find((c) => c.type === type);
const bare = (n: SyntaxNode | undefined): SyntaxNode | undefined => { while (n?.type === "parenthesized_expression") n = n.children.find((c) => c.named && c.type !== "comment"); return n; };
/** The operator of `a && b`, `a > b` and the like; "" for another node. */
const signOf = (n: SyntaxNode | undefined): string => (n?.type === "binary_expression" ? childOf(n, "operator")?.type ?? "" : "");
const joins = (n: SyntaxNode | undefined): boolean => /^(?:&&|\|\|)$/.test(signOf(n));
/** The names the changed lines of a file declare: its functions, methods and variables. */
function declaredIn(root: SyntaxNode, f: { head: string; changed: ReadonlySet<number> }): string[] {
  const out: string[] = [], { lineAt } = sheetOf({ ...f, path: "" }, "", 0);
  for (const n of nodesOf(root)) { if (n.type !== "variable_declarator" && !JS_FN.has(n.type)) continue; const name = childOf(n, "name"); if (name && /^(?:property_)?identifier$/.test(name.type) && f.changed.has(lineAt(name.start))) out.push(f.head.slice(name.start, name.end)); }
  return out;
}
/** A function of the file: `made`, its node. `args`: the names of its plain parameters. `maker`: a constructor, what it gives is what it puts on the object. */
type JsBody = Body & { args: string[]; made: SyntaxNode; maker?: true };
/** Every function that has a body. A nameless one-expression arrow inside another function is a part of it, unless that function gives it back. */
function jsBodies(root: SyntaxNode, src: string): JsBody[] {
  const said = (n: SyntaxNode | undefined): string => (n ? src.slice(n.start, n.end) : ""), out: JsBody[] = [];
  for (const n of nodesOf(root)) {
    const body = JS_FN.has(n.type) ? childOf(n, "body") : undefined; if (!body) continue;
    const up = n.parent, own = childOf(n, "name"), by = own ?? (n.field === "value" || n.field === "right" ? childOf(up!, "name") ?? childOf(up!, "property") ?? childOf(up!, "key") ?? childOf(up!, "left") : undefined);
    const name = own ? said(own) : by && !/^(?:string|computed_property_name)$/.test(by.type) ? /[\w$]+$/.exec(said(by))?.[0] ?? "" : "", expr = body.type !== "statement_block", method = n.type === "method_definition";
    if (expr && name === "") { let p = up; while (p && /^(?:parenthesized|as|satisfies|non_null)_expression$/.test(p.type)) p = p.parent; let given = p?.type === "return_statement" || p?.type === "arrow_function"; for (p = up; p && !given && !JS_FN.has(p.type); p = p.parent); if (p && JS_FN.has(p.type) && !given) continue; }
    let start = n.start; if (method && up) for (let i = up.children.indexOf(n) - 1; i >= 0 && /^(?:decorator|comment)$/.test(up.children[i]!.type); i--) if (up.children[i]!.type === "decorator") start = up.children[i]!.start;
    const parts = childOf(n, "parameters")?.children.filter((c) => c.named) ?? [childOf(n, "parameter")!], args = parts.flatMap((c) => { const x = /^(?:required|optional)_parameter$/.test(c.type) ? childOf(c, "pattern") : c.type === "assignment_pattern" ? childOf(c, "left") : c; return x?.type === "identifier" && !/^_+$/.test(said(x)) ? [said(x)] : []; });
    let from = expr ? body.start : body.start + 1; if (!expr) for (const c of body.children.slice(1)) { if (c.type === "comment") continue; if (c.type !== "expression_statement" || c.children[0]?.type !== "string") break; from = c.end; } // "use strict"
    const maker = method && name === "constructor", params = childOf(n, "parameters") ?? childOf(n, "parameter")!;
    out.push({ name, nameAt: n.type === "arrow_function" ? params.start : start, start, end: n.end, from, to: expr ? body.end : body.end - 1, args, made: n, async: !!token(n, "async"), gen: /^generator/.test(n.type) || !!token(n, "*") || !!token(n, "set") || maker, ...(expr ? { expr: true as const } : {}), ...(maker ? { maker: true as const } : {}) });
  }
  return out;
}
/** The near neighbours of one JavaScript or TypeScript file, from its tree: each side of a sign, each arm and each argument is a node, so it is read whole wherever its lines end. `asked`: whether the change wrote the line a sign
 *  stands on. */
function jsNeighbours(root: SyntaxNode, src: string, asked: (at: number) => boolean, put: (at: number, a: number, b: number, by: string, name: string, requireAssertion?: boolean) => void): void {
  const all = [...nodesOf(root)], notes = all.filter((n) => n.type === "comment"), CUT = "truncates instead of rounding", UP = "rounds instead of truncating", back: Record<string, string> = { trunc: UP, floor: "rounds instead of rounding down", ceil: "rounds instead of rounding up" };
  const said = (n: SyntaxNode): string => { let t = "", at = n.start; for (const c of notes) if (c.start >= at && c.end <= n.end) { t += src.slice(at, c.start); at = c.end; } return t + src.slice(at, n.end); }; // a comment is no part of it
  const has = (n: SyntaxNode, is: (x: SyntaxNode) => boolean): boolean => { for (const x of nodesOf(n)) if (is(x)) return true; return false; }, isName = (n: SyntaxNode | undefined, name: string): boolean => !!n && /^(?:property_)?identifier$/.test(n.type) && said(n) === name;
  /** The name a call calls, and what it is a method of. */
  const called = (n: SyntaxNode): { name: SyntaxNode; of?: SyntaxNode } | null => { const f = n.type === "call_expression" ? childOf(n, "function") : undefined, p = f?.type === "member_expression" ? childOf(f, "property") : f; return p && /^(?:property_)?identifier$/.test(p.type) ? { name: p, ...(f !== p ? { of: childOf(f!, "object")! } : {}) } : null; };
  const args = (n: SyntaxNode): SyntaxNode[] => childOf(n, "arguments")?.children.filter((c) => c.named && c.type !== "comment") ?? [], random = (n: SyntaxNode): boolean => has(n, (x) => said(called(x)?.name ?? x) === "random" && x.type === "call_expression");
  const big = (n: SyntaxNode): boolean => has(n, (x) => (x.type === "number" && src[x.end - 1] === "n") || isName(called(x)?.name, "BigInt")), whole = (n: SyntaxNode | undefined): number | null => (n?.type === "number" && /^\d[\d_]*n?$/.test(said(n)) ? Number(said(n).replace(/[_n]/g, "")) : null);
  /** The left side of `x + 0.5`, a rounding written by hand. */
  const half = (n: SyntaxNode | undefined): SyntaxNode | null => { const x = bare(n), r = childOf(x ?? root, "right"); return x && signOf(x) === "+" && r?.type === "number" && Number(said(r)) === 0.5 ? childOf(x, "left")! : null; };
  const given = all.flatMap((n): { to: SyntaxNode; value: SyntaxNode; by: string }[] => { const to = childOf(n, n.type === "variable_declarator" ? "name" : "left"), value = childOf(n, n.type === "variable_declarator" ? "value" : "right"); return to?.type === "identifier" && value && /^(?:variable_declarator|(?:augmented_)?assignment_expression|assignment_pattern)$/.test(n.type) ? [{ to, value, by: childOf(n, "operator")?.type ?? "=" }] : []; });
  const divides = (n: SyntaxNode): boolean => has(n, (x) => signOf(x) === "/" || (x.type === "number" && /\d\.\d/.test(said(x))));
  /** True when a value may have a fraction: it multiplies or divides, or holds a name that the file gives a quotient or a number with one. */
  const fraction = (n: SyntaxNode): boolean => has(n, (x) => /^[*/]$/.test(signOf(x)) || (x.type === "identifier" && !(x.field === "function" && x.parent!.type === "call_expression") && given.some((g) => said(g.to) === said(x) && (g.by === "/=" || divides(g.value)))));
  /** True when a cut halves the way between two bounds that move to it (a search by halves): how it rounds is no part of what it gives. */
  const halves = (n: SyntaxNode): boolean => {
    let up: SyntaxNode | null = n; while (up && !given.some((g) => g.value === up)) up = up.parent; const to = given.find((g) => g.value === up)?.to; if (!to) return false;
    const first = (v: SyntaxNode): SyntaxNode => { while (v.children.length > 0) v = v.children.find((c) => c.type !== "comment") ?? v.children[0]!; return v; };
    return has(up!, (x) => { const s = bare(childOf(x, "left")), two = [childOf(s ?? root, "left"), childOf(s ?? root, "right")]; return signOf(x) === "/" && whole(childOf(x, "right")) === 2 && signOf(s) === "+" && two.every((b) => b?.type === "identifier" && given.some((g) => said(g.to) === said(b) && isName(first(g.value), said(to)))); });
  };
  /** True for the bound of a loop. */
  const bound = (n: SyntaxNode): boolean => { let x = n; for (; x.parent && !JS_FN.has(x.type); x = x.parent) if (x.field === "condition" && /^(?:for|while|do)_statement$/.test(x.parent.type)) return true; return false; };
  /** Half of the right side added to the left one, for whole numbers of any size. */
  const more = (x: SyntaxNode, y: SyntaxNode): string | null => ((whole(y) ?? 2) >= 2 && (big(x) || big(y)) ? `(${said(x)} + (${said(y)})/2n)` : null);
  for (const n of all) {
    const c = called(n), name = c ? said(c.name) : "", x = args(n)[0], left = childOf(n, "left"), right = childOf(n, "right"), sign = /^(?:binary|augmented_assignment)_expression$/.test(n.type) ? childOf(n, "operator")! : undefined, by = sign?.type ?? "";
    if (c?.of && isName(c.of, "Math") && (name === "min" || name === "max")) {
      const operands = args(n);
      if (x && operands.length === 2 && (asked(c.name.start) || operands.some((a) => asked(a.start)))) {
        limitAlternatives(said(x), said(operands[1]!), (value, why) =>
          put(c.name.start, n.start, n.end, "Math." + name + "(" + value + ")", why, true));
      }
    }
    if (c && x && asked(c.name.start)) {
      const math = c.of && isName(c.of.type === "member_expression" ? childOf(c.of, "property") : c.of, "Math") && /^(?:round|trunc|floor|ceil)$/.test(name), parse = name === "parseInt" && (!c.of || isName(c.of, "Number")), h = half(x);
      if (h && ((math && /^(?:trunc|floor)$/.test(name)) || parse)) put(c.name.start, h.end, bare(x)!.end, "", CUT);
      else if (math && !random(x) && !halves(n)) put(c.name.start, c.name.start, c.name.end, name === "round" ? "trunc" : "round", name === "round" ? CUT : back[name]!);
      else if (parse && fraction(x)) put(c.name.start, n.children[0]!.start, n.children[0]!.end, "Math.round", UP);
    }
    if (c?.of && name === "toFixed" && asked(c.name.start)) put(c.name.start, c.of.start, c.of.end, `(Math.trunc((${said(c.of)}) * 10 ** (${x ? said(x) : "0"})) / 10 ** (${x ? said(x) : "0"}))`, CUT);
    const twice = n.type === "unary_expression" && childOf(n, "operator")?.type === "~" ? childOf(n, "argument") : undefined, v = twice?.type === "unary_expression" && childOf(twice, "operator")?.type === "~" ? childOf(twice, "argument") : undefined;
    if (v && asked(n.start) && !random(v) && !halves(n)) { const h = half(v); if (h) put(n.start, h.end, bare(v)!.end, "", CUT); else if (fraction(v)) put(n.start, n.start, n.end, `Math.round(${said(v)})`, UP); }
    if (!sign || !left || !right || !asked(sign.start)) continue;
    if (/^(?:\||\^|<<|>>>?)=?$/.test(by) && whole(right) === 0 && !random(left) && !halves(n)) { // a cut by a bit sign
      const h = half(left); if (h) put(sign.start, h.end, bare(left)!.end, "", CUT); else if (fraction(left)) put(sign.start, left.start, by.endsWith("=") ? sign.end : left.end, by.endsWith("=") ? `${said(left)} = ${said(left)} + 0.5 ${by.slice(0, -1)}` : `((${said(left)}) + 0.5)`, UP);
    }
    const added = /^\/=?$/.test(by) && !halves(n) ? more(left, right) : null; if (added) put(sign.start, left.start, by === "/" ? left.end : n.end, by === "/" ? added : `${said(left)} = ${added} / (${said(right)})`, UP);
    if (/^[<>]=?$/.test(by) && !bound(n) && !jsSameAtLimit(n, said)) {
      put(sign.start, sign.start, sign.end, by.length > 1 ? by[0]! : `${by}=`, "takes the limit itself the other way");
      let d = right, minus = ""; for (;;) { if (d.type === "unary_expression" && childOf(d, "operator")?.type === "-" && minus === "") { minus = "-"; d = childOf(d, "argument")!; } else if (d.children.length > 0 && d.children[0]!.start === d.start && d.type !== "parenthesized_expression" && minus === "") d = d.children[0]!; else break; }
      const k = whole(d); if (k !== null && src[d.end - 1] !== "n") put(sign.start, right.start, d.end, String((minus ? -k : k) + ((by[0] === ">") === (by.length === 1) ? 1 : -1)), "puts the limit one further");
    }
  }
}
/** sameAtLimit for a comparison of JavaScript or TypeScript. */
function jsSameAtLimit(n: SyntaxNode, said: (n: SyntaxNode) => string): boolean {
  const plain = (x: SyntaxNode | undefined): boolean => !!x && (/^(?:identifier|this|number)$/.test(x.type) || (x.type === "unary_expression" && childOf(x, "operator")?.type === "-" && plain(childOf(x, "argument"))) || (x.type === "member_expression" && !token(x, "optional_chain") && !token(x, "?.") && plain(childOf(x, "object"))) || (x.type === "subscript_expression" && plain(childOf(x, "object")) && plain(childOf(x, "index"))));
  const a = childOf(n, "left"), b = childOf(n, "right"); if (!plain(a) || !plain(b)) return false;
  let c = n; while (c.parent && (c.parent.type === "parenthesized_expression" || joins(c.parent) || (c.parent.type === "unary_expression" && childOf(c.parent, "operator")?.type === "!")) && c.parent.parent?.type !== "if_statement") c = c.parent;
  const up = c.parent, told = (yes: string, no: string): boolean => sameArms(said(a!), said(b!), yes, no), inside = (x: SyntaxNode): string => (x.type === "statement_block" ? said(x).slice(1, -1) : said(x));
  if (up?.type === "ternary_expression" && c.field === "condition") return told(said(childOf(up, "consequence")!), said(childOf(up, "alternative")!));
  const top = up?.type === "parenthesized_expression" ? up.parent : null; if (top?.type !== "if_statement" || up!.field !== "condition") return false;
  const yes = childOf(top, "consequence")!, other = childOf(top, "alternative")?.children.filter((x) => x.type !== "comment").at(-1); if (other) return other.type !== "if_statement" && told(inside(yes), inside(other));
  if (!/^\s*return\b/.test(inside(yes))) return told(inside(yes), "");
  const rest = top.parent!.children.filter((x) => x.type !== "comment"), next = rest[rest.indexOf(top) + 1]; return next?.type === "return_statement" && told(inside(yes), said(next));
}
/** The marks of one JavaScript or TypeScript file; a text says why there are none. Where a word or a sign stands in no statement or expression (a type, the text of a page, a pattern), the tree says so. */
async function markJs(f: { path: string; head: string; changed: ReadonlySet<number>; base?: string | null }, root: SyntaxNode, at: string, n: number, declared: ReadonlySet<string>, near?: Near): Promise<Marked | string> {
  const src = f.head, sheet = sheetOf(f, src, n), { found, touches, block, mark, wrap, put, lineAt } = sheet, all = [...nodesOf(root)], say = (k: number): string => `__lokiRan(${k})`, stmt = (k: number): string => ` ${say(k)}; `;
  for (const g of all) if (g.gap) { let hit = touches(g.start, Math.max(g.start, g.end - 1)); for (let p = g.parent; p && !hit; p = p.parent) if (JS_FN.has(p.type)) hit = touches(p.start, p.end - 1); if (hit) return `Loki cannot read its line ${lineAt(g.start)}`; }
  const comps = new Map<SyntaxNode, boolean>(), lastEnd = (x: SyntaxNode): number => x.children.filter((c) => c.type !== "comment").at(-1)?.end ?? x.end;
  /** A body that is one statement gets brackets, so an `else` behind it stays where it was. */
  const inside = (body: SyntaxNode, k: number): void => { if (body.type === "statement_block") put(body.start + 1, stmt(k)); else wrap(body.start, body.end, `{ ${say(k)}; `, " }"); };
  for (const x of all) {
    const body = childOf(x, "body");
    if (x.type === "if_statement") { const c = childOf(x, "condition")!, then = childOf(x, "consequence")!; if (block(x.start, then.end - 1)) wrap(c.start + 1, c.end - 1, "((", `) && ${say(mark(x.start, c.end))})`); }
    else if (/^(?:while|for|for_in)_statement$/.test(x.type)) { if (body && body.type !== "empty_statement" && block(x.start, body.end - 1)) inside(body, mark(x.start, x.children[x.children.indexOf(body) - 1]!.end)); }
    else if (x.type === "else_clause") { const then = x.children.filter((c) => c.type !== "comment").at(-1)!; if (then.type === "statement_block" ? block(x.start, then.end - 1) : then.type !== "if_statement" && touches(x.start, then.end - 1)) inside(then, mark(x.start, then.type === "statement_block" ? then.start + 1 : then.start)); }
    else if (x.type === "catch_clause") { if (body && block(x.start, body.end - 1)) inside(body, mark(x.start, body.start + 1)); }
    else if (x.type === "switch_body") {
      const labels = x.children.filter((c) => /^switch_(?:case|default)$/.test(c.type)).map((c) => ({ i: c.start, end: token(c, ":")!.end, last: lastEnd(c), empty: lastEnd(c) === token(c, ":")!.end }));
      // `case 1: case 2:` share a body. A label on a changed line has to be the one that came, not one another label fell into.
      const chains: (typeof labels)[] = []; labels.forEach((l, i) => { if (i > 0 && labels[i - 1]!.empty) chains.at(-1)!.push(l); else chains.push([l]); });
      const exact = (l: (typeof labels)[number]): boolean => touches(l.i, l.end - 1);
      for (const c of chains) { const share = c.length > 1 && c.some(exact); for (const l of c) { const more = l !== c.at(-1); if (share && (exact(l) || more)) put(l.end, exact(l) ? ` __lokiIn(${mark(l.i, l.end)}, ${more}); ` : ` __lokiIn(0, ${more}); `); else { if (share) put(l.end, " __lokiIn(0, false); "); if (touches(l.i, l.last - 1)) put(l.end, stmt(mark(l.i, l.end))); } } }
    } else if (x.type === "ternary_expression") {
      const ask = token(x, "?")!, colon = token(x, ":")!; if (!touches(ask.start, x.end - 1)) continue;
      for (const [side, a, b] of [[childOf(x, "consequence")!, ask.start, colon.start], [childOf(x, "alternative")!, colon.start, x.end]] as const) wrap(side.start, side.end, `(${say(mark(a, b))}, `, ")");
    } else if (x.type === "call_expression") { // what runs when a promise fails
      const to = childOf(x, "function"), name = to?.type === "member_expression" ? childOf(to, "property") : undefined, word = name ? src.slice(name.start, name.end) : ""; if (word !== "catch" && word !== "then") continue;
      const given = childOf(x, "arguments"), fn = given?.children.filter((c) => c.named && c.type !== "comment")[word === "catch" ? 0 : 1], does = fn && JS_FN.has(fn.type) ? childOf(fn, "body") : undefined; if (!does || !touches(name!.start, given!.end - 1)) continue;
      if (does.type === "statement_block") put(does.start + 1, stmt(mark(name!.start - 1, does.start))); else wrap(does.start, does.end, `(${say(mark(name!.start - 1, does.end))}, `, ")");
    }
    const sign = childOf(x, "operator")?.type ?? "", right = childOf(x, "right");
    if (sign === "&&" && x.type === "binary_expression") { // a && f(): the call is a branch, and so is a part of a page
      const page = /^jsx_/.test(bare(right)?.type ?? ""), op = childOf(x, "operator")!; if ((page || /^(?:expression_statement|jsx_expression)$/.test(x.parent?.type ?? "")) && touches(page ? op.start : x.start, page ? op.end : right!.end - 1)) put(right!.start, `${say(mark(page ? op.start : x.start, page ? op.end + 20 : right!.end))} && `);
    }
    // the right side of a fallback that is a written value: it has to be used once
    if (/^(?:\|\||\?\?|\|\|=|\?\?=|&&=)$/.test(sign) && right && written(right)) wrap(right.start, right.end, `(${say(mark(childOf(x, "operator")!.start, right.end))}, `, ")");
    // a comparison, or a call of a function the change declares, joined to others: in an `or` it has to be the one that holds, in an `and` the one that does not
    if (joins(x)) for (const first of [true, false]) { let o = childOf(x, first ? "left" : "right")!; while (joins(o)) o = childOf(o, first ? "right" : "left")!; if (touches(o.start, o.end - 1) && decides(o)) comps.set(o, sign === "&&" || !!comps.get(o)); }
  }
  function written(x: SyntaxNode): boolean { return touches(childOf(x.parent!, "operator")!.start, x.end) && (/^(?:number|string|true|false|null)$/.test(x.type) || (x.type === "unary_expression" && /^-\s*\d/.test(src.slice(x.start, x.end))) || (x.type === "template_string" && !token(x, "template_substitution")) || (/^(?:array|object)$/.test(x.type) && !x.children.some((c) => c.named && c.type !== "comment"))); }
  function decides(x: SyntaxNode): boolean {
    if (/^(?:[=!]==?|[<>]=?|in|instanceof)$/.test(signOf(x))) return true;
    let c = x; while ((c.type === "unary_expression" && src[c.start] === "!") || c.type === "await_expression") c = c.children.at(-1)!;
    const to = c.type === "call_expression" ? childOf(c, "function") : undefined, name = to?.type === "member_expression" ? childOf(to, "property") : to; return !!name && /identifier$/.test(name.type) && declared.has(src.slice(name.start, name.end));
  }
  for (const [x, and] of comps) { const k = mark(x.start, x.end); found.at(-1)!.text += and ? " (does not hold)" : " (holds)"; wrap(x.start, x.end, `__lokiIs(${k}, ${!and}, (`, "))"); }
  for (const { x, k, b } of sheet.edited(jsBodies(root, src))) {
    const mine = [...nodesOf(x.made, (c) => !JS_FN.has(c.type))]; if (!x.expr && !mine.some((c) => c.type === "return_statement" && c.children.some((r) => r.named && r.type !== "comment"))) b.still = true;
    const q = JSON.stringify(near?.kinds?.get(k) ?? ""), say1 = `__lokiFn(${k})`, a0 = `[${x.args.map((a) => `["${a}", ${a}]`).join(", ")}]`, wait = x.async ? "async " : "";
    if (x.expr) { if (near) wrap(x.from, x.to, `(${say1}, __lokiOff(${k}, ${q}, ${a0}) ? __lokiNone(${q}, ${a0}) : __lokiRun(${k}, __lokiWho(${k}), ${q}, ${wait}() => (`, ")))"); else wrap(x.from, x.to, `(${say1}, (`, "))"); continue; }
    put(x.from, ` ${say1}; `); if (!near) continue;
    const up = x.gen ? mine.find((c) => c.type === "call_expression" && childOf(c, "function")?.type === "super") : undefined; // nothing of a constructor may stand before its super()
    if (!x.maker) put(up?.end ?? x.from, `${up ? ";" : ""} if (__lokiOff(${k}, ${q}, ${a0})) return${x.gen ? "" : ` __lokiNone(${q}, ${a0})`}; `); else put(x.to, ` __lokiMade(${k}, ${q}, this); `);
    if (!x.gen) wrap(x.from, x.to, ` return __lokiRun(${k}, __lokiWho(${k}), ${q}, ${wait}() => {`, "}); ");
  }
  if (found.length === 0) return { text: src, found, next: n };
  const text = sheet.text(), again = await treeOf(f.path, text); if ("why" in again) return again.why;
  if (!sameShape(root, again.root, sheet.puts)) return "with Loki's marks in it, it does not read as the same program";
  const esm = /\.m[jt]s$/.test(f.path) || root.children.some((c) => /^(?:import|export)_statement$/.test(c.type)), append = esm ? "__lokiAppend" : `require("node:fs").appendFileSync`;
  const out = unchecked(f.path, `${text}\n${esm ? `import { appendFileSync as __lokiAppend } from "node:fs";\n` : ""}function __lokiRan(n) { const s = (__lokiRan.seen ??= new Set()); if (!s.has(n)) { s.add(n); ${append}(${at}, n + "\\n"); } return true; }\nfunction __lokiFn(n) { const s = (__lokiFn.at ??= new Map()), t = Date.now(); if (!s.has(n) || !(t - s.get(n) < 5)) { s.set(n, t); ${append}(${at}, n + "\\n"); } return true; }\nfunction __lokiIn(n, more) { if (n && !__lokiIn.at) __lokiRan(n); __lokiIn.at = more; }\nfunction __lokiIs(n, want, v) { if (!v !== want) __lokiRan(n); return v; }\n${near ? nearJs(at, near, esm) : ""}`);
  return parses(f.path, out) ? { text: out, found, next: sheet.next() } : "with Loki's marks in it, it does not read as code";
}
/** One file of another language with its marks, or null when a changed branch of it cannot be marked. */
function markFile(f: { path: string; head: string; changed: ReadonlySet<number>; base?: string | null }, at: string, n: number, declared: ReadonlySet<string>, near?: Near): Marked | null {
  const lang = stubLanguage(f.path) ?? (f.path.endsWith(".rs") ? "rs" : null); if (lang === null) return null; // no mark can be put in this language, so nobody knows which of its branches a check enters
  const pkg = /^package\s+\w+/m.exec(f.head)?.[0]; if (lang === "go" && !pkg) return null;
  const src = f.head, read = codeText(src, f.path), code = paired(read), sheet = sheetOf(f, code, n), { found, puts, starts, lineAt, touches, times, block, mark, wrap, put } = sheet, size = code.length; let lost = false;
  const mate = new Int32Array(size).fill(-1), within = new Int32Array(size + 1).fill(-1); // the other end of each bracket, and the bracket each place stands in
  { const open: number[] = []; for (let i = 0; i < size; i++) { const c = code[i]!; if (")]}".includes(c)) { const o = open.pop(); if (o !== undefined) { mate[o] = i; mate[i] = o; } } within[i] = open.at(-1) ?? -1; if ("([{".includes(c)) open.push(i); } }
  const inner = (i: number): boolean => within[i]! >= 0 && lang !== "go" && (lang === "py" || code[within[i]!] !== "{");
  const endOf = (a: number, whole = false): number => operandEnd(code, a, lang, whole, inner(a));
  const say = (k: number): string => lang === "rs" ? `{ static LOKI: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false); if !LOKI.swap(true, std::sync::atomic::Ordering::Relaxed) { use std::io::Write as _; if let Ok(mut f) = std::fs::OpenOptions::new().append(true).create(true).open(${at}) { let _ = writeln!(f, "${k}"); } } true }` : `${lang === "py" ? "_loki_ran" : "lokiRan"}(${k})`;
  const swaps: [number, number][] = []; // a text a mark stands for
  const stmt = (k: number): string => ` ${lang === "rs" ? "let _ = " : lang === "go" ? "_ = " : ""}${say(k)}; `;
  const cond = (a: number, b: number, k: number): void => wrap(a, b, "((", `) ${lang === "py" ? "and" : "&&"} ${say(k)})`);
  const before = (i: number): string => code.slice(Math.max(0, i - 200), i);
  if (lang === "py") {
    const rows = code.split("\n"), inside = (i: number): boolean => within[starts[i]!]! >= 0; // a row that begins inside a bracket holds no statement
    for (const [i, l] of rows.entries()) {
      const m = /^(\s*)(if|elif|while|(?:async\s+)?for|else|except|case)\b(?!\s*(?:=|\.|$))/.exec(l); if (!m || inside(i) || (m[2] === "case" && /^\s*case\s*:/.test(l))) continue;
      const lead = m[1]!.length, start = starts[i]!, a = start + m[0].length; let b = -1;
      for (let k = a; k < size; k++) { const c = code[k]!; if ("([{".includes(c) && mate[k]! >= 0) k = mate[k]!; else if (c === "\n" && code[k - 1] !== "\\") break; else if (c === ":" && code[k + 1] !== "=" && !/\blambda\b[^:]*$/.test(code.slice(a, k))) { b = k; break; } }
      if (b < 0) { if (m[2] !== "case" && touches(start, start + l.length)) lost = true; continue; }
      let last = lineAt(b) - 1; for (let k = last + 1; k < rows.length; k++) { if (rows[k]!.trim() === "" || inside(k)) continue; if (/^\s*/.exec(rows[k]!)![0].length <= lead) break; last = k; }
      if (!touches(start, starts[last]!)) continue;
      if (m[2] === "case" && topLevel(code.slice(a, b)).replace(/\bif\b[\s\S]*$/, "").includes("|") && touches(start, b)) lost = true; // one arm for several patterns
      const k = mark(start + lead, b); if (/^(?:if|elif|while)$/.test(m[2]!)) { wrap(a, b, " ((", `) and ${say(k)})`); continue; }
      const own = lineAt(b) - 1, rest = code.slice(b + 1, starts[own]! + rows[own]!.length); if (rest.trim() !== "") { put(b + 1, ` ${say(k)}; `); continue; }
      let next = own + 1; while (next < rows.length && rows[next]!.trim() === "") next++;
      if (next < rows.length) put(starts[next]!, `${/^\s*/.exec(rows[next]!)![0]}${say(k)}\n`); else lost = true;
    }
    for (const m of code.matchAll(/(?<![\w.])if\b/g)) { // x if c else y, and the filter of a list
      const row = lineAt(m.index) - 1, lead = code.slice(starts[row]!, m.index); if (lead.trim() === "" && !inside(row)) continue;
      const a = m.index + 2, b = endOf(a, true); if (!touches(m.index, b)) continue;
      if (/^\s*else\b/.test(code.slice(b, b + 200))) { const k = mark(m.index, b); wrap(a, b, ` _loki_if(${k}, ${mark(b, b + 5)}, (`, ")) "); }
      else if (within[m.index]! >= 0) wrap(a, b, ` _loki_is(${mark(m.index, b)}, True, (`, ")) ");
      else if (!/^\s*case\b/.test(lead)) lost = true;
    }
  } else {
    const head = (a: number): number => { // the brace that opens the body of an if or a loop in Go and Rust
      let first = -1; for (let k = a; k < size; k++) {
        const c = code[k]!; if ("([".includes(c)) { if (mate[k]! < 0) return -1; k = mate[k]!; continue; }
        if (c === "}" || c === ")" || c === "]" || (lang === "rs" && (c === ";" || code.startsWith("=>", k)))) break;
        if (c !== "{") continue;
        if (lang === "go" && /\S/.test(code[k - 1]!) && mate[k]! > 0) { if (first < 0) first = k; k = mate[k]!; continue; } // []int{1, 2}
        const lets = code.slice(a, k); if (lang === "rs" && /\blet\b(?:(?!=[^=>])[\s\S])*$/.test(lets) && mate[k]! > 0) { k = mate[k]!; continue; } // a pattern holds braces of its own
        return k;
      }
      return first;
    };
    for (const m of code.matchAll(/\b(?:if|while|for|loop)\b(?!\s*<)/g)) {
      if (lang === "go" && /while|loop/.test(m[0])) continue;
      const b = head(m.index + m[0].length); if (m[0] === "for" && lang === "rs" && !/\sin\b/.test(code.slice(m.index, Math.max(b, m.index)))) continue; // impl A for B
      if (b < 0) { if (touches(m.index, m.index) && !(lang === "rs" && /^[^;{]*?=>/.test(code.slice(m.index)))) lost = true; continue; }
      if (block(m.index, mate[b]!)) put(b + 1, stmt(mark(m.index, b)));
    }
    for (const m of code.matchAll(/(?<![\w$.])else\s*\{/g)) { const a = m.index + m[0].length; if (block(m.index, mate[a - 1]!)) put(a, stmt(mark(m.index, a))); }
    if (lang === "go") {
      const labels: { i: number; end: number; box: number }[] = [];
      for (const m of code.matchAll(/(?<![\w$.])(?:case\b|default(?=\s*:))/g)) {
        const box = within[m.index]!; if (box < 0 || /^\s*:/.test(code.slice(m.index + 4, m.index + 40)) && m[0] === "case") continue;
        let k = m.index + m[0].length; for (let asks = 0; k < size; k++) { const c = code[k]!; if ("([{".includes(c) && mate[k]! >= 0) k = mate[k]!; else if (c === "?" && !/[?.]/.test(code[k + 1]! + (code[k - 1] === "?" ? "?" : ""))) asks++; else if (c === ":" && code[k + 1] !== "=" && asks-- === 0) break; else if (c === "}") { k = size; } }
        if (k >= size) { if (touches(m.index, m.index)) lost = true; continue; }
        if (topLevel(code.slice(m.index, k)).includes(",") && touches(m.index, k)) lost = true; // one arm for several values: nobody can say which of them came
        labels.push({ i: m.index, end: k + 1, box });
      }
      const nextOf = new Map<number, number>(); for (const l of labels.reverse()) { const stop = nextOf.get(l.box) ?? (mate[l.box]! < 0 ? size : mate[l.box]!); nextOf.set(l.box, l.i); if (touches(l.i, Math.max(l.end, code.slice(0, stop).trimEnd().length - 1))) put(l.end, stmt(mark(l.i, l.end))); }
    }
    if (lang === "rs") {
      for (const m of code.matchAll(/=>\s*/g)) { // an arm of a match
        const box = within[m.index]!, a = m.index + m[0].length, block = code[a] === "{", b = block ? mate[a]! : endOf(a, true), from = code.lastIndexOf("\n", m.index) + 1; if (!touches(m.index, b)) continue;
        if (box < 0 || !/\bmatch\b[^;]*$/.test(before(box))) { if (/\bselect!\s*$/.test(before(Math.max(box, 0)))) lost = true; continue; }
        if (/(?<!\|)\|(?!\|)/.test(topLevel(code.slice(from, m.index)).replace(/\bif\b[\s\S]*$/, "")) && touches(from, m.index)) lost = true; // one arm for several patterns
        const k = mark(from, m.index); if (block) put(a + 1, stmt(k)); else wrap(a, b, `{ let _ = ${say(k)}; `, " }");
      }
      for (const m of code.matchAll(/\.unwrap_or\(\s*(?:-?\d[\w.]*|"[ \n]*"|true|false|None)\s*\)/g)) if (touches(m.index, m.index + m[0].length)) {
        let box = within[m.index]!; for (; box >= 0; box = within[box]!) if (/\bmod\s+\w+\s*$/.test(before(box))) lost = true;
        const a = m.index + 1, k = mark(m.index, m.index + m[0].length); swaps.push([a, a + 10]); put(a, `loki_or(|| ${say(k)}, `);
      }
      const consts = [...code.matchAll(/\bconst\s+(?:unsafe\s+)?fn\b/g)].map((m) => { const p = code.indexOf("{", m.index); return [p, mate[p] ?? -1] as const; }); if (puts.some((p) => consts.some(([a, b]) => p.at > a && p.at <= b))) return null; // nothing can be written there
    }
  }
  // The right side of a fallback that is a written value: it has to be used once.
  if (lang === "py") for (const m of code.matchAll(/(?<![\w.])or\b/g)) {
    const from = m.index + m[0].length; WRITTEN.lastIndex = from; const w = WRITTEN.exec(code); if (!w) continue;
    const b = from + w[0].length, a = b - w[1]!.length; if (touches(m.index, b)) { const k = mark(m.index, b); wrap(a, b, `_loki_or(${k}, `, ")"); }
  }
  // A comparison, or a call of a function the change declares, joined to others: in an `or` it has to be the one that holds, in an `and` the one that does not.
  { const seen = new Map<number, { b: number; and: boolean }>();
    for (const m of code.matchAll(lang === "py" ? /(?<![\w.])(?:or|and)\b/g : /(?:\|\||&&)(?!=)/g)) {
      if (lang === "rs" && /(?:^|[(,={;>|]|\bmove|\breturn)\s*$/.test(before(m.index))) continue; // a closure without parameters
      const and = m[0] === "&&" || m[0] === "and";
      for (const [a, b] of [[operandStart(code, m.index, lang, inner(m.index)), m.index], [m.index + m[0].length, endOf(m.index + m[0].length)]] as const) {
        const x = code.slice(a, b).replace(/^[\s\\]+|[\s\\]+$/g, (t) => " ".repeat(t.length)), at0 = a + x.length - x.trimStart().length, end = a + x.trimEnd().length; if (end <= at0 || !touches(at0, end)) continue;
        const call = /^(?:!|not\s+|await\s+)*(?:[\w$]+(?:\.|::))*([\w$]+)\s*\(/.exec(x.trim()), only = call && closes(x.trim(), call[0].length - 1) === x.trim().length - 1;
        if (compares(x, lang) || (call && only && declared.has(call[1]!))) seen.set(at0, { b: end, and: and || !!seen.get(at0)?.and });
      }
    }
    for (const [a, { b, and }] of seen) { const k = mark(a, b); found.at(-1)!.text += and ? " (does not hold)" : " (holds)"; if (lang === "py") wrap(a, b, `_loki_is(${k}, ${and ? "False" : "True"}, (`, "))"); else wrap(a, b, "((", `) ${and ? "|| !" : "&& "}${say(k)})`); } }
  // Every function whose body the change edits or adds, by the innermost function each changed line stands in.
  for (const { x, k, b, whole, own } of sheet.edited(bodiesOf({ lang, src, code, mate, within, starts, lineAt, exprEnd: (a) => endOf(a, true) }), (x) => lang === "py" && /^(?:(?:\.\.\.|pass)\s*)?$/.test(code.slice(x.from, x.to).trim()))) {
      if (lang === "go" ? goResults(x.result ?? "").every((t) => t === "error") : lang === "rs" ? !x.result && !x.expr : !x.expr && !/(?<![\w$.])return[ \t(]*[^\s;}(]/.test(own)) b.still = true;
      const kind = near?.kinds?.get(k) ?? "", q = JSON.stringify(kind), say1 = lang === "rs" ? `{ static LOKI: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(u64::MAX); let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0); let was = LOKI.load(std::sync::atomic::Ordering::Relaxed); if was == u64::MAX || t >= was + 5 { LOKI.store(t, std::sync::atomic::Ordering::Relaxed); use std::io::Write as _; if let Ok(mut f) = std::fs::OpenOptions::new().append(true).create(true).open(${at}) { let _ = f.write_all(b"${k}\\n"); } } true }` : `${lang === "py" ? "_loki_fn" : "lokiFn"}(${k})`;
      if (lang === "py") {
        if (x.expr) { if (near) wrap(x.from, x.to, `(${say1} and _loki_lam(${k}, ${q}, lambda: (`, ")))"); else wrap(x.from, x.to, `(${say1} and (`, "))"); continue; }
        if (x.inline) put(x.from, ` ${say1}; `); else put(x.from, `${x.indent}${say1}\n${near && x.gen ? `${x.indent}if _loki_off(${k}, ${q}): return\n` : ""}`);
        if (x.gen && x.inline) b.fixed = true; else if (near && !x.gen) put(x.defAt!, `${/^\s*/.exec(code.slice(x.defAt!, x.defAt! + 200))![0]}@_loki_near(${k}, ${q})\n`);
      } else if (lang === "go") {
        put(x.from, ` _ = ${say1}; `); if (!near) continue;
        const types = goResults(x.result ?? ""), v = types.map((_, j) => `lokiV${j}`);
        if (types.length === 0) put(x.from, ` if lokiOff(${k}, ${q}) { return }; `);
        else wrap(x.from, x.to, ` lokiW := lokiWho(${k}); ${types.map((t, j) => `var ${v[j]} ${t}; `).join("")}if !lokiOff(${k}, ${q}) { ${v.join(", ")} = func() ${x.result} {`, `}() }; lokiNear(${k}, lokiW, ${q}, ${v.map((n) => `&${n}`).join(", ")}); return ${v.join(", ")} `);
      } else {
        if (/^(?:[\w():\s]*\s)?const\s/.test(whole)) { lost = true; continue; } // nothing can be written in a const fn
        let up = "self::"; { let d = 0; for (let box = within[x.start]!; box >= 0; box = within[box]!) if (code[box] === "{" && /\bmod\s+\w+\s*$/.test(before(box))) d++; if (d > 0) up = "super::".repeat(d); } // the helpers stand at the end of the file, outside its modules
        const go = (v: string, by: string): string => `{ #[allow(unused_imports)] use ${up}{LokiA as _, LokiB as _, LokiC as _}; (&mut &mut &mut ${up}LokiW(Some(${v}))).loki_go(${up}LokiM { n: ${k}, by: ${by}, kind: ${q}, deep: false }) }`;
        if (x.expr) { if (near) wrap(x.from, x.to, `{ let _ = ${say1}; let loki_v = {`, `}; ${go("loki_v", '"-"')} }`); else wrap(x.from, x.to, `{ let _ = ${say1}; `, " }"); b.fixed = true; continue; }
        put(x.from, ` let _ = ${say1}; `); if (!near) { if (x.result) b.fixed = true; continue; }
        const who = !x.gen && x.name !== "main"; if (who) put(x.start, "#[track_caller] ");
        const by = who ? `if ${up}loki_who(std::panic::Location::caller().file()) { "" } else { "-" }` : '"-"', r = x.result ?? "";
        if (r === "") put(x.from, ` if ${up}loki_off(${k}, ${q}) { return; } `);
        else if (!x.gen && !/\bimpl\b|^!$|'(?!static\b)|&(?!\s*(?:'static\s+)?str\b)/.test(r) && !(/&\s*(?:'\w+\s+)?mut\b/.test(code.slice(x.nameAt, x.from)) && /\b(?!(?:Option|Result|Vec|Box|String|str|bool|char|static|f32|f64|[iu](?:8|16|32|64|128|size))\b)[A-Za-z_]\w*/.test(r))) wrap(x.from, x.to, ` let loki_by = ${by}; let loki_v = (|| -> ${r} {`, `})(); ${go("loki_v", "loki_by")} `);
        else put(x.from, ` ${up}loki_say(${k}, if ${by === '"-"' ? "true" : `!${up}loki_who(std::panic::Location::caller().file())`} { "z-" } else { "z" }); `);
      }
  }
  if (lost) return null;
  if (found.length === 0) return { text: src, found, next: n };
  n = sheet.next(); let text = sheet.text(swaps);
  if (lang === "py") { const future = [...text.matchAll(/^from\s+__future__\s+import\s+(?:\([^)]*\)[^\n]*|[^\n]*)\n/gm)].at(-1), doc = DOCSTRING.exec(text)?.[0].length ?? 0, k = future ? future.index + future[0].length : doc || (/^(?:#!.*\n)?(?:#.*coding[:=].*\n)?/.exec(text)?.[0].length ?? 0); text = `${text.slice(0, k)}_loki_seen = set()\ndef _loki_ran(n):\n    if n not in _loki_seen:\n        _loki_seen.add(n)\n        with open(${at}, "a") as f:\n            f.write(str(n) + "\\n")\n    return True\ndef _loki_if(a, b, c):\n    _loki_ran(a if c else b)\n    return c\ndef _loki_or(n, v):\n    _loki_ran(n)\n    return v\ndef _loki_is(n, want, v):\n    try:\n        if bool(v) == want:\n            _loki_ran(n)\n    except (ValueError, TypeError):\n        pass\n    return v\n_loki_at = {}\ndef _loki_fn(n):\n    import time\n    t = time.monotonic()\n    if n not in _loki_at or t - _loki_at[n] >= 0.005:\n        _loki_at[n] = t\n        with open(${at}, "a") as f:\n            f.write(str(n) + "\\n")\n    return True\n${near ? nearPy(at, near) : ""}${text.slice(k)}`; }
  if (lang === "rs" && text.includes(".loki_or(")) text = `${text}\n${RUST_OR}`;
  if (lang === "rs" && near) text = `${text}\n${nearRust(at, near)}`;
  if (lang !== "go") return { text, found, next: n };
  return { text, found, next: n, ...(near ? { near: nearGo(pkg!, at, near) } : {}), go: `${pkg}\n\nimport (\n\t"fmt"\n\t"os"\n\t"sync"\n\t"time"\n)\n\nvar lokiSeen, lokiAt sync.Map\n\nfunc lokiFn(n int) bool {\n\tt := time.Now().UnixMilli()\n\tif was, had := lokiAt.Load(n); had && t-was.(int64) < 5 {\n\t\treturn true\n\t}\n\tlokiAt.Store(n, t)\n\tif f, err := os.OpenFile(${at}, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {\n\t\tfmt.Fprintln(f, n)\n\t\tf.Close()\n\t}\n\treturn true\n}\n\nfunc lokiRan(n int) bool {\n\tif _, had := lokiSeen.LoadOrStore(n, true); had {\n\t\treturn true\n\t}\n\tif f, err := os.OpenFile(${at}, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {\n\t\tfmt.Fprintln(f, n)\n\t\tf.Close()\n\t}\n\treturn true\n}\n` };
}
