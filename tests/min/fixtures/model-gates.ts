// Every way a text can reach a model endpoint (#741): the calls that hand one to a provider (an SDK query, a messages request, a protocol prompt, a claude or opencode command line,
// the brief a session child reads, the text a hook adds to a session), and every function that builds a text for one. A call that is in no known gate, or a gate that lost its mask, fails, so a new
// way out cannot skip util/redact.ts maskForModel. Read from the syntax tree, never by hand. The shell and Python commands of Loki have one way out, `internal model-call`
// (runner/sdk_invoker.ts modelCall), and every claude or opencode they start has to be behind it. Usage: bun model-gates.ts <repo root>   Prints PASS or FAIL lines.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const root = process.argv[2]!, ts = (await import(`${root}/loki-ts/node_modules/typescript/lib/typescript.js`)).default;
/** "mask": the function itself masks. Any other text says why the call needs none. */
const GATES: Record<string, string> = {
  "loki-ts/src/engine10/session.ts childEnv": "mask",
  "loki-ts/src/runner/providers.ts reviewArgv": "mask",
  "loki-ts/src/runner/sdk_invoker.ts toolLessViaCli": "masks the whole request first (outbound)",
  "loki-ts/src/runner/provider_opencode.ts buildOpencodeArgv": "mask",
  "loki-ts/src/runner/provider_acp.ts protocolTurn": "the prompt protocolPrompt builds, which masks it",
  "loki-ts/src/runner/agent_loop.ts askModel": "every message goes through maskMessage, which masks it",
  "loki-ts/src/runner/sdk_invoker.ts sendJudge": "called by runJudge with the masked request (outbound)",
  "loki-ts/src/runner/sdk_invoker.ts measurePromptTokens": "called by runJudge with the masked request (outbound)",
  "loki-ts/src/runner/sdk_invoker.ts toolLessViaAgentSdk": "called by toolLessCall with the masked request (outbound)",
  "loki-ts/src/runner/providers.ts claudeTurn": "the brief childEnv masked, behind the instruction files projectGuidance masked",
  "loki-ts/src/runner/providers.ts sdkTurn": "the brief childEnv masked, behind the instruction files projectGuidance masked",
  "loki-ts/src/runner/providers.ts roundTripArgv": "one fixed sentence, nothing of the person's or the repository's",
  "loki-ts/src/runner/stop_checks.ts createStopChecksHook": "mask",
  "loki-ts/src/runner/compact_card.ts createCompactCardHook": "mask",
  "loki-ts/src/runner/sdk_stream_parser.ts createTurnMeter": "three numbers Loki counted: the turn, the time and the context size",
  "packages/control-plane/src/ask/invoke.ts buildInvocation": "the prompt goes in on stdin, from ask/prompt.ts buildPrompt, which masks it",
};
const MASKS: [file: string, fn: string, mask: string][] = [["loki-ts/src/runner/agent_loop.ts", "askModel", "maskMessage("], ["loki-ts/src/runner/agent_loop.ts", "maskMessage", "maskForModel("], ["loki-ts/src/runner/provider_acp.ts", "protocolPrompt", "maskForModel("], ["loki-ts/src/runner/provider_acp.ts", "protocolTurn", "text: protocolPrompt("], ["loki-ts/src/runner/sdk_invoker.ts", "runJudge", "outbound("], ["loki-ts/src/runner/sdk_invoker.ts", "toolLessCall", "outbound("], ["loki-ts/src/runner/sdk_invoker.ts", "toolLessViaCli", "outbound("], ["loki-ts/src/runner/sdk_invoker.ts", "outbound", "maskForModel("], ["loki-ts/src/runner/sdk_invoker.ts", "modelCall", "outbound("],
  ["loki-ts/src/runner/providers.ts", "projectGuidance", "maskForModel("], ["loki-ts/src/engine10/proof_rerun.ts", "writeTaskMemory", "maskForModel("], ["packages/control-plane/src/ask/prompt.ts", "buildPrompt", "maskForModel("]];
