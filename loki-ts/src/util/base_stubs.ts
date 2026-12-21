// STUBS OF THE ADDED NAMES (#890). A test that calls a name the change adds fails on the base commit because the name is not there, whatever the test checks.
// To learn whether it checks behavior, the base commit is given a stand-in for each added name: one that exists, can be called, and returns a value that is
// equal to nothing. A test that then fails on an assertion asks something of the code; one that passes, or fails for another reason, only shows that a name
// is new. New file: no other module makes stand-ins for code (features/exec_spec.ts and util/wall_cases.ts write tests, never code). Pure, no I/O.
import { symbolSpans } from "./context_pack.ts";

export type StubLanguage = "js" | "py";
/** The language stubs can be written in for a file, or null: a test that needs a stub in any other language does not count. */
export function stubLanguage(path: string): StubLanguage | null {
  if (/\.[cm]?[jt]sx?$/.test(path)) return "js";
  return path.endsWith(".py") ? "py" : null;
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
/** The base commit's version of each changed source file with a stand-in for every name the change adds to it. A file that gains no name is left out, and so
 *  is one in a language stubs are not written in. */
export function stubsFor(files: readonly ChangedSource[]): Stub[] {
  return files.flatMap((f) => {
    const lang = stubLanguage(f.path);
    const s = lang === "js" ? jsStub(f) : lang === "py" ? pyStub(f) : null;
    return s ? [s] : [];
  });
}
