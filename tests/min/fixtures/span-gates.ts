import "./home-guard.ts";
// Every way a model gets called leaves a span (a trace record, not a promise). The gates of fixtures/model-gates.ts are the calls that hand a text to a provider;
// each of them has to be reached from a session the run's log records (createSessionRunner emits session.started) or write a child ledger line (noteCalls turns each into a model.call).
// And every createSessionRunner call either hands its events to a log (passes emit) or stands in NO_RUN_LOG with the reason it has none. A new call that is in neither fails.
// Read from the syntax tree, as model-gates.ts is. Usage: bun span-gates.ts <repo root>   Prints PASS or FAIL lines.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const root = process.argv[2]!, ts = (await import(`${root}/loki-ts/node_modules/typescript/lib/typescript.js`)).default;

/** The functions that write one line of the child ledger (util/child_ledger.ts), which noteCalls reads: a call that reaches one leaves a model.call. */
const LEDGER_WRITERS = new Set(["appendChildLedger", "withChildLedger", "loki_child_ledger_append"]);
/** The session runner: everything it runs is recorded as session.started and session.ended in the log it was given. */
const RUNNER = "createSessionRunner";
/** createSessionRunner callers with no run log of their own today: what they emit goes to a meter or nowhere, so no span is made for their sessions. Each says why. A new call is not on this list and fails. */
const NO_RUN_LOG: Record<string, string> = {
  "loki-ts/src/commands/issues_run.ts makeSessionTriage": "issues triage: it runs before any run exists, so there is no events file to hand",
  "loki-ts/src/commands/issues_combine.ts defaultCombineIo": "combine: its emit counts the cost only, no run exists",
  "loki-ts/src/plan/planner.ts planSession": "the epic planner: it runs before any run, so there is no events file",
  "loki-ts/src/contrib/plan_cmd.ts main": "the plan command: a planning call outside a run, its emit is a meter",
  "loki-ts/src/engine10/label_v2.ts labelV2Cmd": "label measurement: reported after the run ended and its log was sealed",
  "loki-ts/src/transform/propose.ts sessionPropose": "the proposal call of loki transform: no run log",
};
/** Gates that are in no engine10 run: they leave no session.started and no model.call, and say why. A gate that becomes covered must leave this list. */
const OUTSIDE_RUN = "the iteration runner's provider turn (runner/): its events go to .loki/events.jsonl, not an engine10 run log, so it records no session.started and no model.call";
const NO_SPAN: Record<string, string> = {
  "loki-ts/src/runner/provider_opencode.ts buildOpencodeArgv": OUTSIDE_RUN,
  "loki-ts/src/runner/provider_acp.ts protocolTurn": OUTSIDE_RUN,
  "loki-ts/src/runner/agent_loop.ts askModel": OUTSIDE_RUN,
  "loki-ts/src/runner/providers.ts claudeTurn": OUTSIDE_RUN,
  "loki-ts/src/runner/providers.ts sdkTurn": OUTSIDE_RUN,
  "loki-ts/src/runner/providers.ts roundTripArgv": "the fixed sentence of loki doctor's provider check: one word each way, no run",
  "loki-ts/src/runner/stop_checks.ts createStopChecksHook": OUTSIDE_RUN,
  "loki-ts/src/runner/compact_card.ts createCompactCardHook": OUTSIDE_RUN,
  "packages/control-plane/src/ask/invoke.ts buildInvocation": "the Hub's ask: a question a person put to a model from the Hub, no run",
};

const gatesSrc = readFileSync(`${root}/tests/min/fixtures/model-gates.ts`, "utf8");
const gsf = ts.createSourceFile("model-gates.ts", gatesSrc, ts.ScriptTarget.Latest, true);
const GATES: string[] = [];
const grab = (n: any): void => {
  if (ts.isVariableDeclaration(n) && n.name.getText(gsf) === "GATES" && n.initializer && ts.isObjectLiteralExpression(n.initializer)) for (const p of n.initializer.properties) if (ts.isPropertyAssignment(p) && ts.isStringLiteral(p.name)) GATES.push(p.name.text);
  ts.forEachChild(n, grab);
};
grab(gsf);