/** The one call each builder ends in; every one of them passes a gate above. */
const BUILDS = /(?:^|\.)(?:sessions\.run|runner\.run|toolLessCall|judge|judgeTextOutcome|judgeJsonOutcome|reviewArgv|buildOpencodeArgv|consultCallFor|patchCallFor)$/;
const files = execFileSync("git", ["-C", root, "ls-files", "loki-ts/src", "packages/control-plane/src"], { encoding: "utf8" }).split("\n").filter((f) => /\.ts$/.test(f));
const sinks = new Map<string, string[]>(), builders = new Set<string>(), bodies = new Map<string, string>();
for (const f of files) {
  const text = readFileSync(`${root}/${f}`, "utf8"), sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true);
  const nameOf = (n: any): string => { // the outermost named function the call stands in
    let name = "(module)";
    for (let p = n; p; p = p.parent) {
      if (ts.isFunctionDeclaration(p) && p.name) name = p.name.text;
      else if (ts.isVariableDeclaration(p) && p.initializer && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer)) && ts.isIdentifier(p.name)) name = p.name.text;
    }
    return name;
  };
  const sink = (n: any): void => { const k = `${f} ${nameOf(n)}`; sinks.set(k, [...(sinks.get(k) ?? []), String(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1)]); };
  const visit = (n: any): void => {
    if ((ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n)) && n.name && ts.isIdentifier(n.name) && !bodies.has(`${f} ${n.name.text}`)) bodies.set(`${f} ${n.name.text}`, n.getText(sf));
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(sf); let a = n.arguments[0];
      while (a && (ts.isAsExpression(a) || ts.isParenthesizedExpression(a) || ts.isSatisfiesExpression(a))) a = a.expression;
      if (/(?:^|\.)messages\.(?:create|stream|countTokens)$/.test(callee)) sink(n);
      if (/(?:^|\.)do(?:Stream|Generate)$/.test(callee)) sink(n); // a provider package's model
      if (/(?:^|\.)(?:q|query|sdkQuery|queryFn)$/.test(callee) && a && ts.isObjectLiteralExpression(a) && a.properties.some((p: any) => p.name?.getText(sf) === "prompt")) sink(n);
      if (/(?:^|\.)request$/.test(callee) && /(?:^|\.)session\.prompt$/.test(a?.getText(sf) ?? "")) sink(n);
      if (BUILDS.test(callee)) builders.add(`${f} ${nameOf(n)}`);
    }
    if (ts.isArrayLiteralExpression(n)) {
      const at = n.elements.findIndex((e: any) => ts.isStringLiteral(e) && e.text === "-p"), next = n.elements[at + 1], all = n.getText(sf);
      if (at >= 0 && (!next || !ts.isStringLiteral(next) || next.text === "--output-format") && /claude|\bcli\b|provider/i.test(`${all} ${n.parent?.getText(sf).slice(0, 200)}`) && !/commit-tree|sandbox-exec|lsof|"ps"|"-o"|LSTEN|HOST_GUARD/.test(all)) sink(n);
      if (n.elements.length > 1 && n.elements.some((e: any) => ts.isStringLiteral(e) && e.text === "run") && /opencode/i.test(`${all} ${nameOf(n)}`)) sink(n);
    }
    if (ts.isPropertyAssignment(n) && (n.name.getText(sf) === "additionalContext" || (n.name.getText(sf) === "decision" && n.initializer.getText(sf) === '"block"'))) sink(n); // what a hook puts into a session
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && /LOKI_E10_BRIEF(?:_FILE)?"\]$/.test(n.left.getText(sf))) sink(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
const leg = (name: string, ok: boolean, detail: string): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${detail}`}`);
if (process.env.GATES_LIST) for (const [k, v] of [...sinks].sort()) console.log(`sink ${k} (line ${v.join(", ")})`);
const unknown = [...sinks].filter(([k]) => !(k in GATES)).map(([k, v]) => `${k} line ${v.join(", ")}`), gone = Object.keys(GATES).filter((k) => !sinks.has(k));
leg(`every call that hands a text to a provider is a known gate (${sinks.size} functions)`, unknown.length === 0 && gone.length === 0, `not listed: ${unknown.join("; ") || "none"}; listed and gone: ${gone.join("; ") || "none"}`);
const bare = [...Object.keys(GATES).filter((k) => GATES[k] === "mask" && !/mask(?:ForModel|Outbound)\(/.test(bodies.get(k) ?? "")), ...MASKS.filter(([f, fn, m]) => !(bodies.get(`${f} ${fn}`) ?? "").includes(m)).map(([f, fn]) => `${f} ${fn}`)];
leg("every gate masks what it sends", bare.length === 0, bare.join("; "));
leg(`every function that builds a text for a model ends in a gate (${builders.size} functions)`, builders.size >= 25, [...builders].join("; "));

// ---- the shell and Python commands ----
const shipped = execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8" }).split("\n").filter((f) => f && !/^(tests|docs|wiki|benchmarks|website|loki-ts|packages|vendor)\//.test(f));
/** A program Loki starts with nothing of the person's or the repository's in it, or that is no model session. */
const FIXED = /^(--version|--help|auth\b|mcp\b|setup-token\b|- )/;
let through = 0;
const direct: string[] = [];
for (const f of shipped.filter((x) => /\.sh$/.test(x) || x === "autonomy/loki" || x === "bin/loki")) {
  const text = readFileSync(`${root}/${f}`, "utf8").replace(/^[ \t]*#.*$/gm, "").replace(/\\\n/g, "  ");
  for (const m of text.matchAll(/(?<=^|[\s;&|(!{])(claude|opencode)[ \t]+(?=["$-]|run\b)/gm)) {
    const before = text.slice(text.lastIndexOf("\n", m.index) + 1, m.index), after = text.slice(m.index + m[0].length, m.index + m[0].length + 200);
    if (FIXED.test(after)) continue;
    if (/\b(echo|printf)\b[^;|&]*$/.test(before)) continue; // words for a person
    if (/(^|[\s;&|(])_?[a-z]+(_[a-z]+)+[ \t]+$/.test(before)) continue; // the name handed to a function
    if (/\bdocker sandbox create\b/.test(before)) continue; // the name of a container image
    if (/\binternal model-call[ \t]+$/.test(before)) through++;
    else direct.push(`${f} line ${text.slice(0, m.index).split("\n").length}: ${before.trim().slice(-60)} ${m[0].trim()}`);
  }
}
const PY = `import ast, sys
for path in sys.stdin.read().split("\\n"):
    try:
        tree = ast.parse(open(path, encoding="utf-8").read())
    except (OSError, SyntaxError, ValueError):
        continue
    for fn in [n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]:
        calls = {getattr(c.func, "id", getattr(c.func, "attr", "")) for c in ast.walk(fn) if isinstance(c, ast.Call)}
        for n in [n for n in ast.walk(fn) if isinstance(n, ast.List)]:
            words = [e.value for e in n.elts if isinstance(e, ast.Constant)]
            model = words[:1] in (["claude"], ["opencode"]) or ("-p" in words and words[0] != "ps") or ("run" in words and "--auto" in words)
            if model and len(words) < len(n.elts):
                print("%s %s line %d" % ("through" if calls & {"model_call", "_model_command"} else "direct", path, n.lineno))`;
const py = execFileSync("python3", ["-I", "-c", PY], { cwd: root, input: shipped.filter((f) => f.endsWith(".py")).join("\n"), encoding: "utf8" }).split("\n").filter(Boolean);
through += py.filter((l) => l.startsWith("through ")).length;
direct.push(...py.filter((l) => l.startsWith("direct ")).map((l) => l.slice(7)));
if (process.env.GATES_LIST) for (const l of py) console.log(`python ${l}`);
leg(`every claude or opencode a shell or Python command starts is behind the masking command (${through} calls)`, direct.length === 0 && through >= 18, direct.join("; ") || `only ${through} calls found`);
