// engine10/failures.ts -- failing test ids (A-112) and the FailureGroup shape fix.ts consumes (E-17). The per-runner parsers and groupFailures had no production caller (only their own tests) and were deleted by A-115.
import { isStartFailure, javaSummary, startFacts, stripAnsi } from "../util/check_result.ts"; import { dotnetSummary } from "../util/dotnet_test.ts"; import { escapeRegex } from "../util/regex_escape.ts"; import { createHash } from "node:crypto"; import { redactSecrets } from "../util/redact.ts"; export { failureGroup, failureSignature } from "../util/check_result.ts"; // L005: one owner of failure-line normalizing
export interface FailureGroup {
  signature: string; // normalized reason: numbers and quoted values collapsed
  count: number;
  sample: string; // one raw (unnormalized) reason from the group
  carried?: true; // L025: failed in the previous verify and was not rerun by this quick one; shown in the brief, never compared by the stall rule
}
/** A pytest id. Its parameters in [] may hold spaces: they end at the "]" before " - <message>" or at the end of the line; "@group" (xdist) stays with them. */
const PY_ID = String.raw`\S+?::[^\s\[]*(?:\[(?:.*?\](?:@\S+)?(?=\s+-\s|$)|\S*))?`;
const ID_LINE = new RegExp(String.raw`^(?:(?:FAILED|ERROR)\s+(${PY_ID})(?:\s.*)?|\u25cf\s+(?!Console|Test suite failed)(.+)|not ok \d+ - (.+?)(?:\s+#.*)?|\u2716\s+(?!failing tests:)(.+?)(?:\s+\([\d.]+ms\))?|FAIL\s+(.+)|\u00d7\s+(.+?)(?:\s+\d+(?:\.\d+)?\s*m?s)?)$`);
const PY_FAILED = new RegExp(String.raw`^FAILED (${PY_ID}) - (.+)$`);
const PY_STOPPED = new RegExp(String.raw`^(?:ERROR|FAILED) (${PY_ID}|\S+::[^\[]+?) - (.+)$`);
/** The runner's own failed-plus-errored count: pytest "N failed, M error", jest/vitest "Tests: N failed", node "fail N". */
export function failCount(out: string): number | null {
  const n = (s: string, re: RegExp): number => +(s.match(re)?.[1] ?? 0);
  const l = out.split("\n").reverse().map((x) => x.trim()).find((x) => /^(?:=+ )?\d+ \w+.* in [\d.]+s|^Tests?:?\s+\d/.test(x)), m = /^(?:#|\u2139) fail (\d+)$/m.exec(out);
  return l ? n(l, /(\d+) failed/) + n(l, /(\d+) errors?/) : m ? +m[1]! : null;
}
/** A-112: failing test ids (pytest `FAILED|ERROR path::name`, jest `bullet Suite > name` or `bullet name`, node TAP `not ok N - name` or its  spec cross line, vitest `FAIL name`). [] unless the ids cover the runner's reported
 *  count: a partial extraction (collection or install  failure, "Tests: 0 total") can never be subtracted. */
/** go test (-json or plain) and cargo test ids, each with an independently counted failure total so a partial extraction stays fail-closed.  go -json: id "pkg::Test" per Action=fail with a Test, or the package for a package-only fail; the count
 *  is the "--- FAIL:" output lines plus package-only fails.  go plain: id is the "--- FAIL:" name, or the package of a "FAIL\tpkg" line that no test in that package explains. cargo: "test x ... FAILED" against the summed "N failed". */
function goCargoIds(output: string): string[] | null {
  const lines = output.split("\n").map((l) => l.trim()), ids: string[] = [];
  const cargo = lines.filter((l) => /^test result: /.test(l));
  if (cargo.length) {
    const count = cargo.reduce((a, l) => a + +(l.match(/(\d+) failed/)?.[1] ?? 0), 0);
    for (const l of lines) { const m = /^test (.+?) \.\.\. FAILED$/.exec(l); if (m) ids.push(m[1]!); }
    const u = [...new Set(ids)];
    return count && u.length >= count ? u : [];
  }
  const events = lines.flatMap((l) => { try { const e = l.startsWith("{") ? JSON.parse(l) : null; return e && typeof e.Action === "string" ? [e as { Action: string; Package?: string; Test?: string; Output?: string }] : []; } catch { return []; } });
  let count = 0;
  if (events.length) {
    const tested = new Set(events.filter((e) => e.Action === "fail" && e.Test).map((e) => e.Package ?? ""));
    for (const e of events) {
      if (e.Action === "output" && /^\s*--- FAIL: /.test(e.Output ?? "")) count++;
      if (e.Action !== "fail") continue;
      if (e.Test) ids.push(`${e.Package ?? ""}::${e.Test}`);
      else if (!tested.has(e.Package ?? "")) { ids.push(e.Package ?? ""); count++; }
    }
  } else if (lines.some((l) => /^(?:--- FAIL: |FAIL\t|ok\t)/.test(l))) {
    let pending = 0;
    for (const l of lines) {
      const t = /^--- FAIL: (\S+)/.exec(l), p = /^FAIL\t(\S+)(?:\t|\s+\[)/.exec(l);
      if (t) { ids.push(t[1]!); count++; pending++; } else if (p) { if (!pending) { ids.push(p[1]!); count++; } pending = 0; } else if (/^ok\t/.test(l)) pending = 0;
    }
  } else return null;
  const u = [...new Set(ids)];
  return count && u.length >= count ? u : [];
}

/** L005: bun test ids "file::name" from "(fail) name" (or a colored "✗ name") under each "file:" header, against the summed " N fail"; null when not bun output. */
function bunIds(output: string): string[] | null {
  const lines = output.split("\n"), count = lines.reduce((a, l) => a + +(/^\s*(\d+) fail$/.exec(l)?.[1] ?? 0), 0), ids: string[] = []; let file = "";
  if (!lines.some((l) => /^Ran \d+ tests? across \d+ files?\./.test(l.trim()))) return null;
  for (const l of lines) { const f = /^([\w./@-]+\.[cm]?[jt]sx?):$/.exec(l.trim()), m = /^(?:\(fail\)|✗)\s+(.+?)(?:\s+\[[\d.]+m?s\])?$/.exec(l.trim()); if (f) file = f[1]!; else if (m) ids.push(`${file}::${m[1]!.trim()}`); }
  const u = [...new Set(ids)];
  return count && ids.length >= count ? u : []; // REPEATED-NAMES: a name printed twice is one id failing twice, so the printed lines are counted against the fail total, not the distinct names (opencode tui: 26 fail lines, 22 names, and every id was dropped)
}
/** True when a failure id names the changed repo file `f`: the id carries the repo path (`packages/a/src/x.test.ts > t`), or a vitest project prefix and a path relative to
 *  the project (`|a| src/x.test.ts > t`, printed by a run from a root config with `projects`), which names `f` when `f` ends with that relative path. */
export function idNamesFile(id: string, f: string): boolean {
  if (id.includes(f)) return true;
  const m = /^\|[^|]+\|\s+(\S+?)(?:\s+>\s.*)?$/.exec(id);
  if (m && (f === m[1] || f.endsWith(`/${m[1]}`))) return true;
  // ID-PKG-RELATIVE (LOKI_E10_ID_PKG_RELATIVE, default on, =0 opts out): a package's own run prints ids relative to the package ("src/x.test.ts > t" from
  // frontend/); they name the repo file frontend/src/x.test.ts. Before it such an id never named its changed file, so a failure in it could be excused (fail open).
  const lead = /^([\w@.()[\]/-]+\.[cm]?[jt]sx?)\s+>\s/.exec(id);
  return !!lead && idPkgRelativeOn() && lead[1]!.includes("/") && f.endsWith(`/${lead[1]}`);
}
export const idPkgRelativeOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_ID_PKG_RELATIVE"] ?? "").trim());
export function failIds(raw: string): string[] {
  const output = stripAnsi(raw), gc = goCargoIds(output);
  if (gc) return gc;
  const bun = bunIds(output); if (bun) return bun;
  const jv = javaSummary(output) ?? dotnetSummary(output); // HV1-03b: surefire / gradle / javac-wrapper ids, only when they cover the vouched failed count
  if (jv) return jv.failed > 0 && jv.ids.length >= jv.failed ? jv.ids : [];
  const ids = [...new Set(output.split("\n").map((l) => ID_LINE.exec(l.trim())).flatMap((m) => (m ? [(m.slice(1).find(Boolean) ?? "").trim()] : [])).filter(Boolean))];
  const c = failCount(output);
  return c && ids.length >= c ? ids : [];
}
/** FireLater#21 (review): what differs between two runs of the same failure and nothing else. Only absolute filesystem paths (under a home, tmp, var, opt,
 *  mount or workspace root, or ending in a source or config file extension with any :line:col) become <path>, only ISO timestamps become <ts>, and a
 *  duration only when it ends the line; text inside quotes is an assertion value ("expected 'GET /p' to be ..."), so it is kept as printed except a
 *  quoted absolute path under one of those roots. "GET /p" and "GET /admin/p", "90 min" and "45 min", "timed out in 5000ms" and "100ms" stay different. */
export function normError(line: string): string {
  const root = "(?:Users|private|var|tmp|home|opt|Volumes|mnt|root|workspace)", file = "[\\w.@-]+\\.(?:[cm]?[jt]sx?|json|py|go|rs|java|kt|cs|rb|php|vue|svelte|mdx?|ya?ml|toml|css|scss|html)(?![\\w])";
  const absPath = new RegExp(`(?<![\\w.@/-])/(?:${root}/(?:[\\w.@+-]+/)*[\\w.@+-]+|(?:[\\w.@+-]+/)*${file})(?::\\d+){0,2}`, "g"), rootPath = new RegExp(`(?<![\\w.@/-])/${root}/(?:[\\w.@+-]+/)*[\\w.@+-]+(?::\\d+){0,2}`, "g");
  const outside = (t: string): string => t.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>").replace(/(?<![\d:])\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?![\d:])/g, "<time>").replace(absPath, "<path>").replace(/\s\d+(?:\.\d+)?\s?ms\)?$/, " <dur>");
  return line.replace(/\b0x[0-9a-f]{6,16}\b/gi, "<addr>").split(/('[^']*'|"[^"]*"|`[^`]*`)/).map((part, n) => (n % 2 === 0 ? outside(part) : part.replace(rootPath, "<path>"))).join("").replace(/\s+/g, " ").trim();
}
/** What node says of one failure in TAP (the block that starts at `from`): its whole error text with its code and name, never the duration that stands first.
 *  The whole text, so two failures on other values are two errors. `end` is the line after the block: nothing inside is a result. Null when it is not node's block. */
function tapError(raw: readonly string[], from: number): { text: string; end: number } | null {
  const at = /^(\s*)---$/.exec(raw[from] ?? "")?.[1]; if (at === undefined) return null;
  const stop = raw.indexOf(`${at}...`, from), block = raw.slice(from + 1, stop), first = stop < 0 ? -1 : block.findIndex((l) => l.startsWith(`${at}error: `)); if (first < 0) return null;
  const more = block.slice(first + 1), next = more.findIndex((l) => l.trim() !== "" && !l.startsWith(`${at}  `)), text = [block[first]!.slice(at.length + 7).replace(/^\|-$/, ""), ...more.slice(0, next < 0 ? more.length : next)];
  return { text: [...text, ...block.filter((l) => l.startsWith(`${at}code: `) || l.startsWith(`${at}name: `))].map((l) => l.trim()).filter(Boolean).join(" "), end: stop + 1 };
}
/** Every error line each failing id reports, sorted (a multiset: test.each and duplicate titles give one id several failures): vitest/jest print it
 *  on the first non-blank line after "FAIL  <id>" (consecutive FAIL lines vitest groups under one error share it), pytest after "FAILED <id> - ",
 *  bun above its "(fail) <name>" line (the "error:" line with its Expected/Received lines), jest/TAP/node spec on the line after the result line.
 *  go and cargo output yields no error lines, so their failures are never the same error (fail closed).
 *  Only what differs between two runs of the same failure is normalized: timestamps, durations and absolute paths (with any :line:col), so a base
 *  worktree path never makes two equal errors differ. Every other number is kept: "expected 5 to be 6" and "expected 999 to be 6" differ. */
export function errorsById(out: string): Map<string, string[]> {
  const norm = (l: string): string => normError(l);
  const raw = stripAnsi(out).split("\n"), lines = raw.map((l) => l.trim()), m = new Map<string, string[]>(), add = (id: string, e: string): void => { m.set(id, [...(m.get(id) ?? []), e]); };
  // bun test prints a failure's error above its "(fail) name" line, under a "file:" header (bunIds' ids): the "error:" line plus its Expected/Received lines.
  const bun = lines.some((l) => /^Ran \d+ tests? across \d+ files?\./.test(l)); let file = "", err: string[] = [], past = 0;
  for (const [i, l] of lines.entries()) {
    if (i < past) continue;
    if (bun) {
      const f = /^([\w./@-]+\.[cm]?[jt]sx?):$/.exec(l), m = /^(?:\(fail\)|✗)\s+(.+?)(?:\s+\[[\d.]+m?s\])?$/.exec(l);
      if (f) { file = f[1]!; err = []; } else if (/^error:/.test(l)) err = [l]; else if (err.length && /^(?:Expected|Received)\b/.test(l)) err.push(l);
      else if (m) { if (err.length) add(`${file}::${m[1]!.trim()}`, norm(err.join(" | "))); err = []; } else if (/^\((?:pass|skip|todo)\)|^✓/.test(l)) err = [];
      continue;
    }
    const py = PY_FAILED.exec(l); if (py) { add(py[1]!, norm(py[2]!)); continue; }
    // jest "bullet Suite > name", node TAP "not ok N - name", node spec "cross name" (failIds' ids): node's own TAP block by its error (tapError), else the
    // next line that is not another result line, a TAP diagnostic's "message:" value; a TAP failure with no diagnostic at all is recorded as such, so base and head compare on the same footing.
    const g = /^(?:\u25cf\s+(?!Console|Test suite failed)(.+)|not ok \d+ - (.+?)(?:\s+#.*)?|\u2716\s+(?!failing tests:)(.+?)(?:\s+\([\d.]+ms\))?)$/.exec(l);
    if (g) {
      const tap = g[2] ? tapError(raw, i + 1) : null; if (tap) { add(g[2]!.trim(), norm(tap.text)); past = tap.end; continue; }
      let e = "(no diagnostics)";
      for (const x of lines.slice(i + 1)) { if (x === "" || x === "---") continue; if (/^(?:not ok|ok) \d+|^\u25cf|^\u2716|^\u2714|^1\.\.\d+|^#/.test(x)) break; e = x.replace(/^message:\s*/, ""); break; }
      add((g[1] ?? g[2] ?? g[3]!).trim(), norm(e)); continue;
    }
    const v = /^FAIL\s+(.+)$/.exec(l); if (!v) continue;
    const next = lines.slice(i + 1).find((x) => x !== "" && !/^FAIL\s/.test(x)); if (next !== undefined) add(v[1]!.trim(), norm(next));
  }
  for (const [k, e] of m) m.set(k, e.sort());
  return m;
}
/** FAILED-NEEDS-FINDING: the failures of one run as a counted list, one entry per printed failure. `at` is what the run says it was running (the test program), so
 *  two tests of one name are two entries; `lines` is the failure's own text, masked by normError and nothing else, secrets redacted; `sum` is the hash of all of
 *  it before the redaction. `rest`: the lines outside the tests' own output that read as a failure. */
export interface FailText { at: string; id: string; lines: string[]; sum: string }
export interface FailList { texts: FailText[]; rest: string[] }
export const FAIL_LIST_MAX = 512 * 1024;
const FAILURE_WORD = /\b(?:fail(?:ed|s|ures?|ing)?|errors?|panicked|exceptions?|fatal|aborted)\b/i;
/** A run that prints each failure under its own heading ("---- name stdout ----") inside a "running N tests" part that ends in "test result:". Null when any part
 *  is not whole: another number of failures than the part counts, a failure with no text or two, a part whose program is not named. */
function headedFailures(out: string): FailList | null {
  type Part = { failed: string[]; blocks: Map<string, string[]>; listed: string[]; count: number };
  const parts: Part[] = [], names: string[] = [], rest: string[] = []; let cur: Part | null = null, block: string[] | null = null, after = false;
  for (const l of out.split("\n")) {
    if (!cur) {
      if (/^running \d+ tests?$/.test(l)) { parts.push(cur = { failed: [], blocks: new Map(), listed: [], count: -1 }); block = null; after = false; continue; }
      const h = /^\s+((?:Running|Doc-tests) \S.*)$/.exec(l); if (h) names.push(h[1]!); else if (FAILURE_WORD.test(l) && !/^\s*(?:Compiling|Checking|Download(?:ing|ed)) /.test(l)) rest.push(normError(l));
      continue;
    }
    const r = /^test result: .*?(\d+) failed/.exec(l), b = /^---- (.+) std(?:out|err) ----$/.exec(l), f = /^test (.+) \.\.\. FAILED$/.exec(l);
    if (r) { cur.count = +r[1]!; cur = null; continue; }
    if (b) { if (cur.blocks.has(b[1]!)) return null; cur.blocks.set(b[1]!, block = []); after = false; continue; }
    if (l === "failures:") { block = null; after = true; continue; }
    if (block) { block.push(l); continue; }
    if (after) { if (l.trim() === "") continue; const m = /^ {4}(\S.*)$/.exec(l); if (!m) return null; cur.listed.push(m[1]!); continue; }
    if (f) cur.failed.push(f[1]!); else if (!/^test .+ \.\.\. /.test(l) && FAILURE_WORD.test(l)) rest.push(normError(l));
  }
  if (cur || !parts.length || names.length !== parts.length) return null;
  const texts: FailText[] = [], same = (a: string[], b: string[]): boolean => a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");
  for (const [i, p] of parts.entries()) {
    if (p.failed.length !== p.count || !same(p.failed, p.listed) || !same(p.failed, [...p.blocks.keys()])) return null;
    for (const [id, ls] of p.blocks) texts.push(failText(names[i]!, id, ls));
  }
  return texts.length ? { texts, rest: rest.sort() } : null;
}
const failText = (at: string, id: string, raw: readonly string[]): FailText => { const lines = raw.map(normError).filter(Boolean); return { at, id, lines: redactSecrets(lines.join("\n")).split("\n"), sum: createHash("sha256").update([at, id, ...lines].join("\n")).digest("hex") }; };
/** The list of a red run, read by the headings above or by errorsById. Null when the output may have been cut, a failure is without a text, or the list is too long to keep. */
export function failList(raw: string): FailList | null {
  if (Buffer.byteLength(raw, "utf8") >= CAPTURE_CUT_BYTES) return null;
  const out = stripAnsi(raw), ids = comparableIds(failIds(out)); if (!ids.length) return null;
  const errs = errorsById(out), list = headedFailures(out) ?? (ids.every((i) => errs.has(i)) ? { texts: ids.flatMap((i) => errs.get(i)!.map((e) => failText("", i, [e]))), rest: [] } : null);
  return list && list.texts.reduce((n, t) => n + t.lines.join("\n").length, 0) <= FAIL_LIST_MAX ? list : null;
}
/** What `head` says of a failure that no run on base said: a line that is new, or a line both base runs printed that is gone. Null when there is none. A line that
 *  differs between the two base runs changes by itself: a head line is that line again when every word both base runs agree on is in its place. With one base run only
 *  numbers can be told to change. This never makes two failures the same: it only says that nothing new was shown. */
export function newInText(head: readonly string[], one: readonly string[], two: readonly string[] | null): string | null {
  const b2 = two ?? one, words = (l: string): string[] => l.split(/(\w+)/), known = new Set([...one, ...b2]), h = new Set(head), s1 = new Set(one), s2 = new Set(b2);
  const v1 = two ? one.filter((l) => !s2.has(l)) : one, v2 = two ? b2.filter((l) => !s1.has(l)) : one;
  const again = (l: string): boolean => { const w = words(l); return v1.some((x) => { const a = words(x); return a.length === w.length && v2.some((y) => { const c = words(y); return c.length === w.length && (two !== null || x === y) && w.every((t, i) => t === a[i] || (two ? a[i] !== c[i] : /\d/.test(t) && /\d/.test(a[i]!))); }); }); };
  const hint = (l: string): boolean => /^note: run with /.test(l); // printed by whichever failure comes first
  return head.find((l) => !known.has(l) && !hint(l) && !again(l)) ?? (two ? one.find((l) => s2.has(l) && !h.has(l) && !hint(l)) : undefined) ?? null;
}
/** UNSTARTED (LOKI_E10_UNSTARTED, default on, =0 opts out; realpr 07 on 11.200.0, #752): the one error every failing test of a run stopped on before it ran,
 *  or null. Non-null only when the run passed no test, parsed at least one failing id, every failing id has error lines (errorsById, plus pytest's
 *  "ERROR <id> - <message>" summary lines for errors at setup, and ids with spaces in their parameters), all of them the same lines, and those lines say something was missing before a test
 *  could start (a connection refused, a module or executable not found: check_result.ts isStartFailure). A run where any test passed, any two failures
 *  differ, or any failure reads otherwise gives null. Verify compares it with the same command's run on the base commit: the same signature on both
 *  sides means nothing ran on either, so the check is "not run here", never the change's failure, and never lifted to VERIFIED. */
export const unstartedOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_UNSTARTED"] ?? "").trim());
export function unstartedSignature(raw: string): string | null {
  if (!unstartedOn()) return null;
  const out = stripAnsi(raw), ids = failIds(out); if (ids.length === 0 || startFacts(out).passed) return null;
  const errs = errorsById(out);
  for (const l of out.split("\n").map((x) => x.trim())) { const m = PY_STOPPED.exec(l); if (m && !errs.has(m[1]!)) errs.set(m[1]!, [normError(m[2]!)]); }
  const sigs = new Set<string>(); // an id cut at a space matches the whole one it starts
  for (const id of ids) { const e = errs.get(id) ?? [...errs.entries()].find(([k]) => k.endsWith(` > ${id}`) || (k.startsWith(id) && /^\s/.test(k.slice(id.length))))?.[1]; if (!e?.length) return null; sigs.add(e.join(" | ")); if (sigs.size > 1) return null; }
  const sig = [...sigs][0]!;
  return isStartFailure(sig) ? sig.slice(0, 300) : null;
}
/** FireLater#21 (review): vitest's "Unhandled Errors" block (and its "Errors  N error" summary line), jest's and node's unhandled rejection reports. They name
 *  no failing id, so errorsById cannot see them; a run that has one is the same as base only when base printed the same block. The marker lines plus the
 *  error lines under each header, normalized and sorted; [] when the output has no such block. */
export function unhandledBlock(out: string): string[] {
  const lines = stripAnsi(out).split("\n").map((l) => l.trim()), res: string[] = [];
  for (const [i, l] of lines.entries()) {
    if (/^[\u23af\-=\s]*Unhandled (?:Errors?|Rejections?|Exceptions?)\b/i.test(l) || /\bunhandled (?:promise )?(?:errors?|rejections?)\b/i.test(l) || /^Errors\s+\d+ errors?\b/.test(l)) {
      res.push(normError(l.replace(/^[\u23af\-=\s]+|[\u23af\-=\s]+$/g, "")));
      if (/Unhandled (?:Rejection|Exception|Error)\b/i.test(l) || /Unhandled (?:Errors?|Rejections?)\b/.test(l)) for (const x of lines.slice(i + 1, i + 6)) { if (x === "" || /^[\u23af\-=]{3,}/.test(x)) break; res.push(normError(x)); }
    }
  }
  return [...new Set(res)].sort();
}
/** True when every failing id has error lines on head and fails on base with the same normalized lines, the same number of times (equal sorted
 *  multisets: a test.each case newly failing with another error under the same id is a different error). An id with no head error line (its FAIL
 *  line was never printed or was cut) or none on base is not the same error. failIds also lists a test's bare title (vitest's "× title" line): it
 *  stands for the full ids that end in " > title". `head` and `base` are outputs or their errorsById maps (a baseline stores the map as a record). */
export function sameErrors(head: string | Map<string, string[]>, base: string | Map<string, string[]> | Record<string, string[]>, ids: string[] | undefined): boolean {
  const asMap = (x: string | Map<string, string[]> | Record<string, string[]>): Map<string, string[]> => typeof x === "string" ? errorsById(x) : x instanceof Map ? x : new Map(Object.entries(x));
  const h = asMap(head), b = asMap(base), all = ids ?? [], eq = (x: string[] = [], y: string[] = []): boolean => x.length === y.length && x.every((e, n) => e === y[n]);
  const keys = (i: string): string[] => (h.has(i) ? [i] : [...h.keys()].filter((k) => k.endsWith(` > ${i}`)));
  return all.length > 0 && all.every((i) => { const ks = keys(i); return ks.length > 0 && ks.every((k) => eq(b.get(k), h.get(k))); });
}
/** SILENT-IDS (LOKI_E10_SILENT_IDS, default on; =0/off/false/no opts out). A runner can name a failing test and print no message for it that a parser can
 *  attach to the id (a wrapper that prints "FAILED <id>" in a box, a failure whose text sits in a block above the result line). sameErrors calls such an id
 *  "not the same error", so a suite whose ids all fail on base too was still counted against the change (closed-set-2: opencode core 11 of 27 shared ids,
 *  server 2 of 6, hermes-agent 7 of 7 and 468 of 468). For an id red on both sides with no error line on EITHER side the question becomes: did the change
 *  show up in the failure at all? It is the same failure only when every head output line that names a changed file or a changed symbol also appears on
 *  base, as a multiset, after the run-to-run noise is masked (normError and errorShape: absolute paths, timestamps, durations, hex ids, the directories and
 *  :line:col of a file reference). A change that breaks an already-red test in a new way prints a line about itself (a frame in the edited file, an error
 *  from the edited function) that base did not print. Guards: an id with an error line on one side only is never the same; where both sides print a failed
 *  count, head's may not be higher; more lines than the bound means not comparable. Ids that do have error lines are compared by sameErrors as before. */
/** The failed count a run printed, whatever the runner: the known summary lines, bun's "N fail" lines summed, else the last line that says "N failed". */
export function failedCount(out: string): number | null {
  const t = stripAnsi(out), known = failCount(t); if (known !== null) return known;
  const bun = [...t.matchAll(/^\s*(\d+) fail$/gm)], last = t.split("\n").reverse().map((l) => /\b(\d+) failed\b/.exec(l)).find(Boolean);
  const line = bun.length ? bun.reduce((a, m) => a + +m[1]!, 0) : last ? +last[1]! : null, closed = javaSummary(t)?.failed; // javaSummary also reads CTest, XCTest, Swift Testing and Bazel
  return closed === undefined ? line : Math.max(closed, line ?? 0); // mixed output never reads fewer failures than a printed line says
}
export const silentIdsOn = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env["LOKI_E10_SILENT_IDS"] ?? "").trim());
export const CHANGE_LINES_MAX = 5000;
/** A captured output this long may have been cut: the base runner keeps the last 8 MiB of a run and the shell helper the first 16 MiB of each stream, so
 *  the lines that would name the change can be the ones that were dropped. Past it, nothing is compared (the smaller cap, less a margin, for both sides). */
export const CAPTURE_CUT_BYTES = 8 * 1024 * 1024 - 4096;
/** A per-file check keeps only the last 64 KiB of its output (verify.ts runOnce, and the base run cache), so its outputs are cut far below the suite cap.
 *  The tail is cut before colour codes are stripped, so a cut output can be somewhat shorter than 64 KiB: the threshold leaves 8 KiB for that. */
export const PER_FILE_CUT_BYTES = 65536 - 8192;
/** The masked lines of `out` that name a changed file or symbol, sorted (a multiset); null past the bound, or when the capture itself may have been cut
 *  (`cutAt`: CAPTURE_CUT_BYTES for a suite, PER_FILE_CUT_BYTES for a per-file check), so nothing is compared on a truncated list or a truncated output.
 *  A frame printed as `File "x.py", line 12, in f` carries its line number apart from the file: the same noise errorShape masks in x.py:12, masked here. */
export function changeLines(out: string, changed: readonly string[], symbols: readonly string[] = [], max = CHANGE_LINES_MAX, cutAt = CAPTURE_CUT_BYTES): string[] | null {
  if (Buffer.byteLength(out, "utf8") >= cutAt) return null;
  const names = lineNamesChange(changed, symbols), res: string[] = [];
  for (const raw of stripAnsi(out).split("\n")) { const l = raw.trim(); if (!l || !names(l)) continue; res.push(errorShape(normError(l)).replace(/\bline \d+\b/g, "line <n>")); if (res.length > max) return null; }
  return res.sort();
}
/** True when every line of `head` is in `base` at least as many times (both multisets). */
export function linesCovered(head: readonly string[], base: readonly string[]): boolean {
  const left = new Map<string, number>(); for (const l of base) left.set(l, (left.get(l) ?? 0) + 1);
  for (const l of head) { const n = left.get(l) ?? 0; if (n === 0) return false; left.set(l, n - 1); }
  return true;
}
export interface SideFacts { lines: readonly string[] | null; failed: number | null }
/** sameErrors plus SILENT-IDS. `silent` is how many of the ids were compared by the lines naming the change (0 when the rule was not needed or is off). */
export function sameFailures(head: string | Map<string, string[]> | Record<string, string[]>, base: string | Map<string, string[]> | Record<string, string[]>, ids: readonly string[] | undefined, hf?: SideFacts, bf?: SideFacts): { same: boolean; silent: number } {
  const asMap = (x: string | Map<string, string[]> | Record<string, string[]>): Map<string, string[]> => typeof x === "string" ? errorsById(x) : x instanceof Map ? x : new Map(Object.entries(x));
  const h = asMap(head), b = asMap(base), all = [...(ids ?? [])], no = { same: false, silent: 0 };
  if (all.length === 0) return no;
  if (!silentIdsOn()) return { same: sameErrors(h, b, all), silent: 0 };
  const keys = (m: Map<string, string[]>, i: string): string[] => (m.has(i) ? [i] : [...m.keys()].filter((k) => k.endsWith(` > ${i}`))), has = (m: Map<string, string[]>, i: string): boolean => keys(m, i).some((k) => (m.get(k) ?? []).length > 0);
  const loud: string[] = [], silent: string[] = [];
  for (const i of all) { const hh = has(h, i), bb = has(b, i); if (hh && bb) loud.push(i); else if (!hh && !bb) silent.push(i); else return no; } // an error line on one side only is not the same failure
  if (loud.length && !sameErrors(h, b, loud)) return no;
  if (silent.length === 0) return { same: true, silent: 0 };
  if (!hf || !bf || hf.lines === null || bf.lines === null) return no; // nothing to compare the silent ids by
  if (hf.failed !== null && bf.failed !== null && hf.failed > bf.failed) return no; // head fails more tests than base did
  return linesCovered(hf.lines, bf.lines) ? { same: true, silent: silent.length } : no;
}
/** What one failure printed by itself, where errorsById has none of it (go, cargo) or its first line only (jest): the lines of its own block without the source beside them. Null when the
 *  output has no such block. A go or cargo test fails on what it asserts, whatever words it prints. */
export function failureText(out: string, id: string): string[] | null {
  const lines = stripAnsi(out).split("\n"), name = id.split("::").pop()!, block = (from: number, stop: RegExp): string[] => { const n = lines.slice(from).findIndex((l) => stop.test(l)); return lines.slice(from, n < 0 ? undefined : from + n); };
  const events = lines.flatMap((l) => { try { const e = l.startsWith("{") ? JSON.parse(l) as { Action?: string; Package?: string; Test?: string; Output?: string } : null; return e?.Action === "output" && e.Test !== undefined && (e.Test === name || e.Test.startsWith(`${name}/`)) && id === `${e.Package ?? ""}::${name}` ? [e.Output ?? ""] : []; } catch { return []; } });
  const at = lines.findIndex((l) => l.trim().startsWith(`--- FAIL: ${name} `)), go = events.length > 0 ? events.join("").split("\n") : at >= 0 ? block(at + 1, /^\S/) : null;
  if (go) return ["assertion", ...go.map((l) => l.replace(/^\s*[\w./-]+\.go:\d+:\s*/, "").trim()).filter((l) => l && !/^(?:===|---)\s|^goroutine |\.go:\d+|\+0x/.test(l))];
  const rust = lines.findIndex((l) => l.trim() === `---- ${id} stdout ----`);
  if (rust >= 0) return ["assertion", ...block(rust + 1, /^(?:---- .+ ----|failures:)$/).map((l) => l.trim().replace(/^assertion failed: .*$/, "").replace(/`left (==|!=) right`/, "")).filter((l) => l && !/^thread '.*panicked at|^note: |^stack backtrace:/.test(l))];
  const jest = lines.findIndex((l) => l.trim() === `\u25cf ${id}`), own = jest >= 0 ? block(jest + 1, /^\s*\u25cf |^Test Suites:|^Tests:/).filter((l) => l.trim() && !/^\s*(?:>\s*)?\d+ \||^\s*\||^\s*at\s/.test(l)) : [];
  return own.length > 1 ? own.map((l) => l.trim()) : null;
}
/** G9: true when a failed assertion says no value: nothing, only true and false, or only words of its own. Such a text reads the same whatever the code gave, so "the same failure as on base" says
 *  nothing about the change. The source of the assertion is no value it saw. An error that is no assertion (a missing name, a refused connection) is left to the other rules. */
export function saysNoValue(lines: readonly string[] | undefined): boolean {
  const said = (lines ?? []).map(stripAnsi).filter((l) => !/^\s*(?:\u2139|#)\s/.test(l)).join("\n").replace(/evaluated to a falsy value:?[\s\S]*/i, "falsy").replace(/\b(?:code|name): '[^']*'|\[ERR_\w+\]|\(no diagnostics\)/g, "assertion")
    // node prints its whole message as a quoted string ('false == true', 'your words'): those quotes are no value. Quotes left inside are ones it saw.
    .replace(/^(["'`])(.*)\1(?=(?: assertion)+$)/gm, "$2").replace(/Expected "actual"/g, "Expected actual").trim();
  return said === "" || (/assert|expect|falsy|truthy|\b(?:true|false)\b/i.test(said) && !/\d|(?<!\w)["'`]|\b(?:null|undefined|None|NaN|nil)\b/.test(said)); // a quote inside a word is an apostrophe
}
export const SILENT_IDS_NOTE = "red before and after; the runner printed no message for them, so they were compared by the lines naming the change";
/** fl24: half of the second chance when sameErrors says the text differs (noiseOnlyErrors). True when every id has head error lines and none of them
 *  names a changed file (its repo path, or its file name when that has an extension) or a changed symbol (a whole word, 3 characters or more). The
 *  caller has already required the id red on base and the test file untouched; go and cargo output carries no error lines, so it never passes (fail
 *  closed). Excusing on this is listed NOT PROVEN by the caller: the text was not shown equal. */
export function errorsNameNoChange(head: string | Map<string, string[]> | Record<string, string[]>, ids: readonly string[], changed: readonly string[], symbols: readonly string[] = []): boolean {
  const h = typeof head === "string" ? errorsById(head) : head instanceof Map ? head : new Map(Object.entries(head)), names = lineNamesChange(changed, symbols);
  const keys = (i: string): string[] => (h.has(i) ? [i] : [...h.keys()].filter((k) => k.endsWith(` > ${i}`)));
  return ids.length > 0 && ids.every((i) => { const ks = keys(i); return ks.length > 0 && ks.every((k) => (h.get(k) ?? []).length > 0 && !(h.get(k) ?? []).some(names)); });
}
/** fl24: an error line with only its run-to-run noise masked, outside quoted text: the directories of a relative file path (a stack frame read from
 *  another worktree), the :line:col after a file name, hex ids and durations. Quoted values and every other number are kept as printed (normError's rule):
 *  "expected 'GET /admin/p' to be 'GET /p'" and "expected 5 to be 6" are the assertion, never noise; an AssertionError and a TypeError never match. */
export const errorShape = (line: string): string => line.split(/('[^']*'|"[^"]*"|`[^`]*`)/).map((part, n) => (n % 2 === 1 ? part : part
  .replace(/\/?(?:[\w.@-]+\/)+([\w.@-]+\.\w+)/g, "$1").replace(/(\.\w+):\d+(?::\d+)?/g, "$1:<n>").replace(/\b0x[0-9a-f]+\b/gi, "<hex>").replace(/\b\d+(?:\.\d+)?\s?ms\b/g, "<dur>"))).join("").replace(/\s+/g, " ").trim();
/** sameErrors on errorShape: every id has head error lines and fails on base with lines of the same shapes, the same number of times. */
export function sameErrorShape(head: string | Map<string, string[]> | Record<string, string[]>, base: string | Map<string, string[]> | Record<string, string[]>, ids: readonly string[]): boolean {
  const asMap = (x: string | Map<string, string[]> | Record<string, string[]>): Map<string, string[]> => typeof x === "string" ? errorsById(x) : x instanceof Map ? x : new Map(Object.entries(x));
  const h = asMap(head), b = asMap(base), shapes = (x: string[] = []): string => x.map(errorShape).sort().join("\n");
  const keys = (i: string): string[] => (h.has(i) ? [i] : [...h.keys()].filter((k) => k.endsWith(` > ${i}`)));
  return ids.length > 0 && ids.every((i) => { const ks = keys(i); return ks.length > 0 && ks.every((k) => b.has(k) && (h.get(k) ?? []).length === (b.get(k) ?? []).length && shapes(h.get(k)) === shapes(b.get(k))); });
}
/** fl24: the one second-chance rule when sameErrors is false: the same error shapes as base (noise only) and no failure naming the change. */
export const noiseOnlyErrors = (head: string | Map<string, string[]> | Record<string, string[]>, base: string | Map<string, string[]> | Record<string, string[]>, ids: readonly string[], changed: readonly string[], symbols: readonly string[] = []): boolean =>
  sameErrorShape(head, base, ids) && errorsNameNoChange(head, ids, changed, symbols);
/** A predicate: does this error line name a changed file (its repo path, or its file name when that has an extension and 4+ characters) or a changed symbol (a whole word, 3+ characters)? */
export function lineNamesChange(changed: readonly string[], symbols: readonly string[] = []): (line: string) => boolean {
  const word = (l: string, w: string): boolean => new RegExp(`(?<![\\w$])${escapeRegex(w)}(?![\\w$])`).test(l);
  const files = changed.flatMap((f) => { const b = f.slice(f.lastIndexOf("/") + 1); return /\.\w+$/.test(b) && b.length >= 4 ? [f, b] : [f]; }), syms = symbols.filter((s) => s.length >= 3);
  return (l) => files.some((f) => l.includes(f) && word(l, f)) || syms.some((s) => word(l, s));
}
/** FireLater#21: the ids two runs are compared by. vitest prints a test's bare title on its "x" line in one version ("x bg", 5.x) and the describe path in
 *  another ("x page 1 > bg", 2.1.9), and Loki's batched per-file text prints the bare title; only the full "file > describe > title" ids from FAIL
 *  lines agree across them. When a list has full ids, only those are compared; otherwise (pytest, go, cargo) every id is. */
export function comparableIds(ids: readonly string[]): string[] {
  const full = ids.filter((i) => /^(?![^>]*::)[^>]*\.[cm]?[jt]sx? > /.test(i)); // a pytest id whose parameters hold ".js > " is not one
  return full.length ? full : [...ids];
}

/** A runner error before any test ran that the change cannot have caused by itself: no tests found, a config that fails to load or resolve, zero items collected.
 *  Deliberately excludes "cannot find module", "error during collection" and "test suite failed to run": those are how a typo'd import, a renamed symbol or a
 *  syntax error in the change's own code surface, and a fix round repairs them cheaply. The one definition of this shape; a group carries no ids, so it reads the text. */
const ENV_SHAPED = /no tests? (?:found|executed|to run)|no test files found|failed to (?:load|resolve) config|collected 0 items/i;
export const environmentShaped = (groups: readonly Pick<FailureGroup, "signature" | "sample">[]): boolean => groups.length > 0 && groups.every((g) => ENV_SHAPED.test(`${g.signature}\n${g.sample ?? ""}`));