const files = execFileSync("git", ["-C", root, "ls-files", "loki-ts/src", "packages/control-plane/src"], { encoding: "utf8" }).split("\n").filter((f) => /\.ts$/.test(f));
const calls = new Map<string, Set<string>>(); // "file fn" -> names it calls (the last word of each callee)
const named = new Map<string, string[]>(); // fn name -> "file fn" keys
const own = new Set<string>(); // functions no other file can call: declared at the top of a file and not exported
const sites: { at: string; line: number; emit: boolean }[] = [];
for (const f of files) {
  const text = readFileSync(`${root}/${f}`, "utf8");
  if (!/createSessionRunner|appendChildLedger|withChildLedger|loki_child_ledger_append|\b[a-zA-Z]+\(/.test(text)) continue;
  const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true);
  const nameOf = (n: any): string => {
    let name = "(module)";
    for (let p = n; p; p = p.parent) {
      if (ts.isFunctionDeclaration(p) && p.name) name = p.name.text;
      else if (ts.isMethodDeclaration(p) && p.name) name = p.name.getText(sf);
      else if (ts.isVariableDeclaration(p) && p.initializer && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer)) && ts.isIdentifier(p.name)) name = p.name.text;
    }
    return name;
  };
  const out = new Set<string>(); // the names in this file's export lists
  for (const s of sf.statements as any[]) if (ts.isExportDeclaration(s) && s.exportClause && ts.isNamedExports(s.exportClause)) for (const e of s.exportClause.elements) out.add((e.propertyName ?? e.name).text);
  for (const s of sf.statements as any[]) if (ts.isFunctionDeclaration(s) && s.name && !out.has(s.name.text) && !s.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword)) own.add(`${f} ${s.name.text}`);
  const visit = (n: any): void => {
    if (ts.isFunctionDeclaration(n) && n.name) named.set(n.name.text, [...(named.get(n.name.text) ?? []), `${f} ${n.name.text}`]);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) named.set(n.name.text, [...(named.get(n.name.text) ?? []), `${f} ${n.name.text}`]);
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(sf).split(/[.?]+/).pop()!.replace(/\W/g, "");
      const from = `${f} ${nameOf(n)}`;
      calls.set(from, (calls.get(from) ?? new Set()).add(callee));
      if (callee === RUNNER && f !== "loki-ts/src/engine10/session.ts") {
        const a = n.arguments[0];
        sites.push({ at: from, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, emit: !!a && ts.isObjectLiteralExpression(a) && a.properties.some((p: any) => p.name?.getText(sf) === "emit") });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

// What the session runner and the ledger writers reach, by name, through any depth.
const covered = new Set<string>();
const roots = [`loki-ts/src/engine10/session.ts ${RUNNER}`, ...[...calls].filter(([, c]) => [...c].some((x) => LEDGER_WRITERS.has(x))).map(([k]) => k)];
const queue = [...roots];
while (queue.length) {
  const k = queue.pop()!;
  if (covered.has(k)) continue;
  covered.add(k);
  for (const callee of calls.get(k) ?? []) for (const target of named.get(callee) ?? []) if (!covered.has(target) && (!own.has(target) || target.slice(0, target.lastIndexOf(" ")) === k.slice(0, k.lastIndexOf(" ")))) queue.push(target); // two files may use one name
}

const leg = (name: string, ok: boolean, detail: string): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
const uncovered = GATES.filter((g) => !covered.has(g) && !(g in NO_SPAN));
leg(`every gate of model-gates.ts is run inside a recorded session or writes a child ledger line (${GATES.length} gates)`, GATES.length >= 10 && uncovered.length === 0, GATES.length < 10 ? `only ${GATES.length} gates read` : `no span for: ${uncovered.join("; ")}`);
const stale = Object.keys(NO_SPAN).filter((g) => !GATES.includes(g) || covered.has(g));
leg("every function excused from a span is still a gate and still has none", stale.length === 0, stale.join("; "));
const loose = sites.filter((s) => !s.emit && !(s.at in NO_RUN_LOG)).map((s) => `${s.at} line ${s.line}`);
leg(`every createSessionRunner call passes emit or is on the list of callers with no run log (${sites.length} calls)`, sites.length >= 7 && loose.length === 0, sites.length < 7 ? `only ${sites.length} calls found` : `no emit and not listed: ${loose.join("; ")}`);
const unlisted = sites.filter((s) => s.emit && !(s.at in NO_RUN_LOG) && !/^loki-ts\/src\/engine10\/worker\.ts /.test(s.at)).map((s) => `${s.at} line ${s.line}`);
leg("every createSessionRunner call outside the worker is on the list of callers with no run log, so a new one is read", unlisted.length === 0, `not listed: ${unlisted.join("; ")}`);
const gone = Object.keys(NO_RUN_LOG).filter((k) => !sites.some((s) => s.at === k));
leg("every caller on the list still calls createSessionRunner", gone.length === 0, gone.join("; "));
if (process.env.GATES_LIST) { for (const s of sites) console.log(`call ${s.at} line ${s.line} emit=${s.emit}`); for (const g of GATES) console.log(`gate ${covered.has(g) ? "covered" : "UNCOVERED"} ${g}`); }
