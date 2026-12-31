// estate/cobol/jcl.ts: JCL jobs, procs and include members: which job runs which program, and which dataset each DD names.
// New file: no other file reads JCL.
import type { Facts, Place } from "./facts.ts";
import type { DdUse, Program } from "./program.ts";
import type { Miss } from "./source.ts";

interface Statement extends Place { name: string; op: string; operand: string; /** In-stream data after DD * or DD DATA. */ data: { lines: string[]; line: number } | null }
interface Param { key: string; value: string }
type Symbols = Map<string, string>;

// ---- statements ----

const OPS = new Set("JOB EXEC DD PROC PEND SET INCLUDE JCLLIB OUTPUT CNTL ENDCNTL IF THEN ELSE ENDIF COMMAND EXPORT NOTIFY SCHEDULE XMIT".split(" "));

/** Takes the operand up to its first blank outside quotes. `open`: a quoted text goes on in the next line. */
function operandOf(text: string, quoted: boolean): { text: string; open: boolean } {
  let open = quoted;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "'") open = !open;
    else if (text[i] === " " && !open) return { text: text.slice(0, i), open };
  }
  return { text, open };
}

export function jclStatements(file: string, lines: readonly string[], miss: Miss): Statement[] {
  const out: Statement[] = [];
  const text = (i: number): string => lines[i]!.replace(/[\x00-\x1f\ufeff]/g, " ");
  const gather = (from: number, ends: (l: string) => boolean): string[] => {
    const got: string[] = [];
    for (let k = from; k < lines.length && !ends(lines[k]!); k++) got.push(text(k).slice(0, 72));
    return got;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = text(i);
    if (raw.trim() === "" || raw.startsWith("//*") || raw.startsWith("/*")) continue;
    if (!raw.startsWith("//")) { // data with no DD * before it is SYSIN
      const data = gather(i, (l) => l.startsWith("//") || l.startsWith("/*"));
      out.push({ name: "SYSIN", op: "DD", operand: "*", data: { lines: data, line: i + 1 }, file, line: i + 1 });
      i += data.length - 1;
      continue;
    }
    const line = i + 1;
    const body = raw.slice(0, 71).trimEnd();
    if (body === "//") {
      out.push({ name: "", op: "END", operand: "", data: null, file, line });
      continue;
    }
    const m = /^\/\/(\S*) +(\S+)(?: +|$)/.exec(body);
    if (!m || !OPS.has(m[2]!.toUpperCase())) {
      miss(file, line, "this is no JCL statement this reader knows");
      continue;
    }
    const op = m[2]!.toUpperCase();
    if (op === "IF") { // both branches can run, so both are read
      while (!/\bTHEN\b/i.test(text(i)) && lines[i + 1]?.startsWith("// ")) i++;
      continue;
    }
    if (op === "ELSE" || op === "ENDIF" || op === "THEN") continue;
    // The text of a quoted operand can reach column 71, so its blanks count.
    let got = operandOf(raw.slice(m[0].length, 71), false);
    const parts = [got.text];
    while (got.open || got.text.endsWith(",")) {
      let k = i + 1;
      while (lines[k]?.startsWith("//*")) k++;
      if (!lines[k]?.startsWith("// ") || text(k).slice(2, 71).trim() === "") {
        miss(file, line, `the ${op} statement ${m[1]} is not complete: its next line is missing`);
        break;
      }
      const wasOpen = got.open;
      got = operandOf(wasOpen ? text(k).slice(15, 71) : text(k).slice(2, 71).trimStart(), wasOpen);
      parts.push(got.text);
      i = k;
    }
    while (/\S/.test(text(i)[71] ?? "") && lines[i + 1]?.startsWith("// ") && !OPS.has(text(i + 1).slice(2).trim().split(" ", 1)[0]!.toUpperCase())) i++; // a comment that goes on
    const operand = parts.join("");
    const st: Statement = { name: m[1]!.toUpperCase(), op, operand, data: null, file, line };
    if (op === "DD" && /^(?:\*|DATA)(?:,|$)/i.test(operand)) {
      const dlm = /(?:^|,)DLM=(?:'([^']{1,18})'|([^,]{1,18}))/i.exec(operand);
      const end = dlm ? dlm[1] ?? dlm[2]! : "/*";
      const star = operand.startsWith("*") && !dlm;
      const data = gather(i + 1, (l) => l.startsWith(end) || (star && l.startsWith("//")));
      st.data = { lines: data, line: i + 2 };
      i += data.length;
      if (lines[i + 1]?.startsWith(end)) i++;
    }
    out.push(st);
  }
  return out;
}

