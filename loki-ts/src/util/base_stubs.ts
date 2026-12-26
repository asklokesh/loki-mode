// STUBS OF THE ADDED NAMES (#890). A test that calls a name the change adds fails on the base commit because the name is not there, whatever the test checks.
// To learn whether it checks behavior, the base commit is given a stand-in for each added name: one that exists, can be called, and returns a value that is
// equal to nothing (Go: the zero values of its results). A test that then fails on an assertion asks something of the code; one that passes, or fails for another reason, only shows that a name
// is new. New file: no other module makes stand-ins for code (util/wall_cases.ts writes tests, never code). No I/O.
import { escapeRegex } from "./regex_escape.ts";
import { codeText } from "./check_result.ts";
import { symbolSpans } from "./context_pack.ts";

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
export interface Branch { n: number; path: string; line: number; text: string; /** Set on the mark of a function whose body the change edits or adds: its name, "" for one without a name. */ fn?: string }
/** What a run plants: each value one of these functions gives straight to the check is a little off. `kind` null plants nothing and only writes down which functions give a check a number or a text.
 *  `only`: the marks of the functions to plant (null: all). `product`: the program files of the repository; a value they take is no answer to a check. `said`: the texts the request writes. */
export type NearKind = "fraction more" | "fraction less" | "one more" | "one less" | "as a number" | "other case" | "more spaces" | "cut short" | "without its spaces" | "as the request writes it";
export interface Near { kind: NearKind | null; only: ReadonlySet<number> | null; product: readonly string[]; said: readonly string[] }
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
  if (/^\s*</.test(t) || /=>|\blet\b/.test(t) || (lang === "js" && /[&|^]/.test(t))) return false;
  return /(?<![=<>!-])(?:[=!]==?|[<>]=?)(?![=<>])/.test(t) || (lang === "py" ? /\S\s+(?:not\s+in|in|is)\s/ : lang === "js" ? /\S\s+(?:in|instanceof)\s/ : /$^/).test(t);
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
    if (lang === "js" && ((c === "?" && !"?.".includes(code[k + 1] ?? "") && code[k - 1] !== "?" && !whole) || (c === ":" && !whole))) return k;
    if (lang === "py" && ((c === ":" && code[k + 1] !== "=") || (/[^\w.]/.test(code[k - 1] ?? " ") && (whole ? /^(?:else|if|for|async)\b/ : /^(?:or|and|if|else|for|async)\b/).test(code.slice(k, k + 6))))) return k;
    if (c === "\n" && !inner && code[k - 1] !== "\\" && code.slice(a, k).trim() !== "" && (lang === "go" || !/^\s*(?:\|\||&&|[.?:+*/%<>=-])/.test(code.slice(k, k + 200))) && !/[-+*/%<>=&|?:.!^]\s*$/.test(code.slice(Math.max(a, k - 40), k))) return k;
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
    const word = /[\w$.]/.test(code[k - 1] ?? " ") ? null : (lang === "py" ? /^(?:or|and|return|if|elif|else|while|in|yield|assert|lambda)\b/ : lang === "js" ? /^(?:return|else|yield|case|throw)\b/ : /^(?:return|if|else|while|in|match|case)\b/).exec(code.slice(k, k + 7));
    if (word && !(word[0] === "in" && !/\bfor\s[^()[\]{}\n]*$/.test(code.slice(Math.max(0, k - 200), k)))) { k += word[0].length - 1; break; }
    if (c === "\n" && !inner && code[k - 1] !== "\\" && code.slice(k, b).trim() !== "" && !/^\s*[.+*/%<>=?&|-]/.test(code.slice(k, k + 200)) && !/[-+*/%<>=.!]\s*$/.test(code.slice(Math.max(0, k - 40), k))) break;
  }
  return k + 1;
}
/** A value written out, standing alone as the right side of a fallback. */
const WRITTEN = /\s*(-?\d[\w.]*|"[ \n]*"|'[ \n]*'|\([ \n]*\)|(?:true|false|null|None|True|False)\b|\[\s*\]|\{\s*\})(?=\s*(?:[,;)\]}:?]|\|\||&&|$)|[ \t]*\n(?!\s*[.+*/%<>=[(-])|\s+(?:as|if|else|or|and|for|satisfies)\b)/y;
const DECLARES = /\b(?:function\s*\*?|def|fn|func(?:\s*\([^)]*\))?|const|let|var)\s+([A-Za-z_$][\w$]*)|^\s*(?:(?:public|private|protected|static|async)\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)[^;(]*\{\s*$/g;
const RUST_OR = `trait LokiOr<T> { fn loki_or(self, ran: fn() -> bool, d: T) -> T; }\nimpl<T> LokiOr<T> for Option<T> { fn loki_or(self, ran: fn() -> bool, d: T) -> T { match self { Some(v) => v, None => { ran(); d } } } }\nimpl<T, E> LokiOr<T> for Result<T, E> { fn loki_or(self, ran: fn() -> bool, d: T) -> T { match self { Ok(v) => v, Err(_) => { ran(); d } } } }\n`;
type Marked = { text: string; found: Branch[]; next: number; go?: string; near?: string };
/** The change's files with a line written to `log` when a branch the change adds or edits is first entered: an if, an else, a case, a match arm, a catch, the body of a loop, a
 *  filter, each side of a ternary, a fallback to a written value, a call behind `&&`, and each comparison that an `or` or an `and` joins to others (it has to decide once).
 *  Every function whose body the change edits or adds has a mark too (Branch.fn), written again each time it is entered, so it can be told which step entered it; a closure in Rust, a lambda in
 *  Python and a nameless one-expression arrow inside another function are part of the function they stand in. `near`: these functions also hand a check a value that is a little off (Near).
 *  `changed`: the changed lines of each file. A mark keeps every value. A lookup in a table is not read. A file in another language, one with a changed branch no mark fits, or
 *  one whose marked text does not read as code, is in `unread`. */
export function markBranches(files: readonly { path: string; head: string; changed: ReadonlySet<number>; base?: string | null }[], log: string, near?: Near): { texts: { path: string; text: string }[]; branches: Branch[]; unread: string[] } {
  const texts: { path: string; text: string }[] = [], branches: Branch[] = [], unread: string[] = [], declared = new Set<string>(); let n = 0;
  for (const f of files) { const L = f.head.split("\n"); for (const l of f.changed) for (const m of (L[l - 1] ?? "").matchAll(DECLARES)) declared.add(m[1] ?? m[2]!); }
  for (const f of files) {
    if (f.changed.size === 0) continue;
    let r: Marked | null = null; try { r = markFile(f, JSON.stringify(log), n, declared, near); } catch { /* not read: the label holds */ }
    if (r === null) { unread.push(f.path); continue; }
    if (r.found.length === 0) continue;
    n = r.next; texts.push({ path: f.path, text: r.text }); branches.push(...r.found);
    const own = f.path.replace(/[^/]+$/, "loki_ran.go"); if (r.go && !texts.some((x) => x.path === own)) texts.push({ path: own, text: r.go });
    const beside = f.path.replace(/[^/]+$/, "loki_near.go"); if (r.near && !texts.some((x) => x.path === beside)) texts.push({ path: beside, text: r.near });
  }
  return { texts, branches, unread };
}
/** `code` with round brackets where `src` has a template text and each value in it: codeText blanks its ends, and an operand has to be read as a whole. */
function templates(src: string, code: string): string {
  const out = [...code.split("")], open: number[] = []; let depth = 0;
  const text = (i: number): number => { for (; i < src.length; i++) { if (src[i] === "\\") i++; else if (src[i] === "`") { out[i] = ")"; return i; } else if (src[i] === "$" && src[i + 1] === "{") { out[i + 1] = "("; open.push(depth); depth = 0; return i + 1; } } return i; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!, kept = code[i] === c;
    if (kept && (c === '"' || c === "'")) { const e = code.indexOf(c, i + 1); if (e > 0) i = e; }
    else if (kept && c === "{") depth++;
    else if (c === "}" && depth === 0 && open.length > 0) { out[i] = ")"; depth = open.pop()!; i = text(i + 1); }
    else if (kept) { if (c === "}") depth--; }
    else if (c === "`") { out[i] = "("; i = text(i + 1); }
    else if (c === "/" && src[i + 1] === "/") { const e = src.indexOf("\n", i); i = e < 0 ? src.length : e; }
    else if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? src.length : e + 1; }
    else if (c === "/") for (let set = false; ++i < src.length && src[i] !== "\n" && (set || src[i] !== "/");) { if (src[i] === "\\") i++; else if (src[i] === "[") set = true; else if (src[i] === "]") set = false; }
  }
  return out.join("");
}
/** A function of a file: `start` to `end` is the whole of it, `from` to `to` what stands in its body. `expr`: the body is one expression. `gen`: what it returns is no value of its own (a
 *  generator, a constructor, a setter). `result`: its result as Go and Rust write it. Python: `defAt`, the line of its `def`, and `indent`, its body's. */
interface Body { name: string; nameAt: number; start: number; end: number; from: number; to: number; expr?: true; gen?: boolean; async?: boolean; result?: string; inline?: boolean; indent?: string; defAt?: number }
/** Every function of a file that has a body, read from the text with its strings and comments blanked. */
function bodiesOf(x: { lang: string; path: string; src: string; code: string; mate: Int32Array; within: Int32Array; starts: number[]; lineAt: (i: number) => number; exprEnd: (a: number) => number }): Body[] {
  const { lang, path, src, code, mate, within, starts, lineAt } = x, out: Body[] = [], size = code.length, skip = (i: number): number => { while (i < size && /\s/.test(code[i]!)) i++; return i; };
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
    return out;
  }
  if (lang === "go" || lang === "rs") {
    const tests = lang === "go" ? [] : [...code.matchAll(/#\[cfg\([^\]]*\btest\b[^\]]*\]\s*(?:pub\s+)?mod\s+\w+\s*\{/g)].map((m) => [m.index, mate[m.index + m[0].length - 1]!] as const);
    for (const m of code.matchAll(lang === "go" ? /\bfunc\b/g : /\bfn\s+(\w+)\s*/g)) {
      let i = lang === "go" ? skip(m.index + 4) : generic(m.index + m[0].length), name = m[1] ?? "", start = m.index;
      if (lang === "go") { const named = /^(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*/.exec(code.slice(i, i + 400)); if (named) { name = named[1]!; i += named[0].length; if (code[i] === "[") i = mate[i]! + 1; } }
      i = skip(i); if (code[i] !== "(" || mate[i]! < 0) continue;
      i = mate[i]! + 1; const at = i; let open = -1;
      for (; i < size; i++) { const c = code[i]!; if (c === "{") { if (lang === "go" && /\b(?:interface|struct)\s*$/.test(code.slice(at, i)) && mate[i]! >= 0) { i = mate[i]!; continue; } open = i; break; } if ("([".includes(c) && mate[i]! >= 0) i = mate[i]!; else if (c === ";" || c === ")" || c === "}" || (lang === "go" && (c === "\n" || c === ","))) break; }
      if (open < 0 || mate[open]! < 0) continue;
      const lead = lang === "rs" ? /(?:(?:pub(?:\s*\([^)]*\))?|const|async|unsafe|default|extern(?:\s*"[^"]*")?)\s+)*$/.exec(code.slice(Math.max(0, m.index - 120), m.index))![0] : ""; start -= lead.length;
      if (tests.some(([a, b]) => start > a && start < b) || (lang === "rs" && /#\[(?:\w+::)?test\b[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*$/.test(code.slice(Math.max(0, start - 200), start)))) continue; // a test in the product's file
      const result = lang === "go" ? code.slice(at, open).trim() : (/^\s*->\s*([\s\S]*?)(?:\bwhere\b[\s\S]*)?$/.exec(code.slice(at, open))?.[1] ?? "").trim();
      out.push({ name, nameAt: m.index, start, end: mate[open]! + 1, from: open + 1, to: mate[open]!, result, gen: /\b(?:async|extern|const)\b/.test(lead) });
    }
    return out;
  }
  const typed = /\.[cm]?tsx?$/.test(path), last = (i: number): string => code.slice(Math.max(0, i - 200), i).trimEnd();
  /** The brace that opens the body after the parameters that end at `i`, past a written result type; -1 for one without a body. */
  const bodyAt = (i: number): number => {
    i = skip(i); if (code[i] === "{") return mate[i]! < 0 ? -1 : i; if (!typed || code[i] !== ":") return -1;
    for (i++; i < size; i++) { const c = code[i]!; if (c === "{") { if (/(?:[:|&<,?]|=>|\b(?:is|extends|keyof|readonly))$/.test(last(i)) && mate[i]! >= 0) { i = mate[i]!; continue; } return mate[i]! < 0 ? -1 : i; } if ("([".includes(c) && mate[i]! >= 0) i = mate[i]!; else if (";)]}".includes(c)) return -1; }
    return -1;
  };
  const block = (name: string, nameAt: number, start: number, open: number, more: Partial<Body>): void => { const words = /^\s*(?:(["'])use [\w ]+\1\s*;?\s*)+/.exec(src.slice(open + 1, open + 200))?.[0].length ?? 0; out.push({ name, nameAt, start, end: mate[open]! + 1, from: open + 1 + words, to: mate[open]!, ...more }); };
  for (const m of code.matchAll(/(?<![\w$.])(async\s+)?function\s*(\*)?\s*([\w$]*)\s*/g)) { const p = skip(generic(m.index + m[0].length)); if (code[p] !== "(" || mate[p]! < 0) continue; const open = bodyAt(mate[p]! + 1); if (open >= 0) block(m[3] || (/([\w$]+)\s*[=:]$/.exec(last(m.index))?.[1] ?? ""), m.index, m.index, open, { async: !!m[1], gen: !!m[2] }); }
  for (const m of code.matchAll(/(?<=^|[{};,\n])([ \t\n]*)((?:(?:public|private|protected|static|override|async|get|set)\s+)*)(\*\s*)?(#?[\w$]+|\[[^\]\n]*\]|"[^"\n]*"|'[^'\n]*')\s*(?=[(<])/g)) {
    if (/^(?:if|for|while|switch|catch|function|return|with|await|typeof|new|throw|else|do|super)$/.test(m[4]!)) continue;
    const p = skip(generic(m.index + m[0].length)), box = within[m.index + m[1]!.length] ?? -1; if (code[p] !== "(" || mate[p]! < 0 || box < 0 || code[box] !== "{") continue;
    const open = bodyAt(mate[p]! + 1); if (open >= 0) block(m[4]!, m.index + m[1]!.length, m.index + m[1]!.length, open, { async: /\basync\b/.test(m[2]!), gen: !!m[3] || m[4] === "constructor" || /\bset\b/.test(m[2]!) });
  }
  const types = new Set<number>();
  for (const m of code.matchAll(/=>/g)) {
    let k = m.index - 1; while (k >= 0 && /\s/.test(code[k]!)) k--; let s = -1;
    if (code[k] === ")") s = mate[k]!; else {
      if (typed) for (let j = k; j >= 0 && j > k - 400; j--) { const c = code[j]!; if (c === ")" && code[skip(j + 1)] === ":" && mate[j]! >= 0) { s = mate[j]!; break; } if (")]}".includes(c) && mate[j]! >= 0) j = mate[j]!; else if (";([{".includes(c) || (c === "=" && code[j + 1] !== ">")) break; }
      if (s < 0) { if (!/[\w$]/.test(code[k] ?? "")) continue; s = k; while (s > 0 && /[\w$]/.test(code[s - 1]!)) s--; }
    }
    if (s < 0) continue;
    let lead = code.slice(Math.max(0, s - 300), s); { const g = /<[^<>()]*(?:<[^<>()]*>[^<>()]*)*>\s*$/.exec(lead); if (g && typed) lead = lead.slice(0, g.index); }
    const isAsync = /(?<![\w$.])async\s*$/.test(lead); if (isAsync) lead = lead.replace(/async\s*$/, ""); lead = lead.trimEnd();
    const start = s - (Math.min(s, 300) - lead.length), box = within[s]!; // where the arrow begins, spaces before it included
    if (typed) {
      const isType = (t: string, at: number): boolean => { // `t`: the text that ends at `at`, where the arrow or the bracket around it begins
        const o = within[Math.max(0, at)] ?? -1, near = o >= 0 ? code.slice(Math.max(o + 1, at - 600), at) : t;
        if (/=>$/.test(t)) return types.has(at - 2);
        if (/(?:^|[^|])\|$|(?:^|[^&])&$|[\w$]<$|\b(?:keyof|extends|new|is|as)$/.test(t) || /\btype\s+[\w$]+\s*(?:<[^=]*>)?\s*=$/.test(t)) return true;
        if (/,$/.test(t)) { const flat = topLevel(near).replace(/=>/g, "__"); if ((flat.match(/[\w$]</g)?.length ?? 0) > (flat.match(/[\w$_\]"']>/g)?.length ?? 0)) return true; }
        if (/[[,]$/.test(t) && o >= 0 && code[o] === "[") { const pre = last(o); return /\breadonly$/.test(pre) || (/(?:[=(,:[?<|&]|=>)$/.test(pre) && isType(pre, code.slice(0, o).trimEnd().length)); }
        if (/:$/.test(t)) { // a property of an object is a value, one of a type is a type, and `c ? a : b` is a value
          if (/\?\s*[^\s:.?,][^,;]*:$/.test(topLevel(near.trimEnd()))) return false; if (o < 0 || code[o] !== "{") return true;
          const pre = last(o); return /\b(?:return|satisfies|default|yield)$/.test(pre) ? false : /(?:[=(,:[?<|&]|=>)$/.test(pre) ? isType(pre, code.slice(0, o).trimEnd().length) : true;
        }
        if (/\($/.test(t) && !/[\w$)\]>]\s*\($/.test(t) && at > 1) { const up = t.slice(0, -1).trimEnd(); return up !== "" && isType(up, at - (t.length - up.length)); }
        return false;
      };
      if (isType(lead, start)) { types.add(m.index); continue; }
    }
    const named = /(?:([\w$]+)\s*(?::[^=;{}]*)?=|([\w$]+)\s*:)$/.exec(lead), name = named?.[1] ?? named?.[2] ?? "", body = m.index + 2 + /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*/.exec(src.slice(m.index + 2, m.index + 4000))![0].length;
    if (code[body] === "{") { if (mate[body]! >= 0) block(name, s, Math.min(start, s), body, { async: isAsync }); continue; }
    let end = x.exprEnd(body); while (typed && code[end] === "," && /[\w$]<[^<>()]*$/.test(topLevel(code.slice(body, end)))) end = x.exprEnd(end + 1); // `as Record<string, number>`
    if (end > body) out.push({ name, nameAt: s, start: Math.min(start, s), end, from: body, to: end, expr: true, async: isAsync });
  }
  // a nameless one-expression arrow inside another function is a part of it
  return out.filter((f) => !(f.expr && f.name === "" && out.some((o) => o !== f && o.start < f.start && o.end >= f.end)));
}
/** The results of a Go or Rust function, when one of them is a number or a text a run can plant; null else. */
function resultTypes(result: string, lang: string): string[] | null {
  const parts = lang === "go" && result.startsWith("(") ? result.slice(1, -1).split(",").map((t) => t.trim()) : [result.trim()]; if (/[([{]/.test(lang === "go" ? result.slice(1) : result)) return null;
  const types = parts.map((t) => t.split(/\s+/).pop()!); if (lang === "go") for (let i = types.length - 2; i >= 0; i--) if (parts.some((t) => /\s/.test(t)) && !/\s/.test(parts[i]!)) types[i] = types[i + 1]!; // (a, b int)
  return types.some((t) => (lang === "go" ? /^(?:float(?:32|64)|u?int(?:8|16|32|64)?|string)$/ : /^(?:f32|f64|[iu](?:8|16|32|64|128|size)|String)$/).test(t)) ? types : null;
}
/** The helpers of a run that plants (Near), in each language: who asked for the value, and the value a little off. A number over 10000 moves by two millionths of itself, so a check as exact as a usual
 *  test library's own "about equal" sees it. The class each writes down: n a number, i a whole number of a typed language, N a text that reads as a number, S one with spaces around it,
 *  C one the request writes in other case or spacing, T any other text. */
const nearJs = (at: string, near: Near, esm: boolean): string => String.raw`function __lokiWho(n) { const c = (__lokiWho.c ??= {}); if ((c[n] = (c[n] ?? 0) + 1) > 20000) return false; const P = ${JSON.stringify(near.product.map((p) => `/${p}:`))}, L = String(new Error().stack ?? "").split("\n").filter((l) => /^\s*at /.test(l)); for (const l of L.slice(2)) { if (/node:internal|\(<anonymous>\)$|\bnative\b/.test(l)) continue; return !l.includes("/node_modules/") && !P.some((p) => l.includes(p)); } return false; }
function __lokiNear(n, direct, kind, v) { if (!direct) return v; if (v instanceof Promise) return v.then((x) => __lokiNear(n, direct, kind, x));
  const said = ${JSON.stringify(near.said)}, plain = (t) => t.trim().toLowerCase(), t = typeof v, text = t === "string" && v !== "", as = text ? said.find((x) => plain(x) === plain(v)) : undefined;
  const c = t === "number" && Number.isFinite(v) ? "n" : t === "bigint" ? "i" : !text ? "" : v.trim() !== "" && Number.isFinite(Number(v)) ? "N" : as !== undefined && as !== v ? "C" : v !== v.trim() ? "S" : "T"; if (c === "") return v;
  const seen = (__lokiNear.seen ??= new Map()), now = Date.now(), key = n + ":" + c; if (!(now - (seen.get(key) ?? 0) < 5)) { seen.set(key, now); ${esm ? "__lokiAppend" : `require("node:fs").appendFileSync`}(${at}, key + "\n"); }
  const m = Math.abs(Number(v)), f = m < 1e4 ? 0.011 : m * 2e-6, o = Math.max(1, m * 2e-6);
  if (c === "n") return kind === "fraction more" ? v + f : kind === "fraction less" ? v - f : kind === "one more" ? v + o : kind === "one less" ? v - o : v;
  if (c === "i") return kind === "one more" ? v + BigInt(Math.ceil(o)) : kind === "one less" ? v - BigInt(Math.ceil(o)) : v;
  return kind === "as a number" && c === "N" ? Number(v) : kind === "as the request writes it" && c === "C" ? as : kind === "without its spaces" ? v.trim() : kind === "other case" ? [...v].map((x) => (x === x.toLowerCase() ? x.toUpperCase() : x.toLowerCase())).join("") : kind === "more spaces" ? " " + v + " " : kind === "cut short" ? v.slice(0, -1) : v; }
`;
const nearPy = (at: string, near: Near): string => String.raw`def _loki_who(n, frame, _c={}):
    import os, sys
    _c[n] = _c.get(n, 0) + 1
    if frame is None or _c[n] > 20000:
        return False
    name = os.path.abspath(frame.f_code.co_filename) if not frame.f_code.co_filename.startswith("<") else frame.f_code.co_filename
    if "site-packages" in name or name.startswith(os.path.dirname(os.path.abspath(os.__file__)) + os.sep) or name.startswith("<frozen"):
        return False
    return not any(name.endswith("/" + p) for p in ${JSON.stringify(near.product)})
def _loki_plant(n, direct, kind, v, _seen={}):
    import math, time
    if not direct or isinstance(v, bool) or not isinstance(v, (int, float, str)) or v == "" or (isinstance(v, float) and not math.isfinite(v)):
        return v
    said = None
    number = None
    if isinstance(v, str):
        said = next((x for x in ${JSON.stringify(near.said)} if x.strip().lower() == v.strip().lower()), None)
        try:
            number = int(v)
        except ValueError:
            try:
                number = float(v)
            except ValueError:
                pass
        c = "N" if number is not None else "C" if said is not None and said != v else "S" if v != v.strip() else "T"
    else:
        c = "n"
    t = time.monotonic()
    if t - _seen.get((n, c), -1.0) >= 0.005:
        _seen[(n, c)] = t
        with open(${at}, "a") as f:
            f.write(str(n) + ":" + c + "\n")
    if c == "n":
        m = abs(v)
        f = 0.011 if m < 10000 else m * 2e-6
        o = max(1, m * 2e-6)
        return v + f if kind == "fraction more" else v - f if kind == "fraction less" else v + o if kind == "one more" else v - o if kind == "one less" else v
    return number if kind == "as a number" and c == "N" else said if kind == "as the request writes it" and c == "C" else v.strip() if kind == "without its spaces" else v.swapcase() if kind == "other case" else " " + v + " " if kind == "more spaces" else v[:-1] if kind == "cut short" else v
def _loki_near(n, kind):
    def around(f):
        import functools, inspect, sys
        if inspect.iscoroutinefunction(f):
            @functools.wraps(f)
            async def later(*a, **k):
                return _loki_plant(n, _loki_who(n, sys._getframe(1)), kind, await f(*a, **k))
            return later
        @functools.wraps(f)
        def now(*a, **k):
            return _loki_plant(n, _loki_who(n, sys._getframe(1)), kind, f(*a, **k))
        return now
    return around
`;
const nearGo = (pkg: string, at: string, near: Near): string => String.raw`${pkg}

import (
	"fmt"
	"math"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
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

func lokiClass(n int, c string) {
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

func lokiNearF(n int, direct bool, kind string, v float64) float64 {
	if !direct || math.IsNaN(v) || math.IsInf(v, 0) {
		return v
	}
	lokiClass(n, "n")
	m := math.Abs(v)
	f, o := 0.011, math.Max(1, m*2e-6)
	if m >= 10000 {
		f = m * 2e-6
	}
	switch kind {
	case "fraction more":
		return v + f
	case "fraction less":
		return v - f
	case "one more":
		return v + o
	case "one less":
		return v - o
	}
	return v
}

func lokiNearI(n int, direct bool, kind string, v int64) int64 {
	if !direct {
		return v
	}
	lokiClass(n, "i")
	switch kind {
	case "one more":
		return v + 1
	case "one less":
		return v - 1
	}
	return v
}

func lokiNearS(n int, direct bool, kind string, v string) string {
	if !direct || v == "" {
		return v
	}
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
	lokiClass(n, c)
	switch kind {
	case "as the request writes it":
		if c == "C" {
			return as
		}
	case "without its spaces":
		return strings.TrimSpace(v)
	case "other case":
		if u := strings.ToUpper(v); u != v {
			return u
		}
		return strings.ToLower(v)
	case "more spaces":
		return " " + v + " "
	case "cut short":
		return v[:len(v)-1]
	}
	return v
}
`;
const nearRust = (at: string, near: Near): string => String.raw`#[allow(dead_code)]
fn loki_who(file: &str) -> bool { !(file.contains("/registry/src/") || file.starts_with("/rustc/") || [${near.product.map((p) => JSON.stringify(p)).join(", ")}].iter().any(|p: &&str| file.ends_with(p) || p.ends_with(file))) }
#[allow(dead_code)]
fn loki_class(n: u32, c: &str) { use std::io::Write as _; if let Ok(mut f) = std::fs::OpenOptions::new().append(true).create(true).open(${at}) { let _ = f.write_all(format!("{}:{}\n", n, c).as_bytes()); } }
#[allow(dead_code)]
trait LokiNear { fn loki_near(self, n: u32, direct: bool, kind: &str) -> Self; }
macro_rules! loki_near_float { ($($t:ty),*) => { $(impl LokiNear for $t { fn loki_near(self, n: u32, direct: bool, kind: &str) -> Self { if !direct || !self.is_finite() { return self; } loki_class(n, "n"); let m = self.abs(); let f = if m < 10000.0 { 0.011 } else { m * 0.000002 }; let o = if m * 0.000002 > 1.0 { m * 0.000002 } else { 1.0 }; match kind { "fraction more" => self + f, "fraction less" => self - f, "one more" => self + o, "one less" => self - o, _ => self } } })* } }
macro_rules! loki_near_int { ($($t:ty),*) => { $(impl LokiNear for $t { fn loki_near(self, n: u32, direct: bool, kind: &str) -> Self { if !direct { return self; } loki_class(n, "i"); match kind { "one more" => self.wrapping_add(1), "one less" => self.wrapping_sub(1), _ => self } } })* } }
loki_near_float!(f32, f64);
loki_near_int!(i8, i16, i32, i64, i128, isize, u8, u16, u32, u64, u128, usize);
impl LokiNear for String { fn loki_near(self, n: u32, direct: bool, kind: &str) -> Self {
    if !direct || self.is_empty() { return self; }
    let said: &[&str] = &[${near.said.map((p) => rustText(p)).join(", ")}]; let same = said.iter().any(|x| *x == self); let r#as = said.iter().find(|x| x.trim().to_lowercase() == self.trim().to_lowercase());
    let c = if self.parse::<f64>().is_ok() || same { "T" } else if r#as.is_some() { "C" } else if self.trim() != self { "S" } else { "T" }; loki_class(n, c);
    match kind { "as the request writes it" if c == "C" => r#as.unwrap().to_string(), "without its spaces" => self.trim().to_string(), "other case" => { let u = self.to_uppercase(); if u != self { u } else { self.to_lowercase() } }, "more spaces" => format!(" {} ", self), "cut short" => { let mut s = self; s.pop(); s }, _ => self }
} }
`;
const rustText = (t: string): string => `"${t.replace(/[\\"]/g, "\\$&").replace(/[\n\r\t]/g, " ")}"`;
/** One file with its marks, or null when a changed branch of it cannot be marked. */
function markFile(f: { path: string; head: string; changed: ReadonlySet<number>; base?: string | null }, at: string, n: number, declared: ReadonlySet<string>, near?: Near): Marked | null {
  const names = /\.\w+$/.test(f.path) ? null : /^#!.*\b(python|node)(?=[\d.]*(?:\s|$))/.exec(f.head)?.[1]; // a program with no ending is in the language its first line names
  if (names) { const r = markFile({ ...f, path: `${f.path}.${names === "node" ? "js" : "py"}` }, at, n, declared, near); for (const b of r?.found ?? []) b.path = f.path; return r; }
  const lang = stubLanguage(f.path) ?? (f.path.endsWith(".rs") ? "rs" : null); if (lang === null) return null; // no mark can be put in this language, so nobody knows which of its branches a check enters
  const pkg = /^package\s+\w+/m.exec(f.head)?.[0]; if (lang === "go" && !pkg) return null;
  const src = f.head, read = codeText(src, f.path), code = paired(lang === "js" ? templates(src, read) : read), found: Branch[] = [], starts = [0], size = code.length; let lost = false;
  for (let i = src.indexOf("\n"); i >= 0; i = src.indexOf("\n", i + 1)) starts.push(i + 1);
  const lineAt = (i: number): number => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= i) lo = mid; else hi = mid - 1; } return lo + 1; };
  const mate = new Int32Array(size).fill(-1), within = new Int32Array(size + 1).fill(-1); // the other end of each bracket, and the bracket each place stands in
  { const open: number[] = []; for (let i = 0; i < size; i++) { const c = code[i]!; if (")]}".includes(c)) { const o = open.pop(); if (o !== undefined) { mate[o] = i; mate[i] = o; } } within[i] = open.at(-1) ?? -1; if ("([{".includes(c)) open.push(i); } }
  const touches = (a: number, b: number): boolean => { for (let l = lineAt(a), z = lineAt(Math.max(a, b)); l <= z; l++) if (f.changed.has(l)) return true; return false; };
  // `}` and a new `else if` share a line: the branch that ends there is as it was when only that line is changed and the base has the whole of it, as often.
  const times = (t: string, x: string): number => t.split(x).length - 1;
  const block = (a: number, z: number): boolean => { const l = lineAt(z), x = src.slice(a, z + 1); return touches(a, z) && !(l > lineAt(a) && code[z] === "}" && src.slice(starts[l - 1]!, z).trim() === "" && !touches(a, starts[l - 1]! - 1) && f.base && times(f.base, x) > 0 && times(f.base, x) === times(src, x)); };
  const inner = (i: number): boolean => within[i]! >= 0 && lang !== "go" && (lang === "py" || code[within[i]!] !== "{");
  const endOf = (a: number, whole = false): number => operandEnd(code, a, lang, whole, inner(a));
  const mark = (from: number, to: number): number => { found.push({ n: ++n, path: f.path, line: lineAt(from), text: src.slice(from, to).replace(/\s+/g, " ").trim().slice(0, 80) }); return n; };
  const say = (k: number): string => lang === "rs" ? `{ static LOKI: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false); if !LOKI.swap(true, std::sync::atomic::Ordering::Relaxed) { use std::io::Write as _; if let Ok(mut f) = std::fs::OpenOptions::new().append(true).create(true).open(${at}) { let _ = writeln!(f, "${k}"); } } true }` : `${lang === "py" ? "_loki_ran" : lang === "go" ? "lokiRan" : "__lokiRan"}(${k})`;
  const swaps: [number, number][] = []; // a text a mark stands for
  const puts: { at: number; text: string; other: number; k: number }[] = [];
  const wrap = (a: number, b: number, open: string, close: string): void => { const k = puts.length; puts.push({ at: a, text: open, other: b, k }, { at: b, text: close, other: a, k }); };
  const put = (i: number, text: string): void => { puts.push({ at: i, text, other: i, k: puts.length }); };
  const stmt = (k: number): string => ` ${lang === "rs" ? "let _ = " : lang === "go" ? "_ = " : ""}${say(k)}; `;
  const cond = (a: number, b: number, k: number): void => wrap(a, b, "((", `) ${lang === "py" ? "and" : "&&"} ${say(k)})`);
  const before = (i: number): string => code.slice(Math.max(0, i - 200), i);
  const inText = (i: number): boolean => lang === "js" && (/\.[jt]sx$/.test(f.path) ? /[\w$,.'")-][ \t]*$/ : /[\w$,.'"-][ \t]*$/).test(before(i)) && !/\b(?:else|do)[ \t]*$/.test(before(i)); // words of a page, or a property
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
    for (const m of code.matchAll(lang === "js" ? /(?<![\w$.])(?:if|while|for(?:\s+await)?)\s*\(/g : /\b(?:if|while|for|loop)\b(?!\s*<)/g)) {
      if (lang === "js") {
        if (inText(m.index)) continue;
        const a = m.index + m[0].length, b = mate[a - 1]!; if (b < 0) { if (touches(m.index, a)) lost = true; continue; }
        const isIf = m[0].startsWith("if"), body = b + 1 + /^\s*/.exec(code.slice(b + 1, b + 2000))![0].length, brace = code[body] === "{", semi = code.indexOf(";", b), stop = brace ? mate[body]! : semi;
        if (/^\s*(?::|=>)/.test(code.slice(b + 1, b + 40)) || (isIf && brace && within[m.index]! >= 0 && code.slice(a, b).trim() === "")) continue; // a method with that name
        if (m[0].startsWith("while")) { const t = code.slice(0, m.index).trimEnd().length - 1; if (code[t] === "}" && mate[t]! >= 0 && /\bdo\s*$/.test(before(mate[t]!))) continue; }
        if (!block(m.index, stop < 0 ? b : stop) || (!isIf && code[body] === ";")) continue;
        const k = mark(m.index, b + 1); if (isIf) cond(a, b, k); else if (brace) put(body + 1, stmt(k)); else put(body, `if (${say(k)}) `);
        continue;
      }
      if (lang === "go" && /while|loop/.test(m[0])) continue;
      const b = head(m.index + m[0].length); if (m[0] === "for" && lang === "rs" && !/\sin\b/.test(code.slice(m.index, Math.max(b, m.index)))) continue; // impl A for B
      if (b < 0) { if (touches(m.index, m.index) && !(lang === "rs" && /^[^;{]*?=>/.test(code.slice(m.index)))) lost = true; continue; }
      if (block(m.index, mate[b]!)) put(b + 1, stmt(mark(m.index, b)));
    }
    for (const m of code.matchAll(/(?<![\w$.])(?:else|catch\s*(?:\([^)]*\)\s*)?)\s*\{/g)) { const a = m.index + m[0].length; if (!(lang !== "js" && m[0].startsWith("catch")) && block(m.index, mate[a - 1]!)) put(a, stmt(mark(m.index, a))); }
    if (lang !== "rs") {
      const labels: { i: number; end: number; box: number }[] = [];
      for (const m of code.matchAll(/(?<![\w$.])(?:case\b|default(?=\s*:))/g)) {
        const box = within[m.index]!; if (box < 0 || /^\s*:/.test(code.slice(m.index + 4, m.index + 40)) && m[0] === "case") continue;
        if (lang === "js") { const t = code.slice(0, box).trimEnd().length - 1; if (code[box] !== "{" || code[t] !== ")" || mate[t]! < 0 || !/\bswitch\s*$/.test(before(mate[t]!))) continue; }
        let k = m.index + m[0].length; for (let asks = 0; k < size; k++) { const c = code[k]!; if ("([{".includes(c) && mate[k]! >= 0) k = mate[k]!; else if (c === "?" && !/[?.]/.test(code[k + 1]! + (code[k - 1] === "?" ? "?" : ""))) asks++; else if (c === ":" && code[k + 1] !== "=" && asks-- === 0) break; else if (c === "}") { k = size; } }
        if (k >= size) { if (touches(m.index, m.index)) lost = true; continue; }
        if (lang === "go" && topLevel(code.slice(m.index, k)).includes(",") && touches(m.index, k)) lost = true; // one arm for several values: nobody can say which of them came
        labels.push({ i: m.index, end: k + 1, box });
      }
      // `case 1: case 2:` share a body. A label on a changed line has to be the one that came, not one another label fell into.
      const chains: (typeof labels)[] = []; for (const l of labels) { const c = lang === "js" ? chains.find((x) => x.at(-1)!.box === l.box && code.slice(x.at(-1)!.end, l.i).trim() === "") : undefined; if (c) c.push(l); else chains.push([l]); }
      const exact = (l: (typeof labels)[number]): boolean => touches(l.i, l.end - 1), sharing = chains.filter((c) => c.length > 1 && c.some(exact)), shared = (l: (typeof labels)[number]): boolean => sharing.some((c) => c.includes(l) && (exact(l) || c.at(-1) !== l));
      for (const c of sharing) for (const l of c) { const more = l !== c.at(-1); put(l.end, exact(l) ? ` __lokiIn(${mark(l.i, l.end)}, ${more}); ` : ` __lokiIn(0, ${more}); `); }
      const nextOf = new Map<number, number>(); for (const l of labels.reverse()) { const stop = nextOf.get(l.box) ?? (mate[l.box]! < 0 ? size : mate[l.box]!); nextOf.set(l.box, l.i); if (touches(l.i, Math.max(l.end, code.slice(0, stop).trimEnd().length - 1))) if (!shared(l)) put(l.end, stmt(mark(l.i, l.end))); }
    }
    if (lang === "js") {
      const typed = /\.[cm]?tsx?$/.test(f.path), page = /\.[jt]sx$/.test(f.path);
      for (const m of code.matchAll(/(?<![\w$.])else\s+(?!if\b|\{)(?=\S)/g)) if (!inText(m.index) && touches(m.index, code.indexOf(";", m.index))) put(m.index + m[0].length, `if (${say(mark(m.index, m.index + m[0].length))}) `);
      for (const m of code.matchAll(/(?<!\?)\?(?![?.](?!\d)|\s*[:),;=\]}])/g)) { // c ? x : y, not a type
        let from = m.index; while (from > 0) { const c = code[from - 1]!; if (")]}".includes(c) && mate[from - 1]! >= 0) from = mate[from - 1]!; else if (";,([{".includes(c) || (c === "=" && !/[=!<>]/.test(code[from - 2] ?? "") && !/[=>]/.test(code[from] ?? ""))) break; else from--; }
        const lead = topLevel(code.slice(from, m.index)); if (/\bextends\b/.test(lead)) continue;
        if (typed && /[(<]/.test(code[m.index + 1]!) && /(?:^|\n)\s*(?:(?:public|private|protected|static|readonly|async|abstract|override)\s+)*[\w$]+$/.test(lead)) continue;
        let k = m.index + 1, open = 0; for (; k < size; k++) { const c = code[k]!; if ("([{".includes(c) && mate[k]! >= 0) k = mate[k]!; else if (")]};".includes(c)) break; else if (c === "?" && !"?.".includes(code[k + 1] ?? "") && code[k - 1] !== "?") open++; else if (c === ":" && open-- === 0) break; }
        if (code[k] !== ":") { if (!page && touches(m.index, m.index)) lost = true; continue; }
        const end = endOf(k + 1, true); if (!touches(m.index, Math.max(k, end - 1))) continue;
        for (const [a, b, at0] of [[m.index + 1, k, m.index], [k + 1, end, k]] as const) { const s = say(mark(at0, b)); if (/=>|\?\?|\byield\b|^\s*[\w$.]+\s*(?:[-+*/%|&^?<>]{1,3})?=(?![=>])/.test(topLevel(code.slice(a, b)))) wrap(a, b, ` (${s}, `, ")"); else put(a, ` ${s} && `); } // neither a function, ?? nor = can follow &&
      }
      for (const m of code.matchAll(/\.\s*(catch|then)\s*(?:<[^<>()]*>)?\(/g)) { // what runs when a promise fails
        let a = m.index + m[0].length; const b = mate[a - 1]!; if (b < 0) continue;
        if (m[1] === "then") { const cut = topLevel(code.slice(a, b)).indexOf(","); if (cut < 0) continue; a += cut + 1; }
        const t = topLevel(code.slice(a, b)), arrow = t.indexOf("=>"), text = code.slice(a, b); if (text.trim() === "" || !touches(m.index, b)) continue;
        if (arrow >= 0) { const body = a + arrow + 2 + /^\s*/.exec(text.slice(arrow + 2))![0].length; if (code[body] === "{") put(body + 1, stmt(mark(m.index, body))); else { const end = endOf(body, true); wrap(body, end, `(${say(mark(m.index, end))}, `, ")"); } }
        else if (/^\s*(?:async\s+)?function\b/.test(text)) { const p = a + text.indexOf("("), body = code.indexOf("{", mate[p]!); if (mate[p]! < 0 || body < 0) lost = true; else put(body + 1, stmt(mark(m.index, body))); }
      }
      for (const m of code.matchAll(/&&(?!=)/g)) { // a && f(): the call is a branch, and so is a part of a page
        const right = m.index + 2, tag = page && /^[\s(]*</.test(code.slice(right, right + 200)); let from = m.index;
        if (!tag) {
          if (within[m.index]! >= 0 && code[within[m.index]!] !== "{") continue;
          while (from > 0) { const c = code[from - 1]!; if (")]}".includes(c) && mate[from - 1]! >= 0 && !(c === "}" && /^\s*\n/.test(code.slice(from)))) from = mate[from - 1]!; else if (";{},".includes(c)) break; else if (c === "\n" && code.slice(from, m.index).trim() !== "" && !/^\s*[.&|?:+*/%<>=-]/.test(code.slice(from, from + 200)) && !/[-+*/%<>=&|?:.,(]\s*$/.test(before(from - 1))) break; else from--; }
          const lead = topLevel(code.slice(from, m.index)); if (lead.trim() === "" || code[from - 1] === "," || /(?<![=!<>])=(?!=)|[?:]|\|\||\b(?:return|const|let|var|throw|yield|if|while|for|else|case|export|default)\b/.test(lead) || /^\s*(?:\|\||&&)/.test(code.slice(endOf(right), size).slice(0, 80))) continue;
        }
        if (touches(m.index, tag ? right : endOf(right) - 1)) put(right, ` ${say(mark(tag ? m.index : from, tag ? right + 20 : endOf(right)))} && `);
      }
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
  if (lang === "js" || lang === "py") for (const m of code.matchAll(lang === "py" ? /(?<![\w.])or\b/g : /\|\|=?|\?\?=?|&&=/g)) {
    const from = m.index + m[0].length; WRITTEN.lastIndex = from; const w = WRITTEN.exec(code); if (!w) continue;
    const b = from + w[0].length, a = b - w[1]!.length; if (touches(m.index, b)) { const k = mark(m.index, b); wrap(a, b, lang === "py" ? `_loki_or(${k}, ` : `(${say(k)}, `, ")"); }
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
    for (const [a, { b, and }] of seen) { const k = mark(a, b); found.at(-1)!.text += and ? " (does not hold)" : " (holds)"; if (lang === "py" || lang === "js") wrap(a, b, `${lang === "py" ? "_loki_is" : "__lokiIs"}(${k}, ${lang === "py" ? (and ? "False" : "True") : !and}, (`, "))"); else wrap(a, b, "((", `) ${and ? "|| !" : "&& "}${say(k)})`); } }
  // Every function whose body the change edits or adds, by the innermost function each changed line stands in.
  let planted = false;
  { const fns = bodiesOf({ lang, path: f.path, src, code, mate, within, starts, lineAt, exprEnd: (a) => endOf(a, true) }).sort((a, b) => b.end - b.start - (a.end - a.start)), owner = new Int32Array(size).fill(-1), edited = new Set<number>();
    fns.forEach((x, i) => owner.fill(i, x.start, x.end));
    for (const l of f.changed) for (let i = starts[l - 1] ?? size, z = starts[l] ?? size; i < z; i++) if (owner[i]! >= 0 && src[i]!.trim() !== "") edited.add(owner[i]!);
    for (const i of [...edited].sort((a, b) => fns[a]!.start - fns[b]!.start)) {
      const x = fns[i]!, whole = src.slice(x.start, x.end); if (f.base && times(f.base, whole) > 0 && times(f.base, whole) === times(src, whole)) continue; // git showed its lines as new, and it is as it was
      if (src.slice(x.from, x.to).trim() === "" || (lang === "py" && /^(?:(?:\.\.\.|pass)\s*)?$/.test(code.slice(x.from, x.to).trim()))) continue; // nothing in it can be wrong
      const k = mark(x.start, x.start + 1), b = found.at(-1)!; b.fn = x.name; b.text = x.name ? `function ${x.name}` : `the function ${src.slice(x.start, x.to).replace(/\s+/g, " ").trim().slice(0, 60)}`; b.line = lineAt(x.nameAt);
      const kind = near && (near.only === null || near.only.has(k)) ? near.kind ?? "" : "", say1 = lang === "rs" ? `{ static LOKI: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0); let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0); if t >= LOKI.load(std::sync::atomic::Ordering::Relaxed) + 5 { LOKI.store(t, std::sync::atomic::Ordering::Relaxed); use std::io::Write as _; if let Ok(mut f) = std::fs::OpenOptions::new().append(true).create(true).open(${at}) { let _ = f.write_all(b"${k}\\n"); } } true }` : `${lang === "py" ? "_loki_fn" : lang === "go" ? "lokiFn" : "__lokiFn"}(${k})`;
      if (lang === "py") {
        if (x.inline) put(x.from, ` ${say1}; `); else put(x.from, `${x.indent}${say1}\n`);
        if (near && !x.gen) { planted = true; put(x.defAt!, `${/^\s*/.exec(code.slice(x.defAt!, x.defAt! + 200))![0]}@_loki_near(${k}, ${JSON.stringify(kind)})\n`); }
      } else if (lang === "js") {
        const plant = near && !x.gen; if (plant) planted = true;
        if (x.expr) wrap(x.from, x.to, `(${say1}, ${plant ? `__lokiNear(${k}, __lokiWho(${k}), ${JSON.stringify(kind)}, (` : ""}`, `${plant ? "))" : ""})`);
        else { put(x.from, ` ${say1}; `); if (plant) wrap(x.from, x.to, ` const __lokiW = __lokiWho(${k}), __lokiV = (${x.async ? "async " : ""}() => {`, `})(); const __lokiR = __lokiNear(${k}, __lokiW, ${JSON.stringify(kind)}, __lokiV); return __lokiR; `); }
      } else {
        if (/^(?:[\w():\s]*\s)?const\s/.test(whole)) { lost = true; continue; } // nothing can be written in a const fn
        put(x.from, ` ${lang === "rs" ? "let _ = " : "_ = "}${say1}; `);
        const types = near && x.result ? resultTypes(x.result, lang) : null;
        if (types && lang === "go") {
          planted = true; const v = types.map((_, j) => `lokiV${j}`);
          wrap(x.from, x.to, ` lokiW := lokiWho(${k}); ${v.join(", ")} := func() ${x.result} {`, `}(); return ${types.map((t, j) => (t === "string" ? `lokiNearS(${k}, lokiW, ${JSON.stringify(kind)}, ${v[j]})` : t.startsWith("float") ? `${t}(lokiNearF(${k}, lokiW, ${JSON.stringify(kind)}, float64(${v[j]})))` : /int/.test(t) ? `${t}(lokiNearI(${k}, lokiW, ${JSON.stringify(kind)}, int64(${v[j]})))` : v[j])).join(", ")} `);
        } else if (types && !x.gen) {
          planted = true; put(x.start, "#[track_caller] ");
          wrap(x.from, x.to, ` let loki_w = loki_who(std::panic::Location::caller().file()); let loki_v = (|| -> ${x.result} {`, `})(); LokiNear::loki_near(loki_v, ${k}, loki_w, ${JSON.stringify(kind)}) `);
        }
      }
    } }
  if (lost) return null;
  if (found.length === 0) return { text: src, found, next: n };
  // At one place: what ends there (the inner first), then a mark of its own, then what begins there (the outer first).
  const side = (p: { at: number; other: number }): number => (p.other < p.at ? 0 : p.other === p.at ? 1 : 2);
  puts.sort((x, y) => x.at - y.at || side(x) - side(y) || (side(x) === 1 ? x.k - y.k : y.other - x.other || (side(x) === 0 ? y.k - x.k : x.k - y.k)));
  let text = "", done = 0; for (const p of puts) { text += src.slice(done, p.at) + p.text; done = swaps.find(([a]) => a === p.at)?.[1] ?? p.at; } text += src.slice(done);
  if (lang === "js") {
    const esm = /\.m[jt]s$/.test(f.path) || /^\s*(?:import|export)\b/m.test(code);
    text = unchecked(f.path, `${text}\n${esm ? `import { appendFileSync as __lokiAppend } from "node:fs";\n` : ""}function __lokiRan(n) { const s = (__lokiRan.seen ??= new Set()); if (!s.has(n)) { s.add(n); ${esm ? "__lokiAppend" : `require("node:fs").appendFileSync`}(${at}, n + "\\n"); } return true; }\nfunction __lokiFn(n) { const s = (__lokiFn.at ??= new Map()), t = Date.now(); if (!(t - (s.get(n) ?? 0) < 5)) { s.set(n, t); ${esm ? "__lokiAppend" : `require("node:fs").appendFileSync`}(${at}, n + "\\n"); } return true; }\nfunction __lokiIn(n, more) { if (n && !__lokiIn.at) __lokiRan(n); __lokiIn.at = more; }\nfunction __lokiIs(n, want, v) { if (!v !== want) __lokiRan(n); return v; }\n${planted ? nearJs(at, near!, esm) : ""}`);
    if (!parses(f.path, text)) return null;
  }
  if (lang === "py") { const future = [...text.matchAll(/^from\s+__future__\s+import\s+(?:\([^)]*\)[^\n]*|[^\n]*)\n/gm)].at(-1), doc = DOCSTRING.exec(text)?.[0].length ?? 0, k = future ? future.index + future[0].length : doc || (/^(?:#!.*\n)?(?:#.*coding[:=].*\n)?/.exec(text)?.[0].length ?? 0); text = `${text.slice(0, k)}_loki_seen = set()\ndef _loki_ran(n):\n    if n not in _loki_seen:\n        _loki_seen.add(n)\n        with open(${at}, "a") as f:\n            f.write(str(n) + "\\n")\n    return True\ndef _loki_if(a, b, c):\n    _loki_ran(a if c else b)\n    return c\ndef _loki_or(n, v):\n    _loki_ran(n)\n    return v\ndef _loki_is(n, want, v):\n    try:\n        if bool(v) == want:\n            _loki_ran(n)\n    except (ValueError, TypeError):\n        pass\n    return v\n_loki_at = {}\ndef _loki_fn(n):\n    import time\n    t = time.monotonic()\n    if t - _loki_at.get(n, -1.0) >= 0.005:\n        _loki_at[n] = t\n        with open(${at}, "a") as f:\n            f.write(str(n) + "\\n")\n    return True\n${planted ? nearPy(at, near!) : ""}${text.slice(k)}`; }
  if (lang === "rs" && text.includes(".loki_or(")) text = `${text}\n${RUST_OR}`;
  if (lang === "rs" && planted) text = `${text}\n${nearRust(at, near!)}`;
  if (lang !== "go") return { text, found, next: n };
  return { text, found, next: n, ...(planted ? { near: nearGo(pkg!, at, near!) } : {}), go: `${pkg}\n\nimport (\n\t"fmt"\n\t"os"\n\t"sync"\n\t"time"\n)\n\nvar lokiSeen, lokiAt sync.Map\n\nfunc lokiFn(n int) bool {\n\tt := time.Now().UnixMilli()\n\tif was, had := lokiAt.Load(n); had && t-was.(int64) < 5 {\n\t\treturn true\n\t}\n\tlokiAt.Store(n, t)\n\tif f, err := os.OpenFile(${at}, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {\n\t\tfmt.Fprintln(f, n)\n\t\tf.Close()\n\t}\n\treturn true\n}\n\nfunc lokiRan(n int) bool {\n\tif _, had := lokiSeen.LoadOrStore(n, true); had {\n\t\treturn true\n\t}\n\tif f, err := os.OpenFile(${at}, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {\n\t\tfmt.Fprintln(f, n)\n\t\tf.Close()\n\t}\n\treturn true\n}\n` };
}
