import "./home-guard.ts";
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
  "packages/control-plane/src/ask/invoke.ts buildInvocation": "the prompt goes in on stdin, from ask/prompt.ts buildPrompt, which masks it",
};
const MASKS: [file: string, fn: string, mask: string][] = [["loki-ts/src/runner/agent_loop.ts", "askModel", "maskMessage("], ["loki-ts/src/runner/agent_loop.ts", "maskMessage", "maskForModel("], ["loki-ts/src/runner/provider_acp.ts", "protocolPrompt", "maskForModel("], ["loki-ts/src/runner/provider_acp.ts", "protocolTurn", "text: protocolPrompt("], ["loki-ts/src/runner/sdk_invoker.ts", "runJudge", "outbound("], ["loki-ts/src/runner/sdk_invoker.ts", "toolLessCall", "outbound("], ["loki-ts/src/runner/sdk_invoker.ts", "toolLessViaCli", "outbound("], ["loki-ts/src/runner/sdk_invoker.ts", "outbound", "maskForModel("], ["loki-ts/src/runner/sdk_invoker.ts", "modelCall", "outbound("],
  ["loki-ts/src/runner/providers.ts", "projectGuidance", "maskForModel("], ["packages/control-plane/src/ask/prompt.ts", "buildPrompt", "maskForModel("]];
/** The one call each builder ends in; every one of them passes a gate above. */
const BUILDS = /(?:^|\.)(?:sessions\.run|runner\.run|toolLessCall|judge|judgeTextOutcome|judgeJsonOutcome|reviewArgv|buildOpencodeArgv|consultCallFor)$/;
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
            # The program is the FIRST element. A list that starts another program (postgres, ps) or is data starts no model.
            head = n.elts[0].value if n.elts and isinstance(n.elts[0], ast.Constant) else None
            head = head.rsplit("/", 1)[-1] if isinstance(head, str) else None
            named = head in ("claude", "opencode") or (head in ("env", "timeout", "nice", "nohup", "setsid", "stdbuf", "sudo") and any(isinstance(w, str) and w.rsplit("/", 1)[-1] in ("claude", "opencode") for w in words))
            # a program held in a variable, or added to later (the list begins with a flag or "run"), is read by its flags
            unnamed = head is None or head == "run" or head.startswith("-")
            model = named or (unnamed and ("-p" in words or ("run" in words and "--auto" in words)))
            if model and len(words) < len(n.elts):
                print("%s %s line %d" % ("through" if calls & {"model_call", "_model_command"} else "direct", path, n.lineno))`;
const scan = (files: readonly string[]): string[] => execFileSync("python3", ["-I", "-c", PY], { cwd: root, input: files.join("\n"), encoding: "utf8" }).split("\n").filter(Boolean);
const py = scan(shipped.filter((f) => f.endsWith(".py")));
{
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "loki-gates-")), planted = join(dir, "planted.py");
  writeFileSync(planted, `def f(p, binary, port, core):
    subprocess.run(["claude", "-p", p])
    subprocess.run([binary, "-p", p])
    subprocess.run(["timeout", "5", "/usr/bin/opencode", "run", p])
    launch(["postgres", "-D", core, "-p", str(port)])
    sha([core, "claude", "sonnet"])
    argv = [binary]; argv += ["run", "--auto", p]
