// STUBS OF THE ADDED NAMES (#890). A test that calls a name the change adds fails on the base commit because the name is not there, whatever the test checks.
// To learn whether it checks behavior, the base commit is given a stand-in for each added name: one that exists, can be called, and returns a value that is
// equal to nothing (Go: the zero values of its results). A test that then fails on an assertion asks something of the code; one that passes, or fails for another reason, only shows that a name
// is new. New file: no other module makes stand-ins for code (util/wall_cases.ts writes tests, never code). No I/O.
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
    const t = tokenOf(o.path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), next = js ? line.replace(new RegExp(`(["'][^"']*\\/)(${t}(?:\\.[cm]?[jt]sx?)?["'])`), "$1loki_change_$2") : line.replace(new RegExp(`^(\\s*from\\s+[\\w.]*?)(?<![\\w])(${t}\\s+import\\b)`), "$1loki_change_$2");
    if (next === line) ok = false;
    return next;
  }, l)).join("\n");
  return ok ? text : null;
}
function jsAnswers(f: ChangedSource, all: readonly ChangedSource[], calls: readonly StatedCall[]): { path: string; text: string }[] | null {
  const own = stubsFor([f])[0], head = besideText(f, all, true); if (head === null) return null;
  let text = own?.text ?? f.base ?? "";
  const cjs = !/^\s*(?:import|export)\b/m.test(f.head), beside = besideName(f.path), out: string[] = [];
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
export interface Branch { n: number; path: string; line: number; text: string }
/** A comparison with a number or a string written out. */
const FIXED = /(?:[=!]==?|[<>]=?)\s*(?:-?\d|["'`])|(?:\d|["'`])\s*(?:[=!]==?|[<>]=?)/;
/** `code` with each closing bracket that closes nothing blanked: what is left of a Python f-string holds such ones. */
function paired(code: string): string {
  const open: string[] = [], out = [...code.split("")];
  for (let i = 0; i < out.length; i++) { const c = out[i]!, k = ")]}".indexOf(c); if ("([{".includes(c)) open.push(c); else if (k >= 0) { if (open.at(-1) === "([{"[k]) open.pop(); else out[i] = " "; } }
  return out.join("");
}
/** Where the operand that begins at `a` ends: the next join, bracket, comma or end of the statement outside brackets. `whole`: a join does not end it. */
function operandEnd(code: string, a: number, lang: string, whole = false): number {
  for (let k = a, depth = 0; k < code.length; k++) {
    const c = code[k]!, two = code.slice(k, k + 2);
    if ("([".includes(c) || (c === "{" && (depth > 0 || whole))) { if (c === "{" && depth === 0 && lang !== "js" && whole && lang !== "rs") return k; depth++; continue; }
    if (")]}".includes(c)) { if (depth-- === 0) return k; continue; }
    if (depth > 0) continue;
    if (c === "," || c === ";" || c === "{" || (!whole && (two === "=>" || two === "||" || two === "&&"))) return k;
    if (lang === "js" && ((c === "?" && !"?.".includes(code[k + 1] ?? "") && code[k - 1] !== "?" && !whole) || (c === ":" && !whole))) return k;
    if (lang === "py" && (c === ":" || (/\s/.test(code[k - 1] ?? " ") && (whole ? /^else\b/ : /^(?:or|and|if|else|for)\b/).test(code.slice(k, k + 5))))) return k;
    if (c === "\n" && code.slice(a, k).trim() !== "" && (lang === "go" || !/^\s*(?:\|\||&&|[.?:+*/%<>=-])/.test(code.slice(k)))) return k;
  }
  return code.length;
}
/** Where the operand that ends at `b` begins. */
function operandStart(code: string, b: number, lang: string): number {
  let k = b - 1; for (let depth = 0; k >= 0; k--) {
    const c = code[k]!, two = code.slice(k - 1, k + 1);
    if (")]".includes(c)) { depth++; continue; }
    if ("([".includes(c)) { if (depth-- === 0) break; continue; }
    if (depth > 0) continue;
    if (",;{}".includes(c) || (c === "?" && code[k + 1] !== ".") || two === "||" || two === "&&" || two === "=>" || (c === ":" && lang !== "rs") || (c === "=" && !"=!<>".includes(code[k - 1] ?? "") && code[k + 1] !== "=")) break;
    if (c === "|" && lang === "rs") break; // the bar of a closure's parameters
    const word = /[\w$.]/.test(code[k - 1] ?? " ") ? null : (lang === "py" ? /^(?:or|and|return|if|elif|else|while|in|yield|assert|lambda)\b/ : /^(?:return|if|else|while|in|yield|match|case|await|throw)\b/).exec(code.slice(k, k + 7)); if (word) { k += word[0].length - 1; break; }
    if (c === "\n" && code.slice(k, b).trim() !== "") break;
  }
  return k + 1;
}
/** The change's files with a line written to `log` each time a branch the change adds or edits is entered: an if whose condition or body holds a changed line, an else, a
 *  case, a match arm, a catch, each side of a ternary, and each comparison with a fixed value that an `or` or an `and` joins to others (it has to decide once). `changed`:
 *  the changed lines of each file. A lookup in a table is not read. A file in another language, or whose marked text does not read as code, has no mark. */
export function markBranches(files: readonly { path: string; head: string; changed: ReadonlySet<number> }[], log: string): { texts: { path: string; text: string }[]; branches: Branch[]; unread: string[] } {
  const texts: { path: string; text: string }[] = [], branches: Branch[] = [], unread: string[] = [], at = JSON.stringify(log); let n = 0;
  for (const f of files) {
    const lang = stubLanguage(f.path) ?? (f.path.endsWith(".rs") ? "rs" : null); if (f.changed.size === 0) continue;
    if (lang === null) { unread.push(f.path); continue; } // no mark can be put in this language, so nobody knows which of its branches a check enters
    const src = f.head, code = paired(codeText(src, f.path)), lineAt = (i: number): number => src.slice(0, i).split("\n").length, puts: { at: number; text: string; first?: boolean }[] = [], found: Branch[] = [];
    const touches = (a: number, b: number): boolean => { for (let l = lineAt(a); l <= lineAt(Math.max(a, b)); l++) if (f.changed.has(l)) return true; return false; };
    const mark = (from: number, to: number): number => { found.push({ n: ++n, path: f.path, line: lineAt(from), text: src.slice(from, to).replace(/\s+/g, " ").trim().slice(0, 80) }); return n; };
    const say = (k: number): string => lang === "rs" ? `{ use std::io::Write as _; if let Ok(mut f) = std::fs::OpenOptions::new().append(true).create(true).open(${at}) { let _ = writeln!(f, "${k}"); } true }` : `${lang === "py" ? "_loki_ran" : lang === "go" ? "lokiRan" : "__lokiRan"}(${k})`;
    const cond = (a: number, b: number, k: number): void => { puts.push({ at: a, text: "((" }, { at: b, text: `) ${lang === "py" ? "and" : "&&"} ${say(k)})` }); };
    if (lang === "py") {
      const rows = code.split("\n"), inside = new Set<number>(); let off = 0; // rows that begin inside a bracket hold no statement
      { let depth = 0, i = 0; for (const c of code) { if ("([{".includes(c)) depth++; else if (")]}".includes(c)) depth--; else if (c === "\n") { i++; if (depth > 0) inside.add(i); } } }
      for (const [i, l] of rows.entries()) {
        const m = /^(\s*)(if|elif)\s+/.exec(l), e = /^(\s*)(?:else\s*|except\b[^\n]*?|case\s[^\n]*?):(?=\s|$)/.exec(l), lead = (m ?? e)?.[1]!.length ?? 0, start = off; off += l.length + 1;
        if ((!m && !e) || inside.has(i)) continue;
        let last = i; for (let k = i + 1; k < rows.length; k++) { if (rows[k]!.trim() === "") continue; if (/^\s*/.exec(rows[k]!)![0].length <= lead) break; last = k; }
        const bodyEnd = rows.slice(0, last + 1).join("\n").length; if (!touches(start, bodyEnd)) continue;
        if (e && l.slice(e[0].length).trim() !== "") { puts.push({ at: start + e[0].length, text: ` ${say(mark(start + lead, start + e[0].length))}; ` }); continue; }
        if (e) { const next = rows.findIndex((r, k) => k > i && r.trim() !== ""); if (next > i) puts.push({ at: rows.slice(0, next).join("\n").length + 1, text: `${/^\s*/.exec(rows[next]!)![0]}${say(mark(start + lead, start + l.length))}\n` }); continue; }
        const a = start + m![0].length; let depth = 0, b = -1; for (let k = a; k < code.length; k++) { const c = code[k]!; if ("([{".includes(c)) depth++; else if (")]}".includes(c)) depth--; else if (c === ":" && depth === 0 && code[k + 1] !== "=" && !/\blambda\b[^:]*$/.test(code.slice(a, k))) { b = k; break; } }
        if (b > a) cond(a, b, mark(start + lead, b));
      }
      for (const m of code.matchAll(/(?<=\S\s+)if\s+/g)) { // x if c else y
        if (/^[ \t]*(?:el)?$/.test(code.slice(code.lastIndexOf("\n", m.index) + 1, m.index)) && !inside.has(lineAt(m.index) - 1)) continue;
        const a = m.index + m[0].length, b = operandEnd(code, a, "py", true); if (!/^\s*else\b/.test(code.slice(b)) || !touches(m.index, b)) continue;
        puts.push({ at: a, text: `_loki_if(${mark(m.index, b)}, ${mark(b, b + 5)}, (` }, { at: b, text: ")) " });
      }
    } else {
      for (const m of code.matchAll(lang === "js" ? /\bif\s*\(/g : /\bif\s+/g)) {
        let a = m.index + m[0].length, b = -1;
        if (lang === "js") b = closes(code, a - 1); else { for (let k = a, depth = 0; k < code.length; k++) { const c = code[k]!; if ("([".includes(c)) depth++; else if (")]".includes(c)) depth--; else if (c === "{" && depth === 0) { b = k; break; } else if ((c === "}" && depth === 0) || (lang === "rs" && (c === ";" || code.startsWith("=>", k)))) break; else if (c === ";" && depth === 0) a = k + 1; } }
        if (lang === "rs" && /^\s*let\b/.test(code.slice(a))) { // if let: the pattern may hold braces of its own; the mark goes into the body
          while (b > a && !/[^=!<>]=[^=>]/.test(code.slice(a, b))) b = code.indexOf("{", closes(code, b) + 1);
          if (b > a && touches(m.index, closes(code, b))) puts.push({ at: b + 1, text: ` let _ = ${say(mark(m.index, b))}; ` });
          continue;
        }
        if (b <= a) continue;
        const rest = lang === "js" ? b + 1 : b, brace = /^\s*\{/.exec(code.slice(rest)), stop = brace ? closes(code, rest + brace[0].length - 1) : code.indexOf(";", rest); if (!touches(m.index, stop < 0 ? b : stop)) continue;
        cond(a, b, mark(m.index, lang === "js" ? b + 1 : b));
      }
      for (const m of code.matchAll(lang === "rs" ? /\belse\s*\{/g : /\belse\s*\{|\bcatch\s*(?:\([^)]*\)\s*)?\{|^[ \t]*(?:case\b[^\n]*?|default\s*):(?=\s|$)/gm)) {
        const isElse = m[0].endsWith("{"), a = m.index + m[0].length, tail = code.slice(a), stop = isElse ? closes(code, a - 1) : a + (/^[ \t]*(?:case\b|default\s*:|\})/m.exec(tail.slice(1))?.index ?? 0); if (!touches(m.index, stop) || (!isElse && /^\s*(?:case\b|default\s*:)/.test(tail))) continue;
        puts.push({ at: a, text: ` ${lang === "rs" ? "let _ = " : lang === "go" ? "_ = " : ""}${say(mark(m.index, a))}; ` });
      }
      if (lang === "js") {
        for (const m of code.matchAll(/\belse\s+(?!if\b|\{)(?=\S)/g)) if (touches(m.index, code.indexOf(";", m.index) < 0 ? m.index : code.indexOf(";", m.index))) puts.push({ at: m.index + m[0].length, text: `if (${say(mark(m.index, m.index + m[0].length))}) ` });
        for (const m of code.matchAll(/(?<!\?)\?(?![?.]|\s*[:),;=\]}]|(?<=[\w$]\?)[(<])/g)) { // c ? x : y, not a type
          if (/\bextends\b[^?;{}]*$/.test(code.slice(Math.max(0, m.index - 300), m.index))) continue;
          let k = m.index + 1, depth = 0, open = 0; for (; k < code.length; k++) { const c = code[k]!; if ("([{".includes(c)) depth++; else if (")]}".includes(c)) { if (depth-- === 0) break; } else if (depth > 0) continue; else if (c === ";") break; else if (c === "?" && !"?.".includes(code[k + 1] ?? "") && code[k - 1] !== "?") open++; else if (c === ":" && open-- === 0) break; }
          if (code[k] !== ":" || !touches(m.index, Math.max(k, operandEnd(code, k + 1, lang, true) - 1))) continue;
          for (const [a, b, at0] of [[m.index + 1, k, m.index], [k + 1, operandEnd(code, k + 1, lang, true), k]] as const) { const s = say(mark(at0, b)); if (/=>|\?\?/.test(code.slice(a, b))) puts.push({ at: a, text: ` (${s}, ` }, { at: b, first: true, text: ")" }); else puts.push({ at: a, text: ` ${s} && ` }); } // neither a function nor ?? can follow &&
        }
      }
      if (lang === "rs") for (const m of code.matchAll(/=>\s*/g)) { // an arm of a match
        const a = m.index + m[0].length, block = code[a] === "{", b = block ? closes(code, a) : operandEnd(code, a, lang, true), from = code.lastIndexOf("\n", m.index) + 1; if (!touches(m.index, b)) continue;
        const k = mark(from, m.index); if (block) puts.push({ at: a + 1, text: ` let _ = ${say(k)}; ` }); else puts.push({ at: a, text: `{ let _ = ${say(k)}; ` }, { at: b, text: " }" });
      }
    }
    // A comparison with a fixed value, joined to others: in an `or` it has to be the one that holds, in an `and` the one that does not.
    { const joins = [...code.matchAll(lang === "py" ? /\b(?:or|and)\b/g : /\|\||&&/g)], seen = new Map<number, { b: number; and: boolean }>();
      for (const m of joins) { const and = m[0] === "&&" || m[0] === "and"; for (const [a, b] of [[operandStart(code, m.index, lang), m.index], [m.index + m[0].length, operandEnd(code, m.index + m[0].length, lang)]] as const) { const x = code.slice(a, b), at0 = a + x.length - x.trimStart().length, end = a + x.trimEnd().length; if (end > at0 && FIXED.test(x) && touches(at0, end)) seen.set(at0, { b: end, and: and || !!seen.get(at0)?.and }); } }
      for (const [a, { b, and }] of seen) { const k = mark(a, b); found.at(-1)!.text += and ? " (does not hold)" : " (holds)"; puts.push({ at: a, text: "((" }, { at: b, first: true, text: lang === "py" ? `) ${and ? "or not" : "and"} ${say(k)})` : `) ${and ? "|| !" : "&& "}${say(k)})` }); } }
    if (found.length === 0) continue;
    let text = src; for (const p of puts.map((p, k) => ({ ...p, k })).sort((x, y) => y.at - x.at || Number(x.first ?? false) - Number(y.first ?? false) || y.k - x.k)) text = text.slice(0, p.at) + p.text + text.slice(p.at);
    if (lang === "js") { const esm = /^\s*(?:import|export)\b/m.test(code); text = unchecked(f.path, `${text}\n${esm ? `import { appendFileSync as __lokiAppend } from "node:fs";\n` : ""}function __lokiRan(n) { ${esm ? "__lokiAppend" : `require("node:fs").appendFileSync`}(${at}, n + "\\n"); return true; }\n`); }
    if (lang === "py") { const future = [...text.matchAll(/^from\s+__future__\s+import\s+[^\n]*\n/gm)].at(-1), doc = DOCSTRING.exec(text)?.[0].length ?? 0, k = future ? future.index + future[0].length : doc; text = `${text.slice(0, k)}def _loki_ran(n):\n    with open(${at}, "a") as f:\n        f.write(str(n) + "\\n")\n    return True\ndef _loki_if(a, b, c):\n    _loki_ran(a if c else b)\n    return c\n${text.slice(k)}`; }
    if (lang === "js" && !parses(f.path, text)) { unread.push(f.path); continue; }
    texts.push({ path: f.path, text }); branches.push(...found);
    const own = f.path.replace(/[^/]+$/, "loki_ran.go"); if (lang === "go" && !texts.some((x) => x.path === own)) texts.push({ path: own, text: `${/^package\s+\w+/m.exec(src)![0]}\n\nimport (\n\t"fmt"\n\t"os"\n)\n\nfunc lokiRan(n int) bool {\n\tif f, err := os.OpenFile(${at}, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {\n\t\tfmt.Fprintln(f, n)\n\t\tf.Close()\n\t}\n\treturn true\n}\n` });
  }
  return { texts, branches, unread };
}