/** Operands at the top level: A,B=(C,D),E='F,G'. */
function paramsOf(operand: string): Param[] {
  const out: Param[] = [];
  let depth = 0, quoted = false, from = 0;
  const add = (to: number): void => {
    const part = operand.slice(from, to);
    const m = /^([A-Z0-9$#@.]{1,40})=/i.exec(part);
    if (part) out.push(m ? { key: m[1]!.toUpperCase(), value: part.slice(m[0].length) } : { key: "", value: part });
    from = to + 1;
  };
  for (let i = 0; i < operand.length; i++) {
    const c = operand[i];
    if (c === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) add(i);
  }
  add(operand.length);
  return out;
}
const paramOf = (params: readonly Param[], ...keys: string[]): string | undefined => params.find((p) => keys.includes(p.key))?.value;
const unquoted = (s: string): string => (s.length > 1 && s.startsWith("'") && s.endsWith("'") ? s.slice(1, -1).replaceAll("''", "'") : s);
/** &NAME and &NAME. take their value; && starts the name of a temporary dataset. */
const withSymbols = (text: string, symbols: Symbols): string =>
  text.includes("&") ? text.replace(/&(&?)([A-Z$#@][A-Z0-9$#@]{0,7})(\.?)/gi, (all, two: string, name: string) => (two ? all : symbols.get(name.toUpperCase()) ?? all)) : text;
const unresolved = (s: string): string[] => [...s.matchAll(/&&?[A-Z$#@][A-Z0-9$#@]{0,7}|%%\w+/gi)].map((m) => m[0]).filter((x) => !x.startsWith("&&"));

// ---- steps ----

/** `certain` is false for what comes from a proc or include member that was one of several with its name. */
interface Dd extends Place { name: string; params: Param[]; data: Statement["data"]; certain: boolean }
interface Step extends Place { name: string; program: string; parm: string; dds: Dd[]; certain: boolean }

/** What the program side knows, for the names in EXEC PGM=. */
export interface Programs {
  resolve(name: string, at: Place): { id: string; program: Program | null; certain: boolean };
  /** A DD name to each program that uses it, among `main` and everything it calls. */
  ddsOf(main: Program): ReadonlyMap<string, readonly { program: Program; use: DdUse }[]>;
}
interface Member { file: string; statements: Statement[] }

const READS: Readonly<Record<string, RegExp>> = { SORT: /^(?:SORTIN\d*|SORTJNF\d|SORTDBIN)$/, COPY: /^(?:SYSUT1|IN\d*)$/ };
const WRITES: Readonly<Record<string, RegExp>> = { SORT: /^(?:SORTOUT|SORTOF\w+|SORTXSUM)$/, COPY: /^(?:SYSUT2|OUT\d*)$/ };
const TOOL: Readonly<Record<string, string>> = { SORT: "SORT", DFSORT: "SORT", ICEMAN: "SORT", SYNCSORT: "SORT", IEBGENER: "COPY", ICEGENER: "COPY", IEBCOPY: "COPY", IEBUPDTE: "COPY" };
const LIBRARIES = new Set(["STEPLIB", "JOBLIB", "SYSLIB", "SYSPROC", "SYSEXEC", "DBRMLIB", "STEPCAT", "JOBCAT", "DFSRESLB", "IMS", "SYSIN", "SYSTSIN"]);
const TSO = new Set(["IKJEFT01", "IKJEFT1A", "IKJEFT1B"]);

export function readJcl(members: readonly Member[], facts: Facts, programs: Programs): void {
  const miss = facts.miss.bind(facts);
  const stem = (f: string): string => f.replace(/^.*\//, "").replace(/\.[^.]*$/, "").toUpperCase();
  const byStem = new Map<string, Member[]>();
  const used = new Set<Member>();
  for (const m of members) byStem.set(stem(m.file), [...(byStem.get(stem(m.file)) ?? []), m]);
  const has = (m: Member, op: string): boolean => m.statements.some((s) => s.op === op);
  const idFor = (kind: string, name: string, file: string): string => (facts.has(`${kind}:${name}`) ? `${kind}:${name}@${file}` : `${kind}:${name}`);
  const procs = new Map<Member, string>(), includes = new Map<Member, string>();
  for (const m of members) {
    if (m.statements.length === 0) {
      miss(m.file, null, "no JCL statement in it");
      continue;
    }
    if (has(m, "JOB")) continue;
    const first = m.statements.find((s) => s.op !== "END")!;
    if (!first) continue;
    const proc = first.op === "PROC", kind = proc ? "proc" : "jcl-include", name = stem(m.file);
    if (facts.has(`${kind}:${name}`)) miss(m.file, first.line, `another file also holds ${name}: jobs that name it are linked to the first one`);
    (proc ? procs : includes).set(m, facts.unit(idFor(kind, name, m.file), kind, name, first, true));
  }
  const pick = (name: string, from: ReadonlyMap<Member, string>): { member: Member; id: string; certain: boolean } | null => {
    const all = (byStem.get(name) ?? []).filter((m) => from.has(m));
    return all[0] ? { member: all[0], id: from.get(all[0])!, certain: all.length === 1 } : null;
  };

  interface Scope { owner: string; inStream: Map<string, { id: string; body: Statement[]; certain: boolean }>; /** Inside a member that may not be the one used. */ doubt: boolean; stack: string[]; /** Report symbols with no value. */ strict: boolean; /** Shared by every proc a job opens. */ count: { n: number } }

  /** Runs through the statements of a job or proc and gives its steps, procs opened up and symbols filled in. */
  const walk = (body: readonly Statement[], symbols: Symbols, scope: Scope): Step[] => {
    const out: Step[] = [];
    let current: { at: Statement; params: Param[]; dds: Dd[]; symbols: Symbols; certain: boolean } | null = null;
    let ddName = "";
    let inside: { id: string; until: number; certain: boolean }[] = []; // the include members the walk is in
    let guessedSet = false; // a SET of a doubtful member holds for all that follows
    const sureHere = (): boolean => !scope.doubt && !guessedSet && inside.every((x) => x.certain);
    const complete = (): void => {
      if (!current) return;
      const { at, params, dds, certain } = current;
      const env = current.symbols;
      current = null;
      const pgm = paramOf(params, "PGM");
      if (pgm !== undefined) {
        if (pgm.startsWith("*.")) return miss(at.file, at.line, `step ${at.name} runs the program that ${pgm} names: it is not known`);
        out.push({ name: at.name, program: unquoted(pgm).toUpperCase(), parm: unquoted(paramOf(params, "PARM") ?? ""), dds, certain, file: at.file, line: at.line });
        return;
      }
      const name = (paramOf(params, "PROC") ?? params.find((x) => x.key === "")?.value ?? "").toUpperCase();
      if (!name) return miss(at.file, at.line, `step ${at.name} names no program and no proc`);
      const own = scope.inStream.get(name);
      const found = own ? null : pick(name, procs);
      const id = own?.id ?? found?.id;
      if (!id) {
        const gone = `proc:${name}`;
        if (!facts.has(gone)) miss(at.file, at.line, `proc ${name} is not among the files: the programs and datasets of its steps are not known`);
        facts.link(scope.owner, facts.unit(gone, "missing-proc", name, at), "runs", at, certain && unresolved(name).length === 0);
        for (const d of dds) if (paramOf(d.params, "DSN", "DSNAME") !== undefined) miss(d.file, d.line, `DD ${d.name} goes to proc ${name}, which is not among the files: whether its dataset is read or written is not known`);
        return;
      }
      const sure = certain && (own ? own.certain : found!.certain);
      facts.link(scope.owner, id, "runs", at, sure);
      if (found) used.add(found.member);
      if (scope.stack.includes(id) || scope.stack.length > 15) return miss(at.file, at.line, `proc ${name} runs itself: it is not opened again`);
      const inner = new Map(env);
      const statements = own?.body ?? found!.member.statements;
      const head = statements.find((s) => s.op === "PROC");
      const given = new Map(params.filter((x) => x.key && !x.key.includes(".")).map((x) => [x.key, unquoted(x.value)]));
      if (head) for (const d of paramsOf(head.operand)) if (d.key) inner.set(d.key, withSymbols(unquoted(d.value), inner));
      for (const [k, v] of given) inner.set(k, v);
      const steps = walk(statements.filter((s) => s !== head && s.op !== "PEND" && s.op !== "END"), inner, { ...scope, doubt: !sure, stack: [...scope.stack, id] });
      override(steps, dds, at);
      for (const p of params) {
        const [key, step] = p.key.split(".");
        const target = key === "PARM" ? (step ? steps.find((s) => s.name === step) : steps[0]) : undefined;
        if (target) target.parm = unquoted(p.value);
      }
      for (const s of steps) out.push(s);
    };
    for (let i = 0; i < body.length; i++) {
      const st = body[i]!;
      inside = inside.filter((x) => i < x.until);
      if (++scope.count.n > 1_000_000) {
        miss(st.file, st.line, "procs and include members add more than 1000000 statements: the rest is left out");
        break;
      }
      const operand = withSymbols(st.operand, symbols);
      if (scope.strict && st.op !== "JOB" && !(st.op === "DD" && st.data)) {
        for (const s of new Set(unresolved(operand))) miss(st.file, st.line, `symbol ${s} has no value here: names that hold it are not certain`);
      }
      switch (st.op) {
        case "SET":
          for (const p of paramsOf(operand)) if (p.key) symbols.set(p.key, unquoted(p.value));
          break;
        case "PROC": {
          const end = body.findIndex((s, k) => k > i && s.op === "PEND");
          const to = end < 0 ? body.length : end;
          const id = `proc:${scope.owner.slice(scope.owner.indexOf(":") + 1)}.${st.name}`;
          scope.inStream.set(st.name, { id: facts.unit(id, "proc", st.name, st, true), body: body.slice(i, to), certain: sureHere() });
          if (end < 0) miss(st.file, st.line, `proc ${st.name} has no PEND`);
          i = to;
          break;
        }
        case "INCLUDE": {
          const name = (paramOf(paramsOf(operand), "MEMBER") ?? "").toUpperCase();
          const found = pick(name, includes);
          if (!found) {
            if (!facts.has(`jcl-include:${name}`)) miss(st.file, st.line, `include member ${name} is not among the files: its statements are missing here`);
            facts.link(scope.owner, facts.unit(`jcl-include:${name}`, "missing-include", name, st), "includes", st, sureHere() && unresolved(name).length === 0);
          } else if (inside.some((x) => x.id === found.id) || inside.length > 15) miss(st.file, st.line, `include member ${name} includes itself: it is not read again`);
          else {
            used.add(found.member);
            const sure = found.certain && sureHere();
            facts.link(scope.owner, found.id, "includes", st, sure);
            // Its statements stand here as if written here, so its DDs belong to the step that is open.
            const added = found.member.statements.filter((s) => s.op !== "END");
            body = [...body.slice(0, i + 1), ...added, ...body.slice(i + 1)];
            inside = [...inside.map((x) => ({ ...x, until: x.until + added.length })), { id: found.id, until: i + 1 + added.length, certain: sure }];
            guessedSet ||= !sure && added.some((s) => s.op === "SET");
          }
          break;
        }
        case "EXEC":
          complete();
          current = { at: st, params: paramsOf(operand), dds: [], symbols: new Map(symbols), certain: sureHere() };
          ddName = "";
          break;
        case "DD": {
          ddName = st.name || ddName; // no name: joined to the DD before it
          const dd: Dd = { name: ddName, params: paramsOf(operand), data: st.data, certain: sureHere(), file: st.file, line: st.line };
          if (current) (current as { dds: Dd[] }).dds.push(dd);
          else if (ddName) libraries(scope.owner, dd);
          break;
        }
      }
    }
    complete();
    return out;
  };

  /** DDs after EXEC of a proc change the DDs of its steps: STEP.DD names the step, a name alone means the step named last, or the first. */
  const override = (steps: Step[], dds: readonly Dd[], at: Place): void => {
    let step = steps[0], last = "";
    const done = new Map<string, number>();
    for (const d of dds) {
      const dot = d.name.indexOf(".");
      if (dot >= 0) {
        const named = steps.find((s) => s.name === d.name.slice(0, dot));
        if (!named && last !== d.name) miss(at.file, at.line, `DD ${d.name} changes a step the proc does not have`);
        last = d.name;
        if (!named) continue;
        step = named;
      }
      if (!step) continue;
      const name = d.name.slice(dot + 1);
      const nth = done.get(`${step.name}.${name}`) ?? 0; // the nth DD of a joined set changes the nth of the proc
      done.set(`${step.name}.${name}`, nth + 1);
      const held = step.dds.filter((x) => x.name === name)[nth];
      if (!held) step.dds.push({ ...d, name });
      else {
        const params = d.params.filter((p) => p.key);
        const replaced = new Set(params.map((p) => (p.key === "DSNAME" ? "DSN" : p.key)));
        const renewed = d.data !== null || d.params.some((p) => p.key === "" && /^(?:\*|DATA|DUMMY)$/i.test(p.value));
        const kept = renewed ? [] : held.params.filter((p) => !replaced.has(p.key === "DSNAME" ? "DSN" : p.key) && !(p.key === "" && replaced.has("DSN")));
        Object.assign(held, { params: [...d.params, ...kept], data: d.data, certain: d.certain && held.certain, file: d.file, line: d.line });
      }
    }
  };

  // ---- datasets ----

  interface Dataset { id: string; certain: boolean }
  const datasetOf = (d: Dd, owner: string, earlier: ReadonlyMap<string, Dataset>, step: string): Dataset | null => {
    const path = paramOf(d.params, "PATH");
    let name = paramOf(d.params, "DSN", "DSNAME");
    if (d.data || d.params.some((p) => p.key === "" && /^DUMMY$/i.test(p.value))) return null;
    if (name === undefined) return path === undefined ? null : { id: facts.unit(`dataset:${unquoted(path)}`, "dataset", unquoted(path), d), certain: unresolved(path).length === 0 };
    name = unquoted(name).trim().toUpperCase();
    if (name === "" || name === "NULLFILE") return null;
    if (name.startsWith("*.")) { // the dataset of an earlier DD
      const parts = name.slice(2).split(".");
      const found = earlier.get(parts.length === 1 ? `${step}.${parts[0]}` : parts.slice(-2).join("."));
      if (!found) miss(d.file, d.line, `DD ${d.name} takes its dataset from ${name}, which is not known`);
      return found ?? null;
    }
    if (name.startsWith("&&")) {
      name = `${name.replace(/\(.*$/, "")}`;
      return { id: facts.unit(`dataset:${owner.slice(owner.indexOf(":") + 1)}.${name}`, "temporary-dataset", name, d), certain: true };
    }
    name = name.replace(/\([+-]?\d+\)$/, ""); // one generation of a group
    return { id: facts.unit(`dataset:${name}`, "dataset", name, d), certain: unresolved(name).length === 0 };
  };
  const libraries = (owner: string, d: Dd): void => {
    const ds = datasetOf(d, owner, new Map(), "");
    if (ds) facts.link(owner, ds.id, "reads", d, d.certain && ds.certain);
  };

  /** Programs a step starts by way of a utility: DSN RUN under TSO, and the program parameter of an IMS region. */
  const runBy = (s: Step): { name: string; at: Place; certain: boolean }[] => {
    if (s.program === "DFSRRC00") {
      const name = s.parm.replace(/^\(|\)$/g, "").split(",")[1]?.trim().toUpperCase();
      miss(s.file, s.line, "an IMS region: which databases it reads and writes is in the PSB, which is not read");
      return name ? [{ name, at: s, certain: s.certain }] : [];
    }
    if (!TSO.has(s.program)) return [];
    const out: { name: string; at: Place; certain: boolean }[] = [];
    const scan = (text: string, at: (index: number) => Place, certain: boolean): void => {
      for (const m of text.matchAll(/\bRUN[ \n+-]{1,200}PROG(?:RAM)?[ \n]{0,80}\([ \n]{0,80}([A-Z0-9$#@&]+)|\bCALL +\*?'?[A-Z0-9.$#@&]{0,44}\(([A-Z0-9$#@&]+)\)/gi)) out.push({ name: (m[1] ?? m[2])!.toUpperCase(), at: at(m.index), certain });
    };
    scan(s.parm, () => s, s.certain);
    for (const d of s.dds) {
      if (d.name !== "SYSTSIN") continue;
      if (!d.data) {
        miss(d.file, d.line, "the TSO commands of this step are in a dataset: the programs they run are not known");
        continue;
      }
      const { lines, line } = d.data;
      const starts: number[] = [];
      let n = 0;
      for (const l of lines) {
        starts.push(n);
        n += l.length + 1;
      }
      let k = 0;
      scan(lines.join("\n"), (index) => {
        while (k + 1 < starts.length && starts[k + 1]! <= index) k++;
        return { file: d.file, line: line + k };
      }, s.certain && d.certain);
    }
    if (out.length === 0) miss(s.file, s.line, `step ${s.name} runs TSO commands: none that starts a program was found`);
    return out;
  };

  /** DD names and datasets that the control statements of IDCAMS copy between. */
  const copiedBy = (s: Step, owner: string): Map<string, { how: "reads" | "writes"; certain: boolean }> => {
    const out = new Map<string, { how: "reads" | "writes"; certain: boolean }>();
    if (s.program !== "IDCAMS") return out;
    for (const d of s.dds) {
      if (d.name !== "SYSIN") continue;
      if (!d.data) {
        miss(d.file, d.line, "the IDCAMS commands of this step are in a dataset: what they do is not known");
        continue;
      }
      d.data.lines.forEach((l, k) => {
        const at = { file: d.file, line: d.data!.line + k };
        for (const m of l.matchAll(/\b(INFILE|IFILE|OUTFILE|OFILE|INDATASET|IDS|OUTDATASET|ODS) {0,40}\( {0,40}'?([A-Z0-9$#@.&-]+)/gi)) {
          const how = m[1]!.toUpperCase().startsWith("I") ? "reads" : "writes";
          const name = m[2]!.toUpperCase();
          const sure = s.certain && d.certain;
          if (/FILE$/i.test(m[1]!)) out.set(name, { how, certain: sure });
          else facts.link(owner, facts.unit(`dataset:${name}`, "dataset", name, at), how, at, sure && unresolved(name).length === 0);
        }
        const other = /^\s*(DELETE|DEFINE|DEF|DEL|ALTER|BLDINDEX|BIX|EXPORT|IMPORT)\b/i.exec(l);
        if (other) miss(at.file, at.line, `IDCAMS ${other[1]!.toUpperCase()} changes the catalog: which datasets it names is not read`);
      });
    }
    return out;
  };

  const emit = (steps: readonly Step[], owner: string): void => {
    const earlier = new Map<string, Dataset>();
    for (const s of steps) {
      const main = programs.resolve(s.program, s);
      const sure = s.certain && main.certain && unresolved(s.program).length === 0;
      facts.link(owner, main.id, "runs", s, sure);
      const mains = main.program ? [{ program: main.program, certain: sure }] : [];
      for (const r of runBy(s)) {
        const got = programs.resolve(r.name, r.at);
        const firm = r.certain && got.certain && unresolved(r.name).length === 0;
        facts.link(owner, got.id, "runs", r.at, firm);
        if (got.program) mains.push({ program: got.program, certain: firm });
      }
      const copied = copiedBy(s, owner);
      const tool = TOOL[s.program];
      for (const d of s.dds) {
        const ds = datasetOf(d, owner, earlier, s.name);
        if (!ds) continue;
        if (!earlier.has(`${s.name}.${d.name}`)) earlier.set(`${s.name}.${d.name}`, { id: ds.id, certain: ds.certain && s.certain && d.certain });
        const link = (from: string, reads: boolean, writes: boolean, sure: boolean): void => {
          const certain = sure && s.certain && d.certain;
          if (reads) facts.link(from, ds.id, "reads", d, certain && ds.certain);
          if (writes) facts.link(from, ds.id, "writes", d, certain && ds.certain);
        };
        const uses = mains.flatMap((m) => (programs.ddsOf(m.program).get(d.name) ?? []).map((x) => ({ program: x.program, use: { ...x.use, certain: x.use.certain && m.certain } })));
        for (const { program, use } of uses) {
          link(program.id, use.reads, use.writes, use.certain);
          link(owner, use.reads, use.writes, use.certain);
        }
        if (uses.length > 0) continue;
        const copy = copied.get(d.name);
        const how = copy?.how ?? (tool && READS[tool]!.test(d.name) ? "reads" : tool && WRITES[tool]!.test(d.name) ? "writes" : LIBRARIES.has(d.name) ? "reads" : null);
        if (how) {
          link(owner, how === "reads", how === "writes", copy?.certain ?? true);
          continue;
        }
        // No program here says how it uses the DD, so the status in DISP is only a hint.
        const status = (/^\(?\s*([A-Z]*)/i.exec(paramOf(d.params, "DISP") ?? "")?.[1] || "NEW").toUpperCase();
        link(owner, status === "SHR" || status === "OLD", status !== "SHR", false);
      }
    }
  };

  // ---- jobs, then the procs and include members no job here uses ----

  for (const m of members) {
    let job: { id: string; body: Statement[] } | null = null;
    let loose = false;
    const run = (): void => {
      if (job) emit(walk(job.body, new Map(), { owner: job.id, inStream: new Map(), doubt: false, stack: [], strict: true, count: { n: 0 } }), job.id);
      job = null;
    };
    if (!has(m, "JOB")) continue;
    for (const st of m.statements) {
      if (st.op === "JOB") {
        run();
        if (facts.has(`job:${st.name}`)) miss(m.file, st.line, `another job is also named ${st.name}`);
        job = { id: facts.unit(idFor("job", st.name, `${m.file}:${st.line}`), "job", st.name, st, true), body: [] };
      } else if (st.op === "END") run();
      else if (job) (job as { body: Statement[] }).body.push(st);
      else if (!loose) {
        loose = true;
        miss(m.file, st.line, "statements outside a job are not read");
      }
    }
    run();
  }
  for (const [m, id] of procs) {
    const head = m.statements.find((s) => s.op === "PROC")!;
    const symbols: Symbols = new Map();
    for (const d of paramsOf(head.operand)) if (d.key) symbols.set(d.key, withSymbols(unquoted(d.value), symbols));
    const before = used.has(m);
    // A job that runs it gives the names; on its own, a proc has only its defaults.
    const steps = walk(m.statements.filter((s) => s !== head && s.op !== "PEND" && s.op !== "END"), symbols, { owner: id, inStream: new Map(), doubt: false, stack: [id], strict: !before, count: { n: 0 } });
    emit(steps, id);
  }
  for (const [m, id] of includes) {
    if (!used.has(m)) miss(m.file, m.statements[0]!.line, `no JOB or PROC statement, and nothing here includes it: ${id.slice(id.indexOf(":") + 1)} is not followed`);
  }
}
