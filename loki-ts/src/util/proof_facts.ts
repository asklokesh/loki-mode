// WHAT A FAILURE RESTS ON. The rule for VERIFIED (util/label_gate.ts) asks of every failing check which statement failed and which names of the change that
// statement rests on. This module reads both: the failing cases a runner printed with the places in the test files each of them stopped at, and from those
// places the statement, what was assigned to each of its variables, and the names of the change among them. Anything it cannot read is null, which never
// counts. The caller provides source text. primaryTestIndependent also checks the declared launcher against the base commit.
import { posix } from "node:path";
import { blankComments, CALL_DOES_NOT_FIT, caseLines, codeText, declaredNames, declaresName, diffTestConfig, type FailureClass, failureClassOf, moduleToken, packageTestEntry, proofGoPkgOn, proofReachOn, stripAnsi } from "./check_result.ts";
import { type Span, symbolSpans } from "./context_pack.ts";
import type { Candidate } from "./label_gate.ts";
import { type MutationProof, type MutationTest } from "./mutation_proof.ts";
import { NO_STUB_LANGUAGE } from "./base_stubs.ts";
import { escapeRegex } from "./regex_escape.ts";
import { directEqualCalls } from "./python.ts";

/** A place a failure stopped at: the path as the runner printed it, and a line. */
export interface Frame { path: string; line: number }
export interface FailingCase { id: string; cls: FailureClass; frames: Frame[]; text: string }

