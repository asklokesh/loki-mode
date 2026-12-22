// STUBS OF THE ADDED NAMES (#890). A test that calls a name the change adds fails on the base commit because the name is not there, whatever the test checks.
// To learn whether it checks behavior, the base commit is given a stand-in for each added name: one that exists, can be called, and returns a value that is
// equal to nothing (Go: the zero values of its results). A test that then fails on an assertion asks something of the code; one that passes, or fails for another reason, only shows that a name
// is new. New file: no other module makes stand-ins for code (features/exec_spec.ts and util/wall_cases.ts write tests, never code). No I/O.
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