`);
  const seen = scan([planted]).map((l) => l.replace(/^.* line /, "line ")).sort();
  rmSync(dir, { recursive: true, force: true });
  leg("a planted unmasked start in Python is caught, and other lists are not", seen.join() === "line 2,line 3,line 4,line 7" && seen.length === 4, seen.join() || "nothing found");
}
through += py.filter((l) => l.startsWith("through ")).length;
direct.push(...py.filter((l) => l.startsWith("direct ")).map((l) => l.slice(7)));
if (process.env.GATES_LIST) for (const l of py) console.log(`python ${l}`);
leg(`every claude or opencode a shell or Python command starts is behind the masking command (${through} calls)`, direct.length === 0 && through >= 18, direct.join("; ") || `only ${through} calls found`);

// ---- who steps in when a model stops ----
{
  const { mkdtempSync, rmSync, statSync, readFileSync: readIt } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const src = (f: string): string => `${root}/${f}`;
  const [pol, fo, co, mr, ty] = await Promise.all(["loki-ts/src/runner/router/policy.ts", "loki-ts/src/runner/provider_failover.ts", "loki-ts/src/util/company_endpoints.ts", "loki-ts/src/providers/model_routes.ts", "loki-ts/src/runner/types.ts"].map((f) => import(src(f))));
  const ladder: string[] = JSON.parse(readIt(src("providers/model_catalog.json"), "utf8")).providers.claude.model_policy.build, [weak, strong] = ladder as [string, string];
  const policy = { adapter: "claude", source: "file", basis: "loki.yaml model_policy", build: [weak, strong], what_next: null, checker: pol.checkerModels({}, "claude", weak) };
  const home = mkdtempSync(join(tmpdir(), "stand-in-"));
  const planted = async (o: { endpointOf?: (m: string) => string | null; saidYes?: (h: string) => boolean }) => {
    const ran: string[] = [], recs: any[] = [], opts = { stage: "implement", model: weak, signal: new AbortController().signal } as any;
    const base = { run: async () => ({ exit: 1, killed: false, stderrTail: "HTTP 529 overloaded" }) } as any;
    const sessions = fo.withFailover({ provider: "claude", base, env: {}, makeRunner: () => base, onFailover: (r: any) => recs.push(r), standIn: () => ({ role: "build", from: weak, to: pol.standInFor(policy, "build", weak) }), makeModelRunner: () => ({ run: async (o2: any) => { ran.push(o2.model); return { exit: 0, killed: false }; } }) as any, ...o });
    await sessions.run(opts);
    const events = recs.map((r) => ({ type: "provider.failover", stage: r.stage, data: { ...r } }));
    return { ran, rec: recs[0], statement: pol.policyStatement(policy, null, events) };
  };
  const moved = await planted({ endpointOf: () => null, saidYes: () => false });
  leg("a planted outage moves the stage to the named stand-in and the statement says so", moved.ran[0] === strong && moved.rec.to_model === strong && moved.statement.stand_ins[0]?.to === strong && (pol.policyPrLine(moved.statement) ?? "").includes(`${strong} took over`), JSON.stringify({ ran: moved.ran, rec: moved.rec }));
  const host = "models.other.example";
  const waits = await planted({ endpointOf: (m) => (m === strong ? host : null), saidYes: () => false });
  leg("a stand-in on a new host without its yes does not take over and the record says which host waits", waits.ran.length === 0 && waits.rec.waits_for_yes === host && (pol.policyPrLine(waits.statement) ?? "").includes(`needs a yes for ${host}`), JSON.stringify(waits.rec));
  const said = await planted({ endpointOf: (m) => (m === strong ? host : null), saidYes: (h) => h === host });
  leg("the same stand-in takes over once the yes is said for its host", said.ran[0] === strong && said.rec.waits_for_yes === undefined, JSON.stringify(said.rec));
  const { openDb, hasTable } = await import(src("packages/control-plane/src/db/migrate.ts")), ep = await import(src("packages/control-plane/src/db/endpoints.ts"));
  const { db } = openDb(":memory:");
  if (!hasTable(db.$client, "stand_in_yes")) db.$client.exec("create table stand_in_yes (org_id text not null, host text not null, said_by text not null, said_at text not null, primary key (org_id, host))");
  ep.sayStandInYes(db, "org-b", host, "someone");
  const own = ep.policyFor(db, "org-b"), other = ep.policyFor(db, "org-a");
  leg("a second organisation's yes does not count", co.saidYesIn(own, host) && !co.saidYesIn(other, host) && !(other?.stand_in_yes ?? []).includes(host) && ep.takeStandInYesBack(db, "org-b", host) && !co.saidYesIn(ep.policyFor(db, "org-b"), host), JSON.stringify({ own, other }));
  const env: Record<string, string> = { HOME: home };
  co.sayYes(host, env);
  const policyEnv: Record<string, string | undefined> = { HOME: home };
  co.setPolicy(policyEnv, { org: "org-a", hosts: null, checkers: [], stand_in_yes: ["elsewhere.example"] });
  leg("a yes on a machine with no Hub is its own file, and a policy's list replaces it", co.saidYesFor(host, env) && !co.saidYesFor("not.said.example", env) && !co.saidYesFor(host, policyEnv), "stand-in-yes.json");
  // The host a person is asked about is the host the calls really go to: their own server, not the name in front of the id; and a host nobody can name still waits.
  const pr = await import(src("loki-ts/src/runner/providers.ts")), bare = { HOME: home, PATH: process.env.PATH ?? "" };
  const own8 = { ...bare, OPENAI_BASE_URL: "https://llm.corp.example:8443/v1" };
  const hostOn = (m: string, e: Record<string, string>): string | null => pr.standInHost?.("loki", m, e) ?? ty.endpointHostOf(m);
  leg("a bare model id on the person's own server, and openai/x sent there, both wait for a yes to that server; an id with no known host waits too", hostOn("my-model", own8) === "llm.corp.example:8443" && hostOn("openai/x", own8) === "llm.corp.example:8443" && hostOn("openrouter/a/b", { ...bare, OPENROUTER_API_KEY: "k" }) === "openrouter.ai" && hostOn("my-model", bare) !== null && (pr.standInHost?.("claude", "opus", bare) ?? null) === null, JSON.stringify([hostOn("my-model", own8), hostOn("openai/x", own8), hostOn("my-model", bare)]));
  // A yes taken back in the Hub: its empty answer still replaces the machine's own file, while the Hub is away too.
  const later: Record<string, string | undefined> = { HOME: home };
  co.setPolicy(later, { org: "org-a", hosts: null, checkers: [] });
  co.keepPolicy("acme/api", { org: "org-a", hosts: null, checkers: [] }, env);
  leg("a yes an organisation took back does not come back from this machine's own file, with the Hub away too", !co.saidYesFor(host, later) && co.keptPolicy("acme/api", env)?.org === "org-a", JSON.stringify({ later, kept: co.keptPolicy("acme/api", env) }));
  const kept = join(home, ".loki", "company-endpoints.json"), ino = statSync(kept).ino;
  co.keepPolicy("acme/web", { org: "org-a", hosts: null, checkers: [] }, env);
  leg("the kept endpoint list is replaced by rename, never written in place", statSync(kept).ino !== ino && co.keptPolicy("acme/api", env)?.org === "org-a", "written in place");
  const refused = (f: () => unknown): boolean => { try { f(); return false; } catch { return true; } }, { secureUrl } = await import(src("loki-ts/src/integrations/adapter.ts"));
  leg("the address where a cloud keeps a machine's keys gets no yes and no key, however it is written", refused(() => co.sayYes("169.254.169.254", env)) && refused(() => ep.sayStandInYes(db, "org-b", "169.254.169.254:80", "someone")) && ["https://169.254.169.254/x", "https://0xa9fea9fe/", "https://[fe80::1]/", "https://[::ffff:169.254.169.254]/"].every((u) => !secureUrl(u)) && secureUrl("https://git.example.com") && secureUrl("http://localhost:3000"), "169.254.169.254 was taken");
  // What a person reads: a checker that is the stand-in itself, and a run that ended because no model was left.
  const same = { ...moved.statement, checker: { ...moved.statement.checker, "proof-session": { ...moved.statement.checker["proof-session"], model: strong } } };
  leg("a stand-in that also checks the change is said in the pull request line", (pol.policyPrLine(same) ?? "").includes(`${strong} then both built and checked this change`) && !(pol.policyPrLine(waits.statement) ?? "").includes("both built and checked"), pol.policyPrLine(same));
  const op = await import(src("loki-ts/src/engine10/output.ts")), at = (type: string, data: Record<string, unknown>, stage: string | null = null) => ({ v: 1, run: "r", seq: 1, ts: "2026-12-22T00:00:00Z", type, stage, data });
  const dead = [at("run.started", {}), at("provider.failover", { from: "claude", to: null, reason: "rate_limit" }, "implement"), at("stage.failed", { reason: "exit 1" }, "implement")];
  leg("a run that ended because every model stopped answering says so, and a sealed one says who took over at its end", /stopped answering \(it hit its rate limit\), and no other model was there/.test(op.reasonOf(dead, false, null, "FAILED") ?? "") && op.modelsLineOf?.([at("run.started", {}), at("receipt.sealed", { route_line: "x took over" })]) === "x took over", op.reasonOf(dead, false, null, "FAILED"));
  rmSync(home, { recursive: true, force: true });
  // The one table: every id of the two old tables resolves to the address and the key name it had.
  const OLD_HOSTS: Record<string, [string, string[], string | null, string | null]> = {
    openrouter: ["https://openrouter.ai/api/v1", ["OPENROUTER_API_KEY"], "chat", null], anthropic: ["https://api.anthropic.com/v1", ["ANTHROPIC_API_KEY"], "messages", null], openai: ["https://api.openai.com/v1", ["OPENAI_API_KEY"], "chat", null],
    google: ["https://generativelanguage.googleapis.com/v1beta", ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"], "chat", "https://generativelanguage.googleapis.com/v1beta/openai"], deepseek: ["https://api.deepseek.com", ["DEEPSEEK_API_KEY"], "chat", null],
    xai: ["https://api.x.ai/v1", ["XAI_API_KEY"], "chat", null], groq: ["https://api.groq.com/openai/v1", ["GROQ_API_KEY"], "chat", null], mistral: ["https://api.mistral.ai/v1", ["MISTRAL_API_KEY"], "chat", null], opencode: ["https://opencode.ai/zen/v1", ["OPENCODE_API_KEY"], null, null],
  };
  const OLD_ROUTES: Record<string, [string, string | null]> = { openrouter: ["https://openrouter.ai/api", "OPENROUTER_API_KEY"], ollama: ["http://localhost:11434", null], lmstudio: ["http://localhost:1234", null], llamacpp: ["http://localhost:8080", null], vllm: ["http://localhost:8000", null] };
  const badHosts = Object.entries(OLD_HOSTS).flatMap(([n, [url, keys, wire, chatUrl]]) => {
    const h = mr.modelHost(n), t = wire ? ty.loopTarget(`${n}/m`, { [keys[keys.length - 1]!]: "k" }) : null;
    const same = h && h.url === url && h.keys.join() === keys.join() && (h.wire ?? null) === wire && (h.chatUrl ?? null) === chatUrl && (!t || (t.url === (chatUrl ?? url) && t.keyName === keys[keys.length - 1] && t.wire === wire));
    return same ? [] : [n];
  });
  const badRoutes = Object.entries(OLD_ROUTES).flatMap(([n, [url, tokenVar]]) => (mr.MODEL_ROUTES[n]?.baseUrl === url && (mr.MODEL_ROUTES[n]?.tokenVar ?? null) === tokenVar ? [] : [n]));
  const names = Object.keys(OLD_HOSTS).length + Object.keys(OLD_ROUTES).length;
  leg(`every id of the two old tables resolves to its own address and key name (${names} names, ${Object.keys(OLD_HOSTS).length} hosts and ${Object.keys(OLD_ROUTES).length} routes)`, badHosts.length === 0 && badRoutes.length === 0 && mr.modelHostNames().join() === Object.keys(OLD_HOSTS).join() && !("MODEL_HOSTS" in ty) && Object.keys(mr.MODEL_ROUTES).join() === Object.keys(OLD_ROUTES).join(), `hosts ${badHosts.join(",")} routes ${badRoutes.join(",")}`);
  let left = "";
  try { left = execFileSync("git", ["-C", root, "grep", "-n", "-E", "\\bMODEL_HOSTS\\b", "--", "loki-ts/src", "packages/control-plane/src"], { encoding: "utf8" }).trim(); } catch { /* git grep exits 1 when nothing matches */ }
  leg("no second list of model hosts is left in the source", left === "", left.split("\n")[0] ?? "");
}