// ---- the failing cases of one run -----------------------------------------------------------------------------------------------------------------------
/** The line that opens the report of one failure, by how runners write it. Bun writes the name below the report instead (BELOW). */
const HEADS: readonly RegExp[] = [
  /^_{3,} (.+?) _{3,}$/, // pytest
  /^(?:FAIL|ERROR): (.+)$/, // unittest
  /^\s*\u25cf\s+(?!Console)(.+)$/, // jest
  /^\s*FAIL\s+(\S.*)$/, // vitest
  /^test at (\S+:\d+:\d+)$/, // node, spec report
  /^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/, // node, TAP
  /^---- (.+) stdout ----$/, // cargo
  /^\s{2}\d+\) (.+?):?$/, // mocha
  /^\s*(?:\[ERROR\]\s+)?([\w.$]+(?:\([^)]*\))?)\s.*<<< (?:FAILURE|ERROR)!/, // surefire
  /^\s*Failed (\S.*?) \[[^\]]*\]$/, // dotnet
];
const BELOW = /^(?:\((fail|pass|skip|todo)\)|(\u2717|\u2713))\s+(.+?)(?:\s+\[[\d.]+m?s\])?$/;
const ENDS = /^=+ (?:short test summary|warnings summary)|^-{5,} (?:Captured|generated)|^\s*\u23af+\s*(?:Unhandled|Uncaught)/;
const FRAMES: readonly RegExp[] = [
  /^\s*(?:at |\u276f ).*?\((?:file:\/\/)?((?:[^()]|\([^()]*\))+?):(\d+):\d+\)/, // a folder may be named in brackets: app/(admin)/page.ts
  /^\s*(?:at (?:async )?|\u276f (?:\S.*\s)?)(?:file:\/\/)?((?:[^\s()]|\([^\s()]*\))+?):(\d+):\d+(?:\s*\{)?\s*$/,
  /^\s*[\w$.<>\s]*\((?:file:\/\/)?((?:[^()\s]|\([^\s()]*\))+?\.[cm]?[jt]sx?):(\d+):\d+\)\s*$/, // TAP writes the stack without "at"
  /^\s*File "([^"]+)", line (\d+)/,
  /^([^\s:]+\.py):(\d+): /,
  /^\s+([\w./@+-]+_test\.go):(\d+): /,
  /^\s*(?:Error Trace:)?\s*(\/?[^\s:]+\.go):(\d+)(?:\s+\+0x[0-9a-f]+)?\s*$/,
  /\bpanicked at (?:'.*', )?([^\s:']+\.rs):(\d+):\d+/,
  /^\s*at [\w.$<>/]+\(([\w$]+\.(?:java|kt|groovy|scala)):(\d+)\)/,
  /\bin (\S.*?):line (\d+)\s*$/,
];
const framesOf = (lines: readonly string[]): Frame[] => {
  const out: Frame[] = [];
  for (const l of lines) {
    const m = FRAMES.map((re) => re.exec(l)).find(Boolean);
    if (m && !out.some((f) => f.path === m[1] && f.line === Number(m[2]))) out.push({ path: m[1]!, line: Number(m[2]) });
  }
  return out;
};
const ASSERTED = /^\s*(?:E\s+)?(?:[\w.$]*AssertionError\b|[\w.$]*AssertionFailedError\b|error: expect\(|(?:Error: )?expect\((?:received|value|jest\.fn\(\)|element)\)|assert\b|Failed: DID NOT RAISE\b|assertion .* failed)/m;
const TAP_HEAD = /^\s*not ok \d+ - /, TAP_TODO = /\s#\s*TODO\b/i;
/** Node before 23 prints TAP when its output is not a terminal. A failed assertion then is no "AssertionError" line: it is two fields of the block below "not ok",
 *  at the block's own indent. Text the test controls (a message, a compared value) is always deeper, so it can never be one of them. One field alone is an error
 *  that only calls itself so, and a test marked TODO does not make its run fail: neither counts. */
const tapAsserted = (lines: readonly string[]): boolean => {
  const at = /^(\s*)---$/.exec(lines[0] ?? "")?.[1];
  return at !== undefined && lines.includes(`${at}code: 'ERR_ASSERTION'`) && lines.includes(`${at}name: 'AssertionError'`);
};
// Node includes diagnostics and compared values before the stack. A line in
// that text can look like a frame. Only the runner's own stack names the throw.
export function tapStack(text: string, marker?: string): Frame[] {
  const rows = text.split("\n"), indent = /^(\s*)---$/.exec(rows[0] ?? "")?.[1];
  if (indent === undefined) return [];
  // A reachability probe throws its own Error after the comparison returns.
  // Only that second run can supply a marker. A quoted message is insufficient.
  if (marker === undefined ? !tapAsserted(rows) :
      !marker || !rows.includes(indent + "code: 'ERR_TEST_FAILURE'") || !rows.includes(indent + "error: '" + marker + "'")) return [];
  const start = rows.findIndex((s) => s === indent + "stack: |-" || s === indent + "stack: |");
  if (start < 0) return [];
  const stack: string[] = [];
  for (let i = start + 1; i < rows.length && rows[i]!.startsWith(indent + "  "); i++) stack.push(rows[i]!);
  // Anonymous callbacks can have a bare path instead of name (file:line:column).
  const bare = /^\s*(?:file:\/\/)?(.+?\.[cm]?[jt]sx?):(\d+):\d+\s*$/.exec(stack[0] ?? "");
  if (bare) return [{ path: bare[1]!, line: Number(bare[2]) }, ...framesOf(stack.slice(1))];
  // If the first frame is unreadable, the next frame is only its caller.
  return stack.length && framesOf([stack[0]!]).length ? framesOf(stack) : [];
}
/** Why one case failed: what it says of an assertion comes first, since a compared text may hold the words of any other error. */
function caseClass(text: string): FailureClass {
  const at = /^[^\s:]+\.py:\d+: ([\w.]+)$/gm;
  const python = [...text.matchAll(at)].pop()?.[1]; // the error pytest names below the failing line
  if (python === "AssertionError" || (python === "Failed" && /DID NOT RAISE/.test(text))) return "assertion";
  if (!python && /^\s*\S+_test\.go:\d+: /m.test(text) && !/^panic: /m.test(text)) return "assertion";
  if (!python && ASSERTED.test(text)) return "assertion";
  const read = failureClassOf(python ? text.split("\n").filter((l) => /^E\s/.test(l) || at.test(l)).join("\n") : text);
  return read === "assertion" ? "crash" : read;
}
function goCases(output: string): FailingCase[] | null {
  const said = new Map<string, string>(), failed: string[] = [];
  for (const l of output.split("\n")) {
    if (!l.startsWith("{")) continue;
    let e: { Action?: string; Test?: string; Output?: string };
    try { e = JSON.parse(l) as typeof e; } catch { return null; }
    if (!e.Test) continue;
    if (e.Action === "output") said.set(e.Test, (said.get(e.Test) ?? "") + (e.Output ?? ""));
    if (e.Action === "fail") failed.push(e.Test);
  }
  const own = failed.filter((t) => !failed.some((x) => x.startsWith(`${t}/`)));
  return own.length === 0 ? null : own.map((id) => ({ id, cls: caseClass(said.get(id) ?? ""), frames: framesOf((said.get(id) ?? "").split("\n")), text: said.get(id) ?? "" }));
}
/** The failing cases one run printed, each with its own class and places; [] when the output splits into none. */
export function failingCases(runner: string, raw: string): FailingCase[] {
  const output = stripAnsi(raw);
  if (runner === "go") return goCases(output) ?? [];
  let lines = output.split("\n");
  const listed = lines.findIndex((l) => /^\u2716 failing tests:/.test(l));
  if (listed >= 0) lines = lines.slice(listed + 1); // node prints every failure again, with its stack, at the end
  const blocks: { id: string; lines: string[] }[] = [];
  const tap = new Map<string[], boolean>(); // the cases of a TAP report, and whether each may count
  let open: { id: string; lines: string[] } | null = null, above: string[] = [], inTap: string | null = null;
  for (const l of lines) {
    if (inTap !== null && open !== null) { // the block of a TAP failure: nothing in it opens another case, and nothing after it belongs to this one
      if (l !== `${inTap}...` && (l.trim() === "" || l.startsWith(inTap))) { open.lines.push(l); continue; }
      inTap = null; open = null;
      if (l.trim() === "...") continue;
    }
    const named = BELOW.exec(l);
    if (named) { if (named[1] === "fail" || named[2] === "\u2717") blocks.push({ id: named[3]!, lines: above }); above = []; open = null; continue; }
    if (/^[\w./@-]+\.[cm]?[jt]sx?:$/.test(l)) above = []; else above.push(l);
    const head = HEADS.map((re) => re.exec(l)).find(Boolean);
    if (head) { open = { id: head[1]!.trim(), lines: [] }; blocks.push(open); if (TAP_HEAD.test(l)) tap.set(open.lines, !TAP_TODO.test(l)); }
    else if (ENDS.test(l)) open = null;
    else if (open) { if (open.lines.length === 0) inTap = tap.has(open.lines) ? (/^(\s*)---$/.exec(l)?.[1] ?? null) : null; open.lines.push(l); }
  }
  const bun = /^Ran \d+ tests? across \d+ files?\./m.test(output);
  return blocks.filter((b) => (bun ? true : b.lines.some((l) => l.trim() !== "")) && !b.lines.some((l) => /failureType: '(?:subtestsFailed|hookFailed)'/.test(l))).map((b) => {
    const text = b.lines.join("\n");
    const spec = /^\u2716 (.+?)(?:\s+\([\d.]+ms\))?$/m.exec(text)?.[1];
    return { id: runner === "pytest" ? b.id.replace(/^([^[]*)/, (x) => x.replace(/\./g, "::")) : spec ?? b.id, cls: tap.get(b.lines) && tapAsserted(b.lines) ? "assertion" : caseClass(text), frames: framesOf(b.lines), text };
  });
}
/** Whether what a program printed holds a test that ran and failed on what it asserts, whichever runner printed it: go says so in lines of its own when it prints no JSON. */
export function failedOnAssertion(raw: string): boolean {
  const go = stripAnsi(raw).split(/^(?=\s*--- FAIL: )/m).filter((x) => /^\s*--- FAIL: /.test(x)).map((x) => x.split(/^(?:FAIL|ok)\b/m)[0]!);
  return go.some((x) => caseClass(x) === "assertion") || [...failingCases("", raw), ...(goCases(stripAnsi(raw)) ?? [])].some((c) => c.cls === "assertion");
}

// ---- what a failure says is missing ----------------------------------------------------------------------------------------------------------------------
const MISSING: readonly RegExp[] = [
  /[Ee]xport named ['"`]([^'"`]+)['"`]/g, /cannot import name ['"]([^'"]+)['"]/g, /has no attribute ['"]([^'"]+)['"]/g, /name ['"]([^'"]+)['"] is not defined/g,
  /([\w$.]+)\)? is not (?:a (?:function|constructor)|defined)\b/g, /\bundefined: ([\w.]+)/g, /has no field or method (\w+)/g, /symbol:\s+(?:method|class|variable) (\w+)/g,
  /cannot find (?:function|value|type|method)[^`'"\n]*[`'"](\w+)/g, /No module named ['"]?([\w.]+)/g, /Cannot find (?:module|package) ['"]([^'"]+)['"]/g,
  /(?:unknown|unrecognized|no such) (?:sub)?command:? ['"`]?([\w:-]+)/gi, /invalid choice: ['"]?([\w:-]+)/gi, /(?:unknown|unrecognized) (?:option|flag|arguments?):? ['"`]?-*([\w:-]+)/gi,
];
/** The names a failure says are not there. */
export const missingNames = (text: string): string[] => [...new Set([...MISSING, ...CALL_DOES_NOT_FIT /* read when called: check_result.ts and this file load each other */].flatMap((re) => [...text.matchAll(re)].map((m) => m[1]!.split(/[./]/).filter((x) => x !== "" && !/^[jt]sx?$/.test(x)).pop() ?? "")).filter((x) => x !== ""))];

// ---- the names of the change -----------------------------------------------------------------------------------------------------------------------------
/** The kinds of thing a sentence names: a word beside one of them is a name of code. */
const KIND = "functions?|methods?|class(?:es)?|commands?|subcommands?|flags?|options?|routes?|endpoints?|fields?|propert(?:y|ies)|helpers?|modules?|types?|interfaces?|components?|hooks?|constants?|variables?|parameters?|arguments?|exports?|symbols?|scripts?|structs?|enums?";
/** Whether the task writes `sym` as a code name: in a call, in a code span, as part of a dotted or cased name, as a flag or a route, or beside a word that says
 *  what kind of thing it is. A plain word of a sentence is not one: "round to two decimals" names no function `round`. */
export function taskNames(task: string, sym: string): boolean {
  const s = escapeRegex(sym), word = `(?<![\\w$])${s}(?![\\w$])`;
  if (!new RegExp(word).test(task)) return false;
  if (/[a-z0-9$][A-Z]|_|\$|\d/.test(sym)) return true; // a cased name is no word of a sentence
  if ([...task.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)].some((m) => new RegExp(word).test(m[0]))) return true;
  return new RegExp(`${word}\\(|(?<=[\\w$)](?:\\.|::|#))${s}(?![\\w$])|${word}(?=(?:\\.|::)[A-Za-z_$])|(?<![\\w$])--?${s}(?![\\w$])|(?<![\\w$./])/${s}(?![\\w$])`).test(task)
    || new RegExp(`\\b(?:${KIND})\\s+(?:is\\s+)?(?:(?:named|called)\\s+)?["']?${word}|${word}["']?\\s+(?:${KIND})\\b|\\b(?:named|called|def|function|class|import|export)\\s+["']?${word}`, "i").test(task);
}
/** One changed source file outside the tests: its text on the base commit (null when the change adds it) and on the change (null when the change removes it). */
export interface ChangedFile { path: string; base: string | null; head: string | null }
/** The change as this module reads it. `symbols`: the names it declares or modifies (check_result.ts changedSymbols). */
export interface ChangeNames {
  files: readonly ChangedFile[];
  kept: string[];
  invented: string[];
  /** Kept because the base commit declares it. */
  modified: string[];
  /** The task without the words that name no symbol (taskText). */
  task: string;
  /** The names of the changed code, as the base commit has them, that the task writes as code names: what it asks about. */
  asked: string[];
  everyPlace?: true; // the reading of the task says every place is meant: no function is stray
  /** For each thing a changed file declares, the names its text uses. */
  uses: ReadonlyMap<string, ReadonlySet<string>>;
  /** The asked functions the task writes with their parameters (writtenCalls). */
  written: ReadonlyMap<string, Written>;
}
const lastPart = (s: string): string => s.split(/[^\w$]+/).filter(Boolean).pop() ?? s;
const FILE_NAME = /(?<![\w$])[\w./@-]*[\w-]\.(?:[cm]?[jt]sx?|py|go|rs|java|kts?|scala|cs|rb|php|swift|c|cc|cpp|h|hpp|lua|exs?|sh|json|ya?ml|toml|html?|css|md|txt)(?![\w$(])/g;
/** The task as its symbols are read: the name of a file that was there says where to work, and a plain word between the brackets of a call is a parameter. */
const taskText = (task: string, files: readonly ChangedFile[]): string =>
  task.replace(FILE_NAME, (m) => (files.some((f) => f.base === null && (f.path === m || f.path.endsWith(`/${m.replace(/^\.\//, "")}`) || f.path === m.replace(/^\.\//, ""))) ? m : " "))
    .replace(/(?<=[\w$])\(([^()\n]*)\)/g, (_, args: string) => `(${args.replace(/(?<![\w$."'`])[a-z]+(?![\w$."'`(])/g, " ")})`);
/** The names a Python file sets at its edge, and a Go package's constants and variables, that now have another value: no declaration reader sees one. */
function changedValues(f: ChangedFile): string[] {
  const go = f.path.endsWith(".go"); if ((!go && !f.path.endsWith(".py")) || f.base === null || f.head === null) return [];
  const read = (src: string): Map<string, string> => {
    const code = codeText(src, f.path), out = new Map<string, string>();
    for (const m of code.matchAll(go ? /^(?:(?:const|var)[ \t]+|\t)([A-Za-z_]\w*)(?:[ \t]+[\w.[\]*]+)?[ \t]*=(?!=)/gm : /^([A-Za-z_]\w*)\s*(?::[^=\n]+)?=(?!=)/gm)) {
      if (go && m[0].startsWith("\t") && !/^(?:const|var) \([^)]*$/m.test(code.slice(0, m.index).split(/^\)/m).pop()!)) continue; // an indented one belongs to a const or var block
      const from = m.index + m[0].length; out.set(m[1]!, src.slice(from, expressionEnd(code, from)));
    }
    return out;
  };
  const was = read(f.base);
  return [...read(f.head)].filter(([n, v]) => was.has(n) && was.get(n) !== v).map(([n]) => n);
}
/** PROOF-REACH: whether a check that names nothing of the change may count by what its names call. LOKI_E10_PROOF_REACH=0 keeps only a check that names a changed
 *  symbol, and LOKI_E10_PROOF_GO_PKG=0 does so for a Go test of the same package. */
const reachCounts = (test: string): boolean => proofReachOn() && (!test.endsWith(".go") || proofGoPkgOn());
/** Whether what is declared under `from` uses `to`, itself or through the changed code. */
function usesName(c: ChangeNames, from: string, to: string): boolean {
  const seen = new Set([from]), work = [from];
  for (let n = work.pop(); n !== undefined; n = work.pop()) for (const x of c.uses.get(n) ?? []) { if (x === to) return true; if (!seen.has(x) && c.uses.has(x)) { seen.add(x); work.push(x); } }
  return false;
}
/** Whether the task speaks of a name in any form of its words: "--version" for "the version", "/users" for "a user". */
function speaksOf(task: string, name: string): boolean {
  const text = task.toLowerCase(), words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  return words.length === 0 ? task.includes(name) : words.some((w) => (w.length < 5 ? new RegExp(`(?<![a-z])${w}(?:s|es|ed|ing)?(?![a-z])`).test(text) : text.includes(w.slice(0, Math.max(4, w.length - 2)))));
}
/** Whether every word of a name stands in the task as it is. */
export const saysName = (task: string, name: string): boolean => { const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2); return words.length > 0 && words.every((w) => new RegExp(`(?<![a-z0-9])${w}(?![a-z0-9])`, "i").test(task)); };
/** The routes, flags and commands a text asks for that only the change's code writes and the task does not speak of. `run`: whether the text starts a program. */
function madeUpWords(c: ChangeNames, text: string, run: boolean): string[] {
  const has = (side: "base" | "head", w: string): boolean => c.files.some((f) => f[side] !== null && new RegExp(`["'\`]${escapeRegex(w)}(?:["'\`=/?:]|$)`, "m").test(f[side]!));
  const found = [...text.matchAll(/(?:\$\{[^}]*\}|["'`]|:\d+)(\/[A-Za-z][\w-]*)/g), ...text.matchAll(/(?<![\w$-])(--?[A-Za-z][\w-]*)/g), ...(run ? text.matchAll(/(?<=[[(,]\s*)["'`]([A-Za-z][\w:-]*)["'`]|(?<=\s)([a-z][\w:-]*)(?=\s|$)/g) : [])].map((m) => (m[1] ?? m[2])!);
  return [...new Set(found)].filter((w) => has("head", w) && !has("base", w) && !speaksOf(c.task, w));
}
/** A task that speaks of a setting: a switch the change adds may be what it asks for. */
const ASKS_SWITCH = /environ|\benv\b|variable|flag|switch|setting|option|config|toggl|enabl|disabl|\bturn(?:ed|s)? o(?:n|ff)\b|\bopt\b|overrid|custom|choos|\bmode\b|debug|feature|rollout|experiment|default/i;
const KNOWN_SWITCH = /^(?:NO_COLOR|FORCE_COLOR|GITHUB_ACTIONS)$/, UNSETS = /\bdel(?:ete)?\b|delenv|unset|remove_var|\.pop\(/i;
/** The environment switches a failing case turns on before it asks, that only the change reads and the task does not speak of: what the case shows holds only behind them.
 *  Only an on/off switch counts. A value (a path, a token, a mode) is how a test sets a scene, and a switch that is on unless it is turned off holds nothing back. */
function madeUpSwitches(c: ChangeNames, s: Source, from: number, to: number): string[] {
  if (c.asked.length === 0 || ASKS_SWITCH.test(c.task)) return [];
  const lines = s.raw.slice(from - 1, to).filter((l) => /env/i.test(l)), texts = (side: "base" | "head"): string[] => c.files.flatMap((f) => (f[side] === null ? [] : [blankComments(f[side]!, f.path)]));
  return [...new Set(lines.join("\n").match(/(?<![\w$])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?![\w$])/g) ?? [])].filter((w) => {
    const word = new RegExp(`(?<![\\w$])${w}(?![\\w$])`);
    if (KNOWN_SWITCH.test(w) || word.test(c.task) || texts("base").some((t) => word.test(t))) return false;
    const sets = `${word.source}["'\`]?\\]?\\s*(?:=(?!=)|:)|(?:set_?env|stubEnv|putenv|set_var)\\(\\s*["'\`]${w}["'\`]\\s*,`, last = lines.filter((l) => word.test(l) && (UNSETS.test(l) || new RegExp(sets, "i").test(l))).pop();
    if (last === undefined || UNSETS.test(last) || !new RegExp(`(?:${sets})\\s*["'\`]?(?:1|true|on|yes)(?![\\w.])`, "i").test(last)) return false;
    const reads = texts("head").flatMap((t) => t.split("\n")).filter((l) => /env/i.test(l) && word.test(l)).map((l) => l.replace(new RegExp(`^\\s*(?:(?:export\\s+)?(?:const|let|var)\\s+)?${w}\\s*(?::[^=]+)?=(?!=)`), ""));
    const asks = new RegExp(`${w}["'\`\\])]*(?:,\\s*(?:None|["'](?:0|false|off|no)?["'])\\s*\\))?\\s*(?:={2,3}\\s*["'\`]?(?:1|true|on|yes)\\b|\\?(?![.?])|&&)|\\bif\\b.*${w}["'\`\\])]*\\s*(?:[:{)]|else\\b|$)`, "i");
    return reads.length > 0 && reads.every((l) => l.split(word).length === 2 && !/!|\bnot\b|\bunless\b/.test(l) && asks.test(l));
  });
}
const RUNS_PROGRAM = /\b(?:exec\w*|spawn\w*|run\w*|Popen|check_output|check_call|Command|invoke)\s*\(/;
/** A name that is only looked at: its text, its kind, or how many parameters it has, and never what it gives. */
const LOOKED_BEFORE = /(?:\b(?:String|repr|str|type|callable|dir|vars|id|inspect\.\w+)\s*\(|\btypeof\s+|\$\{)\s*(?:[\w$]+\??\.)*$/, LOOKED_AFTER = /^\s*\??\.\s*(?:length|name|toString|__\w+__)(?![\w$])/;
const isFunction = (c: ChangeNames, name: string): boolean => { const n = escapeRegex(name); return c.files.some((f) => new RegExp(`\\b(?:function\\s*\\*?|def|class|fn|fun|func(?:\\s*\\([^)]*\\))?)\\s+${n}(?![\\w$])|(?<![\\w$.])${n}\\s*(?::[^=\\n]+)?=\\s*(?:async\\s*)?(?:function\\b|\\([^()]*\\)\\s*(?::[^={\\n]+)?=>|[\\w$]+\\s*=>)`).test(f.head ?? "")); };
/** The kept names that say nothing of what was asked (Candidate.rests_on.beside). `used`: the names some place does more with than look at; `all`: every name the check holds. */
const besideOf = (c: ChangeNames, kept: readonly string[], used: ReadonlySet<string>, all: ReadonlySet<string>): string[] => kept.filter((k) => {
  const n = lastPart(k);
  if (!used.has(n) && isFunction(c, n)) return true;
  return c.asked.length > 0 && !c.asked.some((a) => a === n || all.has(a) || usesName(c, a, n) || usesName(c, n, a)) && !taskNames(c.task, n);
});
/** The parts between the bracket at `open` and the one that closes it, as offsets, and where that is; null when nothing closes it. */
function bracketed(code: string, open: number): { parts: [number, number][]; end: number } | null {
  const parts: [number, number][] = []; let depth = 0, from = open + 1;
  for (let i = open; i < code.length; i++) {
    const ch = code[i]!;
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) { if (--depth === 0) { parts.push([from, i]); return { parts, end: i }; } }
    else if (ch === "," && depth === 1) { parts.push([from, i]); from = i + 1; }
  }
  return null;
}
/** A task that speaks of what else a function takes, and one that speaks of a call with something left out or of a bad input: another number of arguments may be what it asks for. */
const ASKS_MORE = /option|default|argument|param|overload|signature|keyword|variadic|accept|\btak(?:es?|ing)\b|\bpass|third|extra|additional|\b(?:any|many|several|more|given)\b|number of|how many|configur|custom|choos|support|allow/i;
const ASKS_FEWER = /omit|missing|without|undefined|\b(?:null|none|nil|one|only|single|fewer|NaN)\b|absent|empty|left out|partial|curr(?:y|ied)|throw|rais|reject|error|valid|crash|fail|\bcall|\bnot an? /i;
/** How the task writes a function: how many parameters, and whether a call with more or with fewer is one nobody asked for. */
interface Written { params: number; more: boolean; fewer: boolean }
/** The asked functions the task writes with their parameters, `name(a, b)`, when the base commit declares just those and none may be left out. */
function writtenCalls(asked: readonly string[], files: readonly ChangedFile[], said: string, task: string): Map<string, Written> {
  const out = new Map<string, Written>(), partsOf = (t: string, open: number): string[] | null => bracketed(t, open)?.parts.map(([a, b]) => t.slice(a, b).trim()).filter((x) => x !== "") ?? null;
  for (const n of asked) {
    const e = escapeRegex(n), written = [...said.matchAll(new RegExp(`(?<![\\w$.:#])${e}\\(`, "g"))].map((m) => partsOf(said, m.index + m[0].length - 1)).filter((x) => x === null || x.length > 0);
    const params = written.find((x) => x !== null && x.every((p) => /^[A-Za-z_$][\w$]*$/.test(p)));
    if (!params || written.some((x) => x?.length !== params.length)) continue;
    const re = new RegExp(`(?:\\b(?:function\\s*\\*?|def|fn|fun|func)\\s*(?<![\\w$])${e}\\s*|^[ \\t]*(?:export\\s+)?(?:const|let|var)\\s+${e}\\s*=\\s*(?:async\\s+)?(?:function\\s*\\*?\\s*[\\w$]*\\s*)?)\\(`, "gm");
    const declares = (side: "base" | "head"): (string[] | null)[] => files.flatMap((f) => { if (f[side] === null) return []; const code = codeText(f[side]!, f.path); return [...code.matchAll(re)].map((m) => partsOf(code, m.index + m[0].length - 1)); });
    const was = declares("base"), now = declares("head"), had = was[0], has = now[0];
    if (was.length !== 1 || now.length !== 1 || !had || !has || had.length !== params.length || had.some((p) => /[=?*/{]|\.\.\./.test(p))) continue;
    const named = (list: readonly string[]): string[] => list.map((p) => /[A-Za-z_$][\w$]*/.exec(p.replace(/^mut\s+/, ""))?.[0] ?? "").filter(Boolean), old = named(had), more = !ASKS_MORE.test(task) && !named(has).some((p) => !old.includes(p) && speaksOf(task, p));
    out.set(n, { params: params.length, more, fewer: more && !ASKS_FEWER.test(task) && !old.some((p) => p !== "a" && new RegExp(`(?<![\\w$])${escapeRegex(p)}(?![\\w$])`).test(task)) });
  }
  return out;
}
/** Whether everything a failure rests on calls `name` with another number of arguments than the task writes. False when one use of the name is no plain call, or cannot be counted. */
function calledOtherwise(w: Written | undefined, name: string, read: readonly { s: Source; code: string; raw: string }[]): boolean {
  let calls = 0;
  if (w && (w.more || w.fewer)) for (const q of read) for (const m of q.code.matchAll(new RegExp(`(?<![\\w$])${escapeRegex(name)}(?![\\w$])`, "g"))) {
    const before = q.code.slice(0, m.index), owner = /(?:^|[^\w$.])([\w$]+)\.$/.exec(before)?.[1], open = m.index + name.length + /^\s*/.exec(q.code.slice(m.index + name.length))![0].length;
    if (/\b(?:function|def|fn|func)\s*\*?\s*$/.test(before) || (/(?:\.|::|->)\s*$/.test(before) && (owner === undefined || q.s.bound.get(owner)?.name !== null)) || q.code[open] !== "(") return false;
    const b = bracketed(q.code, open), args = b?.parts.map(([x, y]) => q.raw.slice(x, y).trim()).filter((x) => x !== "") ?? [];
    if (!b || /^\s*\{/.test(q.code.slice(b.end + 1)) || args.some((x) => /^(?:\.\.\.|\*|\/)|\.\.\.$|\blambda\b/.test(x)) || args.length === w.params) return false;
    if (args.length > w.params ? !w.more : !w.fewer || !/\.[cm]?[jt]sx?$/.test(q.s.path)) return false; // elsewhere a call with too few does not run, or one value stands for several
    calls++;
  }
  return calls > 0;
}
/** The change's symbols split by what a check may rest on. kept: a changed file of the base commit declares it (a name that moved between them included), or the
 *  task writes it as a code name. invented: the rest. */
export function changeNames(declared: readonly string[], files: readonly ChangedFile[], said: string, reading?: import("./intent_card.ts").TaskReading): ChangeNames {
  const symbols = [...new Set([...declared, ...files.flatMap(changedValues)])], task = taskText(said, files);
  const has = (s: string, side: "base" | "head"): boolean => files.some((f) => f[side] !== null && declaresName(f.path, f[side]!, lastPart(s)));
  const modified = symbols.filter((s) => has(s, "base") || (!has(s, "head") && files.some((f) => f.base !== null && new RegExp(`(?<![\\w$])${escapeRegex(lastPart(s))}(?![\\w$])`).test(codeText(f.base, f.path))))); // a form no reader knows as a declaration, on neither commit: the base commit using the name is what is left
  const kept = symbols.filter((s) => modified.includes(s) || taskNames(task, lastPart(s)));
  const uses = new Map<string, Set<string>>();
  for (const f of files) if (f.head !== null) { const lines = codeText(f.head, f.path).split("\n"); for (const x of symbolSpans(f.path, f.head)) { const n = lastPart(x.name), at = uses.get(n) ?? new Set<string>(); for (const w of lines.slice(x.start - 1, x.end).join("\n").match(WORD) ?? []) if (w !== n) at.add(w); uses.set(n, at); } }
  const asked = [...new Set(files.flatMap((f) => (f.base === null ? [] : [...declaredNames(f.path, f.base)])))].filter((n) => taskNames(task, n));
  return { files, kept, invented: symbols.filter((s) => !kept.includes(s)), modified, task, asked, uses, written: writtenCalls(asked, files, said, task), ...(reading?.every_place?.value === true ? { everyPlace: true as const } : {}) };
}
/** Whether a name a test reads out of a changed module is one the change made up: that file did not have it before, and the task does not name it. */
const newIn = (c: ChangeNames, f: ChangedFile, name: string): boolean =>
  f.head !== null && !c.kept.some((k) => lastPart(k) === name) && !taskNames(c.task, name) && new RegExp(`(?<![\\w$])${escapeRegex(name)}(?![\\w$])`).test(f.head) && !(f.base !== null && new RegExp(`(?<![\\w$])${escapeRegex(name)}(?![\\w$])`).test(blankComments(f.base, f.path)));
/** Whether the base commit lacks a name of the change: a check of it has to fail with a stand-in for it too. */
const addedName = (c: ChangeNames, n: string): boolean => !c.modified.some((m) => lastPart(m) === lastPart(n)) && c.files.some((f) => f.head !== null && (declaresName(f.path, f.head, lastPart(n)) || (f.base === null && moduleToken(f.path) === lastPart(n))));
/** Whether a name a failure says is missing is one the task asked for or the base commit has: false when the change made it up, null when it is neither (a package, a file). */
const askedFor = (c: ChangeNames, n: string): boolean | null =>
  c.kept.some((k) => lastPart(k) === n) || taskNames(c.task, n) ? true : c.invented.some((s) => lastPart(s) === n) || c.files.some((f) => newIn(c, f, n) || (f.base === null && moduleToken(f.path) === n)) ? false : null;
/** Whether the change adds a member of that name to an object or a class of a changed file. */
const newMember = (c: ChangeNames, name: string): boolean => {
  const re = new RegExp(`(?:^|[{,;])\\s*(?:(?:async|static|get|set|public|readonly)\\s+)*["']?${escapeRegex(name)}["']?\\s*(?::|=(?!=)|\\([^()]*\\)\\s*(?::[^{=\\n]+)?\\{)`, "m");
  return c.files.some((f) => re.test(f.head ?? "") && newIn(c, f, name)) && !c.files.some((f) => declaresName(f.path, f.base ?? "", name));
};

// ---- the statement and what it rests on -------------------------------------------------------------------------------------------------------------------
/** The test side of a repository: the text of one file of the change's commit, or null when it has none, and whether a path is on the test side. */
export interface TestFiles { read: (path: string) => string | null; isTestSide: (path: string) => boolean; /** Whether `name` of the file the change adds at `path` is a second one: the base commit declares it elsewhere, and no product code loads that file. */ isSecond?: (path: string, name: string) => boolean }
export interface Rests { statement: { text: string; line: number } | null; rests_on: Candidate["rests_on"]; path: string | null }
interface Source { path: string; raw: string[]; code: string[]; whole: string; spans: Span[]; cases: [number, number][] | null; assigned: Assigned[]; bound: Map<string, Binding> }
interface Piece { src: Source; from: number; to: number; at: number } // lines [from, to] of a file, 1-based, read in the region of line `at`

export const WORD = /[A-Za-z_$][\w$]*/g;
const NO_NAMES = new Set("if else for while do switch case return function const let var val final auto mut async await new typeof instanceof in of not and or is None True False null undefined true false this self cls super def class func fn fun lambda with as try except catch finally raise throw throws import from export default yield delete void assert expect test it describe t nil range defer go match loop pub use package public private protected static".split(" "));
const indentOf = (l: string): number => /^[ \t]*/.exec(l)![0].length;
const depthOf = (s: string): { net: number; low: number } => { let net = 0, low = 0; for (const ch of s) { if ("([{".includes(ch)) net++; else if (")]}".includes(ch)) { net--; low = Math.min(low, net); } } return { net, low }; };

const sourceOf = (path: string, raw: string, whole: string): Source => ({ path, raw: raw.split("\n"), code: whole.split("\n"), whole, spans: symbolSpans(path, raw), cases: caseLines(path, raw), assigned: assignmentsIn(whole), bound: bindingsOf(path, raw) });
class Reader {
  private readonly sources = new Map<string, Source | null>();
  constructor(private readonly test: string, private readonly files: TestFiles) {}
  source(path: string): Source | null {
    if (!this.sources.has(path)) { const t = this.files.read(path); this.sources.set(path, t === null ? null : sourceOf(path, blankComments(t, path), codeText(t, path))); }
    return this.sources.get(path)!;
  }
  /** The repository's file a printed path means, when it is on the test side: the path itself, the test file, or the path below one of the test's directories. */
  testSide(printed: string): Source | null {
    const p = printed.replace(/^\.\//, ""), tries = [p];
    if (this.test === p || this.test.endsWith(`/${p}`) || p.endsWith(`/${this.test}`)) tries.unshift(this.test);
    for (let d = posix.dirname(this.test); d !== "." && d !== "/"; d = posix.dirname(d)) tries.push(posix.join(d, p));
    const hit = tries.find((x) => (x === this.test || this.files.isTestSide(x)) && !/(^|\/)node_modules\//.test(x) && this.source(x) !== null);
    return hit === undefined ? null : this.source(hit);
  }
}
/** The lines of the case, or else the function, that holds a line; the whole file when neither does. */
function regionOf(s: Source, line: number): [number, number] {
  const cases = s.cases?.filter(([a, b]) => a <= line && line <= b);
  if (cases?.length) return cases[0]!;
  const around = s.spans.filter((x) => !x.container && x.start <= line && line <= x.end).sort((a, b) => b.end - b.start - (a.end - a.start))[0];
  if (!around) return [1, s.raw.length];
  let from = around.start;
  while (from > 1 && /^\s*@/.test(s.code[from - 2]!)) from--; // the decorators of a Python test hold its parameters
  return [from, around.end];
}
/** The smallest run of whole lines around `line` whose brackets balance, with the block it opens and the headers it stands under. */
function statementOf(s: Source, line: number, lo: number, hi: number): { own: [number, number]; around: [number, number][] } {
  let a = line, b = line;
  for (;;) {
    const d = depthOf(s.code.slice(a - 1, b).join("\n"));
    if (d.low < 0) { if (a <= lo) break; a--; } else if (d.net > 0) { if (b >= hi) break; b++; } else break;
  }
  while (b < hi && /^\s*(?:\.|\?\.|&&|\|\||[+*?:](?!:))/.test(s.code[b] ?? "")) { b++; while (b < hi && depthOf(s.code.slice(a - 1, b).join("\n")).net > 0) b++; } // a chain goes on below
  while (a > lo && /^\s*(?:\.|\?\.)/.test(s.code[a - 1]!)) { a--; while (a > lo && depthOf(s.code.slice(a - 1, b).join("\n")).low < 0) a--; }
  if (/:\s*$/.test(s.code[b - 1]!)) while (b < hi && (s.code[b]!.trim() === "" || indentOf(s.code[b]!) > indentOf(s.code[a - 1]!))) b++; // `with raises(...):` failed for what its body did
  const around: [number, number][] = [];
  let ind = indentOf(s.code[a - 1]!);
  for (let k = a - 1; k >= lo; k--) {
    const l = s.code[k - 1]!;
    if (l.trim() === "" || indentOf(l) >= ind) continue;
    let from = k;
    while (from > lo && depthOf(s.code.slice(from - 1, k).join("\n").replace(/[{([]\s*$/, "")).low < 0) from--;
    if (/^\s*(?:\}\s*)?(?:catch|except|finally|else|elif)\b/.test(l)) while (from > lo && !(indentOf(s.code[from - 2]!) === indentOf(l) && /^\s*(?:try|if)\b/.test(s.code[from - 2]!))) from--; // what a caught error came from
    if (from > lo && /^\s*(?:catch|except|finally|else|elif)\b/.test(l)) from--;
    around.push([from, k]);
    ind = Math.min(indentOf(s.code[from - 1]!), indentOf(l));
    k = from;
  }
  if (lo > 1 || hi < s.code.length) { let h = lo; while (h < a && /^\s*@/.test(s.code[h - 1]!)) h++; if (h > lo) around.push([lo, h]); }
  return { own: [a, b], around };
}
/** The end of the expression that starts at `i`: its brackets are closed and the line does not go on. */
function expressionEnd(code: string, i: number): number {
  const lineAt = code.lastIndexOf("\n", i) + 1, header = /^\s*(?:\}?\s*else\s+)?(?:if|for|while|switch|with)\b/.test(code.slice(lineAt, i));
  let depth = 0;
  for (let k = i; k < code.length; k++) {
    const c = code[k]!;
    if ("([{".includes(c)) { if (header && c === "{" && depth <= 0 && /^\{\s*(?:\n|$)/.test(code.slice(k, k + 40))) return k; depth++; }
    else if (")]}".includes(c)) { if (--depth < 0) return k; }
    else if (c === ";" && depth === 0) return k;
    else if (c === "\n" && depth === 0) {
      const next = code.slice(k + 1).trimStart()[0] ?? "";
      if (!/(?:[=(,+*/&|.?<-]|=>|\\)\s*$/.test(code.slice(i, k)) && !".?&|+".includes(next === "" ? " " : next)) return k;
    }
  }
  return code.length;
}
const ASSIGNS: readonly RegExp[] = [
  /\b(?:const|let|var|val|final|auto)\s+(?:mut\s+)?([^=;]{1,300}?)(?<![=!<>+\-*/%&|^:])=(?![=>])/g,
  /(?:^|[;{}])[ \t]*(?:self\.|this\.)?([A-Za-z_$][\w$.,\t *&<>[\]"']*?)\s*(?::(?!=)[^=\n;(){}]+?)?\s*(?::=|(?:[+\-*/|&^%]|\/\/|\*\*)?=)(?![=>])/gm,
  /\bfor\s*(?:await\s*)?\(?\s*(?:const|let|var|final)?\s*([^;\n]*?)\s+(?:of|in)\s+/g,
  /(?:^|[(\s,])([A-Za-z_]\w*(?:\s*,\s*\w+)*)\s*:=/gm,
];
interface Assigned { names: string[]; from: number; to: number } // offsets of the value in the code text
function assignmentsIn(code: string): Assigned[] {
  const out: Assigned[] = [];
  for (const re of ASSIGNS) for (const m of code.matchAll(re)) out.push({ names: [...new Set((m[1]!.match(WORD) ?? []).filter((n) => !NO_NAMES.has(n)))], from: m.index + m[0].length, to: expressionEnd(code, m.index + m[0].length) });
  for (const m of code.matchAll(/\bwith\s+([\s\S]{1,300}?)\s+as\s+([A-Za-z_]\w*)\s*[,:)]/g)) out.push({ names: [m[2]!], from: m.index + m[0].indexOf(m[1]!), to: m.index + m[0].indexOf(m[1]!) + m[1]!.length });
  return out;
}
/** Whether an assignment inside one case or function sets a name other cases see: it is at the edge of the file, on the object of the class, or it declares nothing. */
function setsOuter(s: Source, x: Assigned): boolean {
  const lead = s.whole.slice(s.whole.lastIndexOf("\n", x.from - 1) + 1, x.from);
  if (!/^\s/.test(lead) || /(?:^|[^\w$])(?:self|this|cls)\./.test(lead)) return true;
  return s.path.endsWith(".py") ? x.names.some((n) => new RegExp(`^\\s+(?:global|nonlocal)\\b.*(?<![\\w])${escapeRegex(n)}(?![\\w])`, "m").test(s.whole)) : !/(?:^|[^\w$])(?:const|let|var|val|final|auto)\s|:=/.test(lead);
}
/** The lines of the function a file declares under `name`, or null. */
function declared(s: Source, name: string): [number, number] | null {
  const n = escapeRegex(name), re = new RegExp(`(?:\\b(?:function\\s*\\*?|def|fn|fun|class)\\s+|\\bfunc\\s+(?:\\([^)]*\\)\\s*)?)${n}(?![\\w$])|^\\s+(?:[\\w<>\\[\\],.]+\\s+)+${n}\\s*\\([^;{}]*\\)\\s*(?:throws[\\w\\s,.]+)?\\{`);
  const at = s.code.findIndex((l) => re.test(l));
  if (at < 0) return null;
  let end = at + 1;
  if (s.path.endsWith(".py")) while (end < s.code.length && (s.code[end]!.trim() === "" || indentOf(s.code[end]!) > indentOf(s.code[at]!) || /^\s*\)/.test(s.code[end]!))) end++;
  else { while (end < s.code.length && !s.code.slice(at, end).join("\n").includes("{")) end++; while (end < s.code.length && depthOf(s.code.slice(at, end).join("\n")).net > 0) end++; }
  return [at + 1, end];
}
interface Binding { name: string | null; module: string } // name null: the whole module
/** What the imports of a test file bind: the local name to the name the module gives it. */
function bindingsOf(path: string, text: string): Map<string, Binding> {
  const out = new Map<string, Binding>();
  const list = (names: string, module: string, sep: RegExp): void => { for (const part of names.split(",")) { const [a, b] = part.trim().replace(/^type\s+/, "").split(sep).map((x) => x.trim()); if (a && /^[\w$]+$/.test(a)) out.set(b || a, { name: a, module }); } };
  for (const m of text.matchAll(/^[ \t]*import\s+(?:type\s+)?([^;"'()]*?)\s*from\s*["']([^"']+)["']/gm)) {
    const named = /\{([^}]*)\}/.exec(m[1]!), star = /\*\s+as\s+([\w$]+)/.exec(m[1]!), dflt = /^([\w$]+)/.exec(m[1]!);
    if (named) list(named[1]!, m[2]!, /\s+as\s+/);
    if (star) out.set(star[1]!, { name: null, module: m[2]! });
    if (dflt) out.set(dflt[1]!, { name: "default", module: m[2]! });
  }
  for (const m of text.matchAll(/\b(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)(?:\.([\w$]+))?/g)) {
    if (m[1]!.startsWith("{")) list(m[1]!.slice(1, -1), m[2]!, /\s*:\s*/); else out.set(m[1]!, { name: m[3] ?? null, module: m[2]! });
  }
  if (!path.endsWith(".py")) return out;
  for (const m of text.matchAll(/^[ \t]*from\s+([\w.]+)\s+import\s+(\([^)]*\)|[^\n]+)/gm)) list(m[2]!.replace(/[()\\]/g, " ").replace(/\s+/g, " "), m[1]!, / as /);
  for (const m of text.matchAll(/^[ \t]*import\s+([\w.]+)(?:\s+as\s+(\w+))?/gm)) out.set(m[2] ?? m[1]!.split(".")[0]!, { name: null, module: m[1]! });
  return out;
}
const moduleName = (m: string): string => m.replace(/\.[cm]?[jt]sx?$/, "").split(/[./]/).filter(Boolean).pop() ?? m;
const sharesModule = (f: ChangedFile, module: string): boolean => moduleToken(f.path) === moduleName(module);

const MODULE_FILES = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".py", "/index.ts", "/index.js", "/__init__.py"];
/** An unchanged test is not independent when the change supplies its expected value or
 *  its example data. Use the same source, import and assignment readers as restsOf. In a
 *  standalone comparison, withhold ambiguous expectations instead of inferring intent
 *  from a helper's name or location. This never turns a red test into proof. */
export function oldTestIndependent(test: string, o: { change: ChangeNames; files: TestFiles }, globals: ReadonlySet<string>, touched: Iterable<string> = [], program?: string): boolean {
  const raw = o.files.read(test);
  if (!raw || raw.length > 200_000) return false;
  const code = codeText(raw, test), text = blankComments(raw, test);
  const js = /\.[cm]?[jt]sx?$/.test(test), py = test.endsWith(".py"), rust = test.endsWith(".rs");
  const bound = bindingsOf(test, text), assignments = assignmentsIn(code);
  // A fixture is part of what the test checks, even when it lives beside the product.
  const paths = [...touched], data = paths.filter((p) => !/\.(?:[cm]?[jt]sx?|py|go|rs)$/.test(p));
  if (data.some((p) => p !== program && text.includes(posix.basename(p))) ||
      data.length && /\b(?:readFile(?:Sync)?|ReadFile|read_text|read_bytes|open|include_str!|include_bytes!)\s*\(/.test(code)) return false;
  const literal = (s: string): boolean => {
    if (!s || s.length > 8192) return false;
    if (py && /^(True|False|None)$/.test(s)) return true;
    try { Bun.JSON5.parse(s); return true; } catch { return false; }
  };
  const altered = new Set(o.change.files.flatMap(changedValues));
  // A Go test can read a package constant with no import, and Python can rename one.
  if (py || test.endsWith(".go")) {
    for (const [local, b] of bound) if (b.name && altered.has(b.name)) altered.add(local);
    if ((code.match(WORD) ?? []).some((w) => altered.has(w))) return false;
  }
  // Walk assignments in the test, so a local variable cannot hide a changed input.
  const dependsOn = (matches: (name: string) => boolean) => {
    const seen = new Set<string>();
    return (expression: string): boolean => {
      const pending = [...(expression.match(WORD) ?? [])];
      for (let name = pending.pop(); name; name = pending.pop()) {
        if (seen.has(name)) continue;
        if (seen.size >= 400 || matches(name)) return true;
        seen.add(name);
        for (const a of assignments) if (a.names.includes(name)) pending.push(...(code.slice(a.from, a.to).match(WORD) ?? []));
      }
      return false;
    };
  };
  if (py || test.endsWith(".go") || js) {
    // A comparison can take its expected value from an edited function, including
    // a renamed import or a constant computed from another constant.
    const changed = new Set([...o.change.modified, ...o.change.invented, ...altered].map(lastPart));
    const fromChange = dependsOn((local) => {
      const name = bound.get(local)?.name ?? local;
      return changed.has(name) || o.change.uses.has(name) && [...changed].some((n) => usesName(o.change, name, n));
    });
    for (const m of code.matchAll(/(?:!==?|===?)\s*/g)) {
      const left = text.slice(code.lastIndexOf("\n", m.index) + 1, m.index).split(/\b(?:assert|if)\b|;/).at(-1)!.trim().replace(/^\(\s*/, "");
      if (literal(left)) continue; // assert 40 == total(8,5)
      const from = m.index + m[0].length, right = code.slice(from, expressionEnd(code, from)).split(/\n|\s+\{|&&|\|\||\b(?:and|or)\b/)[0]!;
      if (fromChange(right)) return false;
    }
  }
  if (!js && !py && !rust) return true;
  const constant = (source: string, sets: Assigned[], name: string): string | undefined => {
    const found = sets.filter((a) => a.names.includes(name)), first = found[0];
    // The declaration and assignment readers can both find the same value.
    if (!first || found.some((a) => a.from !== first.from || a.to !== first.to)) return;
    const value = source.slice(first.from, first.to).trim();
    return literal(value) ? value : undefined;
  };
  const stable = (value: string): boolean => {
    if (literal(value)) return true;
    if (globals.has(value)) return !o.change.files.some((f) => /\b(?:globalThis|process\.env)\b/.test(f.head ?? ""));
    if (!/^[\w$]+$/.test(value)) return false;
    const b = bound.get(value);
    if (!b) return constant(text, assignments, value) !== undefined;
    if (!b.name || !(py || b.module.startsWith("."))) return false;
    // A constant imported from a file with no executable setup or transitive dependency.
    const path = py ? b.module.replace(/\./g, "/") + ".py" : posix.join(posix.dirname(test), b.module);
    const name = escapeRegex(b.name);
    for (const suffix of py ? [""] : MODULE_FILES) {
      const source = o.files.read(path + suffix);
      if (source === null) continue;
      if (o.change.files.some((f) => f.path === path + suffix)) return false;
      const stmt = blankComments(source, path + suffix).trim().replace(/;\s*$/, "");
      const expr = new RegExp("^(?:" + (py ? "" : "export\\s+const\\s+|(?:module\\.)?exports\\.") + ")" + name + "\\s*=\\s*(.+)$").exec(stmt)?.[1];
      return !!expr && literal(expr);
    }
    return false;
  };
  // Test inputs can change via a second imported value even with a constant expectation.
  if (js) {
    if (/\b(?:globalThis|process\.env)\b/.test(code) && o.change.files.some((f) => /\b(?:globalThis|process\.env)\b/.test(f.head ?? ""))) return false;
    const body = code.replace(/\bimport\s+[^;"']*?\s+from\s+["'][^"']*["']|\b(?:const|let|var)\s+(?:\{[^}]*\}|[\w$]+)\s*=\s*require\s*\([^)]*\)(?:\.[\w$]+)?/g, "");
    // An imported function can also supply a different input to another function.
    const changedInput = dependsOn((name) => {
      const from = bound.get(name);
      return !!from && (from.module.startsWith(".") || o.change.files.some((f) => sharesModule(f, from.module))) && !stable(name);
    });
    for (const [local, b] of bound) {
      const targets = o.change.files.filter((f) => sharesModule(f, b.module));
      if (!targets.length && !b.module.startsWith(".")) continue;
      const use = new RegExp("(?<![\\w$])" + escapeRegex(local) + "(?![\\w$])", "g");
      let data = false;
      for (const m of body.matchAll(use)) {
        const start = m.index + local.length, call = /^\s*(?:\.[\w$]+\s*)*\(/.exec(body.slice(start));
        if (!call) { data = true; continue; }
        const open = start + call[0].length - 1, args = bracketed(body, open);
        if (!args || changedInput(body.slice(open + 1, args.end))) return false;
      }
      if (!data) continue;
      // An unchanged literal beside a function does not become a changed fixture.
      for (const f of targets) {
        const before = b.name && f.base && constant(f.base, assignmentsIn(codeText(f.base, f.path)), b.name);
        if (!before || !b.name || !f.head || before !== constant(f.head, assignmentsIn(codeText(f.head, f.path)), b.name)) return false;
      }
    }
  }
  // The printed failure may be one of several checks on the same source line.
  // Read complete argument lists, ignoring commas in nested calls, comments and strings.
  for (const m of code.matchAll(/\b(assert_eq!|assert(?:\.strict)?\.(?:not)?(?:deep)?(?:strict)?equal|assert\.(?:doesNotMatch|match)|assert(?:Equal|NotEqual|AlmostEqual|ListEqual|DictEqual|SetEqual)|to(?:Be|Equal|StrictEqual|MatchObject|Contain|HaveLength|Match|BeCloseTo|BeGreaterThan|BeLessThan))\s*\(/gi)) {
    const part = bracketed(code, m.index + m[0].length - 1)?.parts[m[1]!.startsWith("to") ? 0 : 1];
    if (part && stable(text.slice(part[0], part[1]).trim())) continue;
    // unittest accepts the literal on either side. For the reverse order, the
    // entire file must compare literals to one changed function on fixed inputs.
    const f = o.change.files[0];
    if (!py || m[1] !== "assertEqual" || paths.length !== 1 || f?.path !== paths[0] ||
        !f?.base || !f.head || f.base.length > 200_000 || f.head.length > 200_000) return false;
    // A local runner hook can replace the comparator even in a pristine file.
    for (let dir = posix.dirname(test); ; dir = posix.dirname(dir)) {
      if (["conftest.py", "unittest.py", "unittest/__init__.py"].some((p) => o.files.read(posix.join(dir, p)) !== null)) return false;
      if (dir === posix.dirname(dir)) break;
    }
    return directEqualCalls(raw, f.path, f.base, f.head).some((name) => o.change.modified.includes(name));
  }
  return true;
}
/** The engine can reach old tests without the standalone package gate. Check a
 *  declared JS launcher against the base before accepting any data it supplied. */
export function primaryTestIndependent(test: string, o: { change: ChangeNames; files: TestFiles }, touched: ReadonlySet<string>, root: string, baseSha: string, runner: string, program?: string): boolean {
  let globals: ReadonlySet<string> = new Set();
  if (/\.[cm]?[jt]sx?$/.test(test)) {
    if (touched.has("package.json") || touched.has("bunfig.toml")) return false;
    const pkg = o.files.read("package.json");
    if (pkg !== null) {
      try {
        const entry = packageTestEntry(JSON.parse(pkg).scripts);
        if (entry.hooks) return false;
        if (entry.script) {
          const tool = /^(node|bun)$/.test(runner) ? runner + "-test" : runner;
          globals = diffTestConfig(root, baseSha, [...touched], tool).globals;
        }
      } catch { return false; }
    }
  }
  return oldTestIndependent(test, o, globals, touched, program);
}
/** The kept names a function of a file the change left alone uses by name: a check of that caller is a check of what it calls. One step, never a guess. */
function throughCaller(reader: Reader, near: string, name: string, c: ChangeNames): string[] {
  const src = MODULE_FILES.map((x) => reader.source(near + x)).find((x) => x !== null && !c.files.some((f) => f.path === x.path)), at = src ? declared(src, name) : null;
  if (!src || !at) return [];
  const used = new Set(src.code.slice(at[0] - 1, at[1]).join("\n").match(WORD) ?? []);
  return c.kept.filter((k) => used.has(lastPart(k)) && [...src.bound].some(([local, b]) => c.files.some((f) => sharesModule(f, b.module)) && (local === lastPart(k) || b.name === null)));
}
/** Whether a check asks `name` through one caller: `asked`, the words of the passing checks, holds the name of a function of `caller` whose body uses it. One step (throughCaller).
 *  The caller may be a file the change edits too: the check ran it as it is now. */
export function askedThroughCaller(asked: ReadonlySet<string>, caller: string, name: string, c: ChangeNames, read: TestFiles["read"]): boolean {
  const reader = new Reader("", { read, isTestSide: () => false }), others = { ...c, files: c.files.filter((f) => f.path !== caller) };
  return [...new Set(read(caller)?.match(WORD) ?? [])].some((w) => asked.has(w) && throughCaller(reader, caller, w, others).some((k) => lastPart(k) === name));
}
/** The functions of one changed file that the change edits beside the one the task names, and that nothing ties to it (verify.ts unrelatedEdits then holds one unless a passing check asks it).
 *  Empty when anything may tie one: a use by other code of the file, a changed name or import, a name of the file both use, or the same word new in both or gone from both. */
export function strayFunctions(c: ChangeNames, f: ChangedFile): string[] {
  if (f.base === null || f.head === null || c.asked.length === 0 || c.everyPlace) return [];
  const words = (t: string): Set<string> => new Set((t.match(/[A-Za-z_$][\w$]*|\d[\w.]*/g) ?? []).filter((w) => !NO_NAMES.has(w))), shares = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => [...a].some((x) => b.has(x));
  const read = (src: string): { of: Map<string, string>; top: Set<string>; outer: string[] } => {
    const lines = blankComments(src, f.path).split("\n"), of = new Map<string, string>(), top = new Set<string>(), held = new Set<number>();
    for (const x of symbolSpans(f.path, src)) {
      for (let k = x.start; k <= x.end; k++) held.add(k);
      if (x.container) continue;
      const text = lines.slice(x.start - 1, x.end).join("\n"), first = lines[x.start - 1]!;
      // called by what loads the file, and not by name: a decorated function, a default export, a route handler, an entry point
      if (!x.name.includes(".") && !of.has(x.name) && /\b(?:function|def|fn|func)\b|=>/.test(first) && !/^\s*@|\bdefault\b/.test(first) && !/^\s*[#@]/.test(lines[x.start - 2] ?? "") && !/^(?:main|init|setup|[A-Z]+)$/.test(x.name)) top.add(x.name); else top.delete(x.name);
      of.set(x.name, `${of.get(x.name) ?? ""}\n${text}`);
    }
    const outer = lines.filter((_, k) => !held.has(k + 1)).join("\n").replace(/\bexport\s*\{[^}]*\}|\bmodule\.exports\s*=\s*\{[^}]*\}|\bexports\.[\w$]+\s*=\s*[\w$]+|\b__all__\s*=\s*[[(][^\])]*[\])]/g, " ");
    return { of, top, outer: outer.split("\n").map((l) => l.trim()).filter(Boolean) };
  };
  const was = read(f.base), now = read(f.head), plain = (t: string | undefined): string | undefined => t?.replace(/[\s;,'"`()]/g, "");
  const changed = [...new Set([...was.of.keys(), ...now.of.keys()])].filter((n) => plain(was.of.get(n)) !== plain(now.of.get(n)));
  if (!changed.some((n) => c.asked.includes(lastPart(n)) && was.of.has(n) && now.of.has(n))) return [];
  const symbols = [...c.kept, ...c.invented].map(lastPart), outer = words([...was.outer, ...now.outer].join("\n")), moved = words([...was.outer.filter((l) => !now.outer.includes(l)), ...now.outer.filter((l) => !was.outer.includes(l))].join("\n"));
  const own = new Set([...outer, ...was.of.keys(), ...now.of.keys()]), sides = (n: string): { all: Set<string>; fresh: Set<string>; gone: Set<string> } => { const a = words(was.of.get(n) ?? ""), b = words(now.of.get(n) ?? ""); return { all: new Set([...a, ...b]), fresh: new Set([...b].filter((w) => !a.has(w))), gone: new Set([...a].filter((w) => !b.has(w))) }; };
  return changed.filter((n) => {
    if (!was.top.has(n) || !now.top.has(n) || c.asked.includes(n) || speaksOf(c.task, n) || outer.has(n)) return false;
    const mine = sides(n); mine.all.delete(n);
    if (symbols.some((s) => mine.all.has(s)) || shares(mine.all, moved) || new RegExp(`(?:>>>|///|//!).*(?<![\\w$])${escapeRegex(n)}\\s*\\(`).test(f.head!)) return false;
    if ([was, now].some((x) => [...x.of].some(([k, t]) => k !== n && words(t).has(n)))) return false;
    return changed.every((k) => { if (k === n) return true; const o = sides(k); return !shares(mine.fresh, o.fresh) && !shares(mine.gone, o.gone) && ![...mine.all].some((w) => own.has(w) && o.all.has(w)); });
  });
}
/** The statement one failure stopped at and the names of the change it rests on. `own`: the change wrote the check. `places`: what the runner printed for the case; `said`: the failure's own text,
 *  for the names it says are missing; `reaches`: whether a text calls, through the change's own code, a kept symbol, and which. */
export function restsOf(o: { test: string; places: readonly Frame[]; said?: string; change: ChangeNames; files: TestFiles; reaches: (text: string, test: string) => string[]; own?: boolean }): Rests {
  const reader = new Reader(o.test, o.files), pieces: Piece[] = [], stated: Piece[] = [];
  for (const f of o.places) {
    const s = reader.testSide(f.path);
    if (!s || f.line < 1 || f.line > s.raw.length) continue;
    const [lo, hi] = regionOf(s, f.line), st = statementOf(s, f.line, lo, hi);
    stated.push({ src: s, from: st.own[0], to: st.own[1], at: f.line });
    for (const [a, b] of st.around) pieces.push({ src: s, from: a, to: b, at: f.line });
  }
  // a stack holds a call and the callback the call runs: the call's own statement holds all of the callback, so only the inner one failed
  const own = stated.filter((p) => !stated.some((q) => q !== p && q.src === p.src && p.from <= q.from && q.to <= p.to && (p.from < q.from || q.to < p.to)));
  const first = own.find((p) => p.src.path === o.test) ?? own[0], missing = missingNames(o.said ?? "");
  if (!first && missing.length === 0) return { statement: null, rests_on: null, path: null };
  const names = new Set<string>(missing), caller = new Set<string>(), texts: string[] = [], invented = new Set<string>(), second = new Set<string>(), alias = new Map<string, string>(), used = new Set<string>(missing), done = new Set<string>();
  const queue: { s: Source; code: string; raw: string; at: number; only?: "invented" }[] = [];
  const read: { s: Source; code: string; raw: string }[] = [];
  const push = (s: Source, from: number, to: number, at: number): void => { queue.push({ s, code: s.code.slice(from - 1, to).join("\n"), raw: s.raw.slice(from - 1, to).join("\n"), at }); };
  for (const p of [...own, ...pieces]) push(p.src, p.from, p.to, p.at);
  for (const p of own) for (const w of madeUpSwitches(o.change, p.src, regionOf(p.src, p.at)[0], Math.max(p.at, p.to))) invented.add(w);
  for (const p of own) { // a helper printed alone (Go): the case's calls of it
    const span = p.src.spans.find((x) => x.start <= p.at && p.at <= x.end && p.src.path.endsWith(".go") && !/^(?:Test|Example|Benchmark|Fuzz)/.test(lastPart(x.name)));
    if (span) for (const [i, l] of p.src.code.entries()) if (new RegExp(`(?<![\\w])${escapeRegex(lastPart(span.name))}\\s*\\(`).test(l) && !(span.start <= i + 1 && i + 1 <= span.end)) { const r = regionOf(p.src, i + 1), st = statementOf(p.src, i + 1, r[0], r[1]); push(p.src, st.own[0], st.own[1], i + 1); }
  }
  const productName = (name: string, only?: "invented"): void => { if (only) { if (o.change.invented.some((x) => lastPart(x) === name) || newMember(o.change, name)) invented.add(name); } else names.add(name); };
  for (let steps = 0; queue.length > 0 && steps < 400; steps++) {
    const q = queue.shift()!, s = q.s, bound = s.bound, region = regionOf(s, q.at), whole = s.whole, raw = s.raw.join("\n");
    if (!q.only) { texts.push(q.raw); read.push(q); for (const w of madeUpWords(o.change, q.raw, RUNS_PROGRAM.test(q.raw))) invented.add(w); }
    for (const m of q.raw.matchAll(/(?<=[[(,]\s*)(["'`])([A-Za-z_$][\w$]*)\1/g)) if (o.change.invented.some((x) => lastPart(x) === m[2]!)) invented.add(m[2]!); // calc["triple"], getattr(calc, "triple"), run(["calc", "triple"])
    const offset = (line: number): number => s.code.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0), inRegion: [number, number] = [offset(region[0]), offset(region[1] + 1)];
    const all = s.assigned, others = (s.cases ?? []).filter(([a]) => a !== region[0]);
    for (const m of q.code.matchAll(WORD)) {
      const name = m[0], before = q.code.slice(0, m.index).trimEnd(), member = /(?:\.|::|->)$/.test(before) && !/\.\.\.$/.test(before), after = q.code.slice(m.index + name.length);
      if (!q.only && !LOOKED_AFTER.test(after) && !LOOKED_BEFORE.test(q.code.slice(0, m.index))) used.add(name);
      if (NO_NAMES.has(name) || (!member && /^\s*:(?!:)/.test(after) && /[{,]$/.test(before))) continue; // `{ total: 3 }` names a key
      if (member && !/(?:^|[^\w$])(?:self|this|cls)\.$/.test(before)) {
        const owner = /([\w$]+)\??\.$/.exec(before)?.[1], from = owner === undefined ? undefined : bound.get(owner);
        if (from && from.name === null && o.change.files.some((f) => f.base === null && sharesModule(f, from.module) && o.files.isSecond?.(f.path, name))) { second.add(name); continue; }
        productName(name, q.only);
        if (from && from.name === null) for (const f of o.change.files) if (sharesModule(f, from.module) && newIn(o.change, f, name)) invented.add(name);
        if (/^\s*\(/.test(after) && newMember(o.change, name)) invented.add(name);
        continue;
      }
      const key = `${s.path}\u0001${region[0]}\u0001${name}\u0001${q.only ?? ""}`;
      if (done.has(key)) continue;
      done.add(key);
      const here = all.filter((x) => x.names.includes(name) && x.from >= inRegion[0] && x.from <= inRegion[1]);
      const inOther = (x: Assigned): boolean => others.some(([a, b]) => offset(a) <= x.from && x.from < offset(b + 1));
      const given = here.length > 0 ? here : all.filter((x) => x.names.includes(name) && (inOther(x) || s.path.endsWith(".py") ? setsOuter(s, x) : true));
      const lineAt = (off: number): number => whole.slice(0, off).split("\n").length;
      const b = bound.get(name);
      if (given.length > 0 && !(b && here.length === 0)) {
        for (const x of given) queue.push({ s, code: whole.slice(x.from, x.to), raw: raw.slice(x.from, x.to), at: here.length > 0 ? q.at : lineAt(x.from), ...(q.only ? { only: q.only } : {}) });
        // what is handed to a call may be changed by it: such a call can only add an invented name, never a kept one
        for (let k = region[0]; k <= Math.min(region[1], q.at) && here.length > 0; k++) if (new RegExp(`[\\w$\\])]\\s*\\([^;]*(?<![\\w$.])${escapeRegex(name)}(?![\\w$])`).test(s.code[k - 1]!) && !/^\s*(?:await\s+)?(?:assert|expect|self\.assert)/.test(s.code[k - 1]!)) queue.push({ s, code: s.code[k - 1]!, raw: s.raw[k - 1]!, at: q.at, only: "invented" });
        // a count kept inside a function that is handed to a call is what that call did
        const counts = new RegExp(`\\([^;]*\\{[\\s\\S]*(?<![\\w$.])${escapeRegex(name)}\\s*(?:\\+\\+|--|[+-]=)`);
        for (let k = region[0] + 1; k < Math.min(region[1], q.at) && here.length > 0 && !q.only; k++) if (new RegExp(`(?<![\\w$.])${escapeRegex(name)}\\s*(?:\\+\\+|--|[+-]=)`).test(s.code[k - 1]!)) { const st = statementOf(s, k, region[0], region[1]); for (const [a, z] of [st.own, ...st.around]) if (a > region[0] && counts.test(s.code.slice(a - 1, z).join("\n"))) push(s, a, z, a); }
        continue;
      }
      if (b) {
        if (b.name === null) { for (const f of o.change.files) if (sharesModule(f, b.module) && f.base === null && f.head !== null && !taskNames(o.change.task, moduleToken(f.path)) && !o.change.kept.some((k) => declaresName(f.path, f.head!, lastPart(k)))) invented.add(moduleToken(f.path)); productName(name, q.only); continue; }
        const near = b.module.startsWith(".") && !s.path.endsWith(".py") ? posix.join(posix.dirname(s.path), b.module) : b.module.replace(/^\.+/, "").replace(/\./g, "/");
        const helper = MODULE_FILES.map((x) => reader.testSide(near + x)).find((x) => x && x.path !== s.path);
        const body = helper ? declared(helper, b.name) ?? (() => { const v = helper.assigned.find((x) => x.names.includes(b.name!)); return v ? [helper.whole.slice(0, v.from).split("\n").length, helper.whole.slice(0, v.to).split("\n").length] as [number, number] : null; })() : null;
        if (helper) { if (body) push(helper, body[0], body[1], body[0]); continue; }
        const from = o.change.files.filter((f) => sharesModule(f, b.module));
        if (from.length === 0 && !q.only) for (const k of throughCaller(reader, near, b.name, o.change)) caller.add(k);
        const real = b.name === "default" ? from.map((f) => /^[ \t]*export\s+default\s+(?:async\s+)?(?:function\s*\*?\s*|class\s+)?([A-Za-z_$][\w$]*)/m.exec(f.head ?? "")?.[1]).find(Boolean) ?? (from.some((f) => f.base === null) ? moduleName(b.module) : name) : b.name;
        if (from.length > 0 && from.every((f) => f.base === null && o.files.isSecond?.(f.path, real))) { second.add(real); continue; }
        alias.set(name, real);
        productName(real, q.only);
        if (from.some((f) => newIn(o.change, f, real)) && !from.some((f) => f.base !== null && declaresName(f.path, f.base, real))) invented.add(real);
        continue;
      }
      const body = declared(s, name);
      if (body && body[0] !== region[0]) { push(s, body[0], body[1], body[0]); continue; }
      if (s.path.endsWith(".py")) { // a fixture of the test's own directories
        let found = false;
        for (let d = posix.dirname(s.path); !found; d = posix.dirname(d)) { const c = reader.source(posix.join(d, "conftest.py")), at = c && c !== s ? declared(c, name) : null; if (c && at) { push(c, at[0], at[1], at[0]); found = true; } if (d === "." || d === "/") break; }
        if (found) continue;
      }
      productName(name, q.only);
    }
  }
  for (const s of o.change.invented) if (names.has(lastPart(s))) invented.add(lastPart(s));
  for (const n of missing) if (askedFor(o.change, n) === false) invented.add(n);
  for (const [local, real] of alias) if (used.has(local)) used.add(real);
  const found = o.change.kept.filter((s) => names.has(lastPart(s))), beside = new Set([...second, ...besideOf(o.change, found, used, names), ...(o.own ? found.filter((k) => calledOtherwise(o.change.written.get(lastPart(k)), lastPart(k), read)) : [])]), kept = found.filter((s) => !beside.has(s));
  kept.push(...missing.filter((n) => askedFor(o.change, n) === true));
  const src = first?.src;
  if (reachCounts(o.test) && kept.length + beside.size === 0) kept.push(...caller, ...o.change.kept.filter((k) => [...names].some((n) => used.has(n) && usesName(o.change, n, lastPart(k)))));
  if (kept.length + beside.size === 0) kept.push(...o.reaches(`${src ? src.raw.filter((l) => /^\s*(?:import|from)\b|\brequire\s*\(/.test(l)).join("\n") : ""}\n${texts.join("\n")}`, o.test));
  return {
    statement: first ? { text: first.src.raw.slice(first.from - 1, first.to).join("\n").trim(), line: first.at } : null,
    rests_on: { kept: [...new Set(kept)].filter((k) => !invented.has(lastPart(k))), invented: [...invented], ...(beside.size > 0 ? { beside: [...beside] } : {}) },
    path: src?.path ?? null,
  };
}
/** The changed lines, "path:line", that lie in no symbol the change made up: a line the failing case ran in an invented function shows only that function. */
export function keptLines(lines: readonly string[], change: ChangeNames): string[] {
  const made = new Set(change.invented.map(lastPart)), spans = new Map(change.files.map((f) => [f.path, symbolSpans(f.path, f.head ?? "")] as const));
  return lines.filter((l) => {
    const at = l.lastIndexOf(":"), n = Number(l.slice(at + 1));
    return !(spans.get(l.slice(0, at)) ?? []).some((s) => s.start <= n && n <= s.end && made.has(lastPart(s.name)));
  });
}

// ---- the checks one base run hands to the rule --------------------------------------------------------------------------------------------------------------
export type Reach = (text: string, test: string) => string[];
const HELD_CASES = 8, HELD_TEXT = 400, held = (t: string): string => (t.length > HELD_TEXT ? `${t.slice(0, HELD_TEXT)} ...` : t);
/** A name is missing, and every missing one is a name of the task, of the base commit or of the change. Anything else that is missing says nothing of the change. */
const onlyKnownMissing = (c: ChangeNames, text: string): boolean => { const m = missingNames(text); return m.length > 0 && m.every((n) => askedFor(c, n) !== null); };
/** A one-argument helper can be the comparison itself. Require its exact
 *  declaration at the throw site and a direct call with the product's result.
 *  This never relies on what someone chose to call the helper or its input. */
function forwardsResult(src: Source, line: number, call: string, change: ChangeNames): boolean {
  const nodes = src.spans.filter((n) => !n.container && n.start < line && line <= n.end);
  if (nodes.length !== 1 || change.files.length !== 1) return false;
  const fn = nodes[0]!, body = src.raw.slice(fn.start - 1, fn.end).join("\n"), py = src.path.endsWith(".py");
  const check = (py
    ? /^\s*def\s+(\w+)\s*\(\s*self\s*,\s*(\w+)\s*\)\s*:\s*self\.assertEqual\s*\(\s*\2\s*,\s*([^\n]+)\)\s*$/
    : /^\s*function\s+([\w$]+)\s*\(\s*([\w$]+)\s*\)\s*\{\s*assert\.strictEqual\s*\(\s*\2\s*,\s*([^\n]+)\)\s*;?\s*\}\s*$/).exec(body);
  const invoked = /^\s*(self\.)?([\w$]+)\s*\(\s*([\w$]+)\s*\(([^\n]*)\)\s*\)\s*;?\s*$/.exec(call);
  if (!check || !invoked || !!invoked[1] !== py || check[1] !== invoked[2] || lastPart(fn.name) !== check[1]) return false;
  const input = src.bound.get(invoked[3]!), changed = change.files[0]!;
  if (!input?.name || !change.modified.includes(input.name) || !changed.base || !changed.head) return false;
  if (py) {
    const owner = src.spans.find((s) => s.container && s.start < fn.start && s.end >= fn.end);
    if (!owner || !/^\s*class\s+\w+\s*\(\s*unittest\.TestCase\s*\)\s*:/.test(src.code[owner.start - 1]!) ||
        src.bound.get("unittest")?.module !== "unittest") return false;
  } else if (!input.module.startsWith(".") || !/^(?:node:)?assert(?:\/strict)?$/.test(src.bound.get("assert")?.module ?? "")) return false;
  if ((py ? input.module.replaceAll(".", "/") + ".py" : posix.join(posix.dirname(src.path), input.module)) !== changed.path) return false;
  // Accept only fixed strings and numbers. Never evaluate the supplied source.
  try {
    const args: unknown[] = JSON.parse("[" + invoked[4] + "]");
    return args.length > 0 && [...args, JSON.parse(check[3]!)].every((v) => typeof v === "string" || Number.isFinite(v));
  } catch { return false; }
}
/** Python lists the throw last, Node first. A product error evaluating an
 *  argument is not a test failure. Even in the same file, an assertion in a
 *  diagnostic can prevent the comparison at its caller from ever running. */
function testOrigin(runner: string, test: string, frames: readonly Frame[], files: TestFiles, change: ChangeNames): boolean {
  const local = (f: Frame): boolean => f.path.replace(/^\.\//, "") === test || (posix.isAbsolute(f.path) && f.path.endsWith("/" + test));
  const stack = runner === "node" ? [...frames].reverse() : frames;
  const origin = stack.at(-1);
  if (!origin || !local(origin)) return false;
  const callers = stack.slice(0, -1).filter(local);
  if (!callers.length) return true;
  const src = new Reader(test, files).source(test);
  if (!src) return false;
  for (const f of callers) {
    if (f.line < 1 || f.line > src.code.length) return false;
    const [a, b] = statementOf(src, f.line, ...regionOf(src, f.line)).own;
    if (a <= origin.line && origin.line <= b) continue; // e.g. an inline forEach callback
    if (/\bassert(?:[A-Z]\w*)?\b/.test(src.code.slice(a - 1, b).join(" ")) &&
        !(stack.length === 2 && forwardsResult(src, origin.line, src.raw.slice(a - 1, b).join("\n"), change))) return false;
  }
  return true;
}
/** One check per failing case of the test files `mp` ran on the base commit, each with its statement and what that rests on. A file that passed there gives one check that says so. The cases that name nothing of the change keep kept_lines_ran null: the caller measures them. */
export function testCandidates(o: { mp: MutationProof; tests: readonly MutationTest[]; reading: Candidate["reading"]; author: Candidate["author"]; change: ChangeNames; files: TestFiles; reaches: Reach }): (Candidate & { test: string; name: string })[] {
  return o.tests.flatMap(({ runner, path: test }) => {
    const run = o.mp.runs?.[test], fb = o.mp.fail_before?.find((f) => f.test === test), counted = (o.mp.failed ?? []).includes(test);
    // on the change, in the folder of the base run (mutation_proof.ts): a run that failed there with no case to name failed for every case
    const on = run?.there, red = on === undefined || on === "did not run" || on.passed ? [] : failingCases(runner, on.said);
    const src = red.length > 0 ? new Reader(test, o.files).testSide(test) : null, linesOf = (c: FailingCase): number[] => c.frames.filter((f) => f.path.replace(/^\.\//, "") === test).map((f) => f.line);
    // it stops there too, at a later line of the same case: what failed without the change passed there, and the later line asks for something else the change made up
    const later = (c: FailingCase, x: FailingCase): boolean => { const a = linesOf(c), b = linesOf(x); return src !== null && a.length > 0 && b.length > 0 && Math.min(...b) > Math.max(...a) && [...a, ...b].every((l) => l >= 1 && l <= src.raw.length && regionOf(src, l)[0] === regionOf(src, a[0]!)[0]); };
    const there = (c: FailingCase | null): Candidate["after"] => {
      if (on === undefined || on === "did not run") return on === undefined ? "pass" : "not run";
      const id = c?.id ?? "", same = red.filter((x) => x.id === id);
      return on.passed || (red.length > 0 && red.every((x) => x.id !== "") && id !== "" && same.every((x) => later(c!, x))) ? "pass" : "not there";
    };
    const make = (c: FailingCase | null, before: Candidate["before"], standin: Candidate["standin"]): Candidate & { test: string; name: string } => {
      const old = o.author === "old" && before === "assertion";
      const places = old && runner === "node" ? tapStack(c?.text ?? "") : c?.frames ?? [];
      const r = c === null ? { statement: null, rests_on: null } : restsOf({ test, places, said: c.text, change: o.change, files: o.files, reaches: o.reaches, own: o.author === "change" });
      const text = r.statement === null ? null : { ...r.statement, text: held(r.statement.text) };
      if (old && (runner === "pytest" || runner === "unittest" || runner === "node") &&
          (!r.statement || !testOrigin(runner, test, places, o.files, o.change))) before = "crash";
      if (before === "missing name" && !onlyKnownMissing(o.change, c?.text ?? "")) before = "crash";
      return { id: c === null || c.id === "" ? test : `${test} > ${c.id}`, reading: o.reading, author: o.author, before, standin, after: there(c), statement: text, rests_on: r.rests_on, kept_lines_ran: null, test, name: c?.id ?? "" };
    };
    if (!run) return [make(null, o.mp.outcome === "no" ? "pass" : "not run", "not needed")];
    const whole = (text: string, cls: FailureClass): FailingCase => ({ id: "", cls, frames: framesOf(stripAnsi(text).split("\n")), text });
    const read = (text: string, cls: FailureClass): FailingCase[] => { const cs = failingCases(runner, text); return cs.length > 0 && (cls !== "missing name" || cs.some((c) => c.cls === cls)) ? cs : [whole(text, cls)]; }; // a file that did not load prints its reason outside every case
    const first = read(run.first, fb?.class ?? "crash"), again = run.stubbed === undefined ? null : failingCases(runner, run.stubbed);
    // the file counts for a reason its cases do not print as an assertion (an error the issue quotes, a panic of the code under test)
    const quoted = counted && fb?.class === "assertion" && !first.some((c) => c.cls === "assertion");
    const noStand: Candidate["standin"] = fb?.with_stubs === "passes" ? "passes" : fb?.with_stubs === NO_STUB_LANGUAGE ? "not supported" : "did not run";
    const out: ReturnType<typeof make>[] = [];
    for (const c of first) {
      const same = again?.find((x) => x.id === c.id), standin: Candidate["standin"] = again === null ? noStand : same ? (same.cls === "assertion" || (quoted && fb?.with_stubs === "assertion" && same.cls === c.cls) ? "assertion" : "did not run") : fb?.with_stubs === "did not run" ? "did not run" : "passes";
      if (c.cls === "missing name") {
        const loaded = again !== null && !same && !again.some((x) => first.some((y) => y.id === x.id)) && again.length > 0; // the file did not even load: its cases show themselves only with the stand-ins
        if (loaded) for (const x of again!) out.push(make(x, x.cls === "assertion" ? "assertion" : x.cls, x.cls === "assertion" ? "assertion" : "did not run"));
        else if (standin === "assertion") out.push(make(same!, "assertion", "assertion"));
        else out.push(make(c, "missing name", standin));
        continue;
      }
      const one = make(c, quoted ? "assertion" : c.cls, "not needed"), adds = [...(one.rests_on?.kept ?? []), ...(one.rests_on?.invented ?? [])].some((n) => addedName(o.change, n));
      if (one.before === "assertion" && (adds || again !== null || fb?.with_stubs === "did not run" || fb?.with_stubs === "passes")) one.standin = standin === "passes" && !adds ? "looks" : standin;
      out.push(one);
    }
    if (!counted && fb?.with_stubs !== "passes") for (const c of out) if (c.before === "assertion") c.before = "crash"; // the file's own reading says a failure in it is no assertion
    return out.slice(0, 200);
  });
}
/** One step of a proof script, as proof_rerun.ts ownProofOf hands it over. The statement is the command, read as code (`args`), and when the command runs a test
 *  file of the repository the statement that file failed on; what the step says of itself is never read. */
export function stepCandidate(o: { cmd: string; args: string; what: string; outcome: string; said: string; standIn: "assertion" | "passes" | "did not run" | undefined; /** false: it does not pass on the change without what the change made up (proof_rerun.ts) */ there?: boolean; author: "separate" | "change"; change: ChangeNames; files: TestFiles; reaches: Reach }): Candidate {
  const mine = (w: string | undefined): boolean => w !== undefined && w !== "" && o.files.isTestSide(w) && o.files.read(w) !== null, places = framesOf(stripAnsi(o.said).split("\n"));
  const test = o.cmd.split(/[\s"'`=;|&()<>]+/).map((w) => w.replace(/^\.\//, "").replace(/::.*$/, "")).find(mine) ?? places.map((p) => p.path.replace(/^\.\//, "")).find(mine); // a command that names a test target and no path: the file its failure stopped in
  const r = test === undefined ? { statement: null, rests_on: null } : restsOf({ test, places, said: o.said, change: o.change, files: o.files, reaches: o.reaches, own: o.author === "change" });
  const spots = (s: string): RegExpMatchArray[] => [...o.args.matchAll(new RegExp(`(?<![\\w$])${escapeRegex(lastPart(s))}(?![\\w$])`, "g"))], named = (list: readonly string[]): string[] => list.filter((s) => spots(s).length > 0);
  const missing = missingNames(o.said), madeUp = missing.filter((n) => askedFor(o.change, n) === false), words = new Set(o.args.match(WORD) ?? []);
  const second = o.change.files.filter((f) => f.base === null && new RegExp(`(?<![\\w$-])${escapeRegex(moduleToken(f.path))}(?![\\w$-])`).test(o.cmd)).flatMap((f) => [...declaredNames(f.path, f.head ?? "")].filter((n) => words.has(n) && o.files.isSecond?.(f.path, n)));
  const used = new Set([...words].filter((w) => spots(w).some((m) => !LOOKED_BEFORE.test(o.args.slice(0, m.index)) && !LOOKED_AFTER.test(o.args.slice(m.index! + w.length)))));
  const found = named(o.change.kept), aside = new Set([...second, ...besideOf(o.change, found, used, words), ...(r.rests_on?.beside ?? [])]);
  const invented = new Set([...named(o.change.invented), ...madeUpWords(o.change, o.cmd, true), ...(r.rests_on?.invented ?? []), ...madeUp]), kept = new Set([...found.filter((k) => !aside.has(k)), ...(r.rests_on?.kept ?? []), ...missing.filter((n) => askedFor(o.change, n) === true)]);
  if (reachCounts(test ?? "") && kept.size + aside.size === 0) for (const k of o.change.kept) if ([...used].some((n) => usesName(o.change, n, lastPart(k)))) kept.add(k);
  if (kept.size + aside.size === 0) for (const k of o.reaches(o.args, test ?? "")) kept.add(k);
  const adds = [...kept, ...invented].some((n) => addedName(o.change, n)), looked: Candidate["standin"] = o.standIn === "passes" && !adds ? "looks" : o.standIn ?? (o.author === "change" && adds ? "did not run" : "not needed");
  // A substitute can clarify a real failure. It cannot turn a baseline pass, a refused
  // launcher, or an absent control into evidence that the original test failed.
  const failed = o.outcome === "failed without the change" || o.outcome === "start failure" || o.outcome === "silent failure";
  const before: Candidate["before"] = o.outcome === "passed without the change" ? "pass"
    : !failed ? "not run"
    : o.standIn === "assertion" && (adds || o.author === "separate") ? "assertion"
    : o.outcome === "failed without the change" ? (madeUp.length > 0 ? "missing name" : "assertion")
    : o.outcome === "start failure" ? (onlyKnownMissing(o.change, o.said) ? "missing name" : "crash")
    : "crash";
  return { id: `proof step: ${o.what.slice(0, 120)}`, reading: o.author === "separate" ? "separate-step" : "own-step", author: o.author, before, standin: looked, after: o.there === false ? "not there" : "pass",
    statement: r.statement !== null ? { ...r.statement, text: held(r.statement.text) } : { text: held(o.cmd), line: 1 }, rests_on: { kept: [...kept].filter((k) => !invented.has(lastPart(k))), invented: [...invented], ...(aside.size > 0 ? { beside: [...aside] } : {}) }, kept_lines_ran: null };
}
/** The checks a receipt holds: those that stand first, at most HELD_CASES of them, more when judging fewer would read differently from judging all (label_gate.ts proofStands):
 *  what some step that stands enters, asks or tells apart stays so among the kept ones, and what none does stays open. Each kept step keeps its lists whole. */
export const heldFirst = (cs: readonly Candidate[], stands: (c: Candidate) => boolean): Candidate[] => {
  const good = cs.filter(stands), keep = new Set<Candidate>(good.filter((c, i) => i === 0 || /D-[0-9a-f]{12}/.test(c.id))); // the second kind settles a reviewer's finding
  const cover = (list: (c: Candidate) => string[] | null): string[] => {
    const has = good.filter((c) => list(c) !== null);
    if (has.length === 0) return [];
    const full = has.map((c) => list(c)!).reduce((a, b) => a.filter((x) => b.includes(x)));
    let open = list(has[0]!)!; keep.add(has[0]!);
    for (let x = open.find((n) => !full.includes(n)); x !== undefined; x = open.find((n) => !full.includes(n))) { const c = has.find((h) => !list(h)!.includes(x!))!; keep.add(c); open = open.filter((n) => list(c)!.includes(n)); }
    return full;
  };
  const open = cover((c) => (Array.isArray(c.unentered) ? [...c.unentered, ...(c.left ?? []).map((x) => x.fn)] : null));
  cover((c) => c.unasked ?? null);
  const alike = cover((c) => c.alike ?? null);
  const first = (...tests: ((c: Candidate) => boolean)[]): void => { for (const t of tests) { const c = good.find(t); if (c) { keep.add(c); return; } } };
  const duties = new Set<string>();
  for (const c of good) for (const o of c.obligations ?? []) {
    const id = JSON.stringify([o.source, o.counterexample, !!o.unresolved]);
    if (!duties.has(id)) { duties.add(id); keep.add(c); }
  }
  first((c) => c.unentered === null);
  for (const fn of open) first((c) => !!c.left?.some((x) => x.fn === fn && x.why !== ""), (c) => !!c.left?.some((x) => x.fn === fn));
  for (const n of alike) first((c) => !!c.undecided?.includes(n));
  let room = HELD_CASES - keep.size;
  return [...good, ...cs.filter((c) => !stands(c))].filter((c) => keep.has(c) || room-- > 0);
};
