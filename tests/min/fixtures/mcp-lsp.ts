import "./home-guard.ts";
// Driver for tests/min/mcp-server.sh: the language-server proxy (`loki mcp lsp`, loki-ts/src/mcp/lsp.ts) against a stand-in language server
// (tests/min/fixtures/fake-lsp.js, started through a stub `typescript-language-server` on PATH). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// The legs cover what mcp/lsp_proxy.py did: the seven tools and their arguments, the error answers, document sync (an edited file is re-analyzed), concurrent
// requests, the pid file and clean shutdown, and the two one-shot modes. No real language server runs. Usage: bun mcp-lsp.ts <repo root> <work folder>
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = process.argv[2]!, W = process.argv[3]!;
const SDK = join(ROOT, "loki-ts/node_modules/@modelcontextprotocol/sdk/dist/esm");
const { Client } = await import(join(SDK, "client/index.js"));
const { StdioClientTransport } = await import(join(SDK, "client/stdio.js"));
type Rec = Record<string, any>;
const leg = (name: string, f: () => void | Promise<void>): Promise<void> => Promise.resolve().then(f).then(() => console.log(`PASS ${name}`), (e: Error) => console.log(`FAIL ${name}: ${String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 900)}`));
const ok = (c: unknown, w: string): void => { if (!c)
  throw new Error(w); };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
// The stand-in server is reached through a stub binary named like the real one.
const stubBin = join(W, "bin");
mkdirSync(stubBin, { recursive: true });
writeFileSync(join(stubBin, "typescript-language-server"), `#!/bin/sh\nexec ${process.execPath} ${join(ROOT, "tests/min/fixtures/fake-lsp.js")} "$@"\n`);
chmodSync(join(stubBin, "typescript-language-server"), 0o755);
const base = `${dirname(process.execPath)}:/usr/bin:/bin`;
const PATH_WITH = `${stubBin}:${base}`, PATH_WITHOUT = base;
const project = join(W, "proj");
mkdirSync(join(project, "src"), { recursive: true });
mkdirSync(join(project, ".git"), { recursive: true });
writeFileSync(join(project, "package.json"), "{}");
const f = (n: string, text: string): string => {
  const p = join(project, "src", n);
  writeFileSync(p, text);
  return p;
};

const good = f("good.ts", "export const x = 1;\n"), bad = f("bad.ts", "BAD\nWARN here\n");
f("notes.txt", "hi");
f("m.go", "package m");

async function open(path: string, cwd = project, extra: string[] = []) {
  const t = new StdioClientTransport({ command: join(ROOT, "bin/loki"), args: ["mcp", "lsp", ...extra], cwd, stderr: "pipe", env: { ...(process.env as Record<string, string>), PATH: path, LOKI_TS_ENTRY: join(ROOT, "loki-ts/dist/loki.js"), LOKI_CONTROL: "0", LOKI_TELEMETRY_DISABLED: "true" } });
  const c = new Client({ name: "lsp-test", version: "1" });
  await c.connect(t);
  return c;
}

async function call(c: any, name: string, args: Rec = {}): Promise<{
  isError: boolean;
  obj: Rec;
  text: string;
}> {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  let obj: Rec = {};
  try {
    obj = JSON.parse(text);
  }
  catch { /* not json */ }
  return { isError: r.isError === true, obj, text };
}

const pid = (): number | null => { try {
  return JSON.parse(readFileSync(join(project, ".loki/lsp/pids.json"), "utf8")).typescript ?? null;
}
catch {
  return null;
} };
const alive = (p: number): boolean => { try {
  process.kill(p, 0);
  return true;
}
catch {
  return false;
} };
await leg("the proxy is its own server with the seven tools, their argument names and required arguments", async () => {
  const c = await open(PATH_WITH);
  try {
    ok(c.getServerVersion()?.name === "loki-mode-lsp-proxy", `server name ${c.getServerVersion()?.name}`);
    const tools: Rec[] = (await c.listTools()).tools;
    const shape = Object.fromEntries(tools.map((t) => [t.name, `${Object.keys(t.inputSchema.properties).join(",")}|${(t.inputSchema.required ?? []).join(",")}`]));
    const want: Rec = {
      lsp_find_references: "file,line,character,include_declaration|file,line,character", lsp_go_to_definition: "file,line,character|file,line,character", lsp_symbol_at_position: "file,line,character|file,line,character",
      lsp_check_exists: "symbol,kind,language|symbol", lsp_get_diagnostics: "file|file", lsp_workspace_symbols: "query,limit,language|query", lsp_find_definition_by_name: "symbol,language|symbol",
    };
    ok(JSON.stringify(shape) === JSON.stringify(Object.fromEntries(Object.keys(want).map((k) => [k, shape[k]]))) && tools.length === 7 && Object.entries(want).every(([k, v]) => shape[k] === v), `tool shapes: ${JSON.stringify(shape)}`);
    ok((await c.listResources().then((r: Rec) => r.resources.length, () => 0)) === 0, "the proxy offers resources");
  }
  finally {
    await c.close();
  }
});
await leg("position tools: references, definition and hover come back as {result, language}; unsupported files and missing servers answer {error}", async () => {
  const c = await open(PATH_WITH);
  try {
    const def = await call(c, "lsp_go_to_definition", { file: good, line: 0, character: 13 });
    ok(!def.isError && def.obj.language === "typescript" && def.obj.result.uri === "file:///x/def.ts" && def.obj.result.range.start.line === 7, `definition: ${def.text}`);
    const hov = await call(c, "lsp_symbol_at_position", { file: good, line: 3, character: 4 });
    ok(hov.obj.result.contents.value === "hover at 3:4", `hover: ${hov.text}`);
    const r1 = await call(c, "lsp_find_references", { file: good, line: 2, character: 5 }), r2 = await call(c, "lsp_find_references", { file: good, line: 2, character: 5, include_declaration: true });
    ok(r1.obj.result.length === 1 && r2.obj.result.length === 2, `references: ${r1.obj.result?.length} then ${r2.obj.result?.length}`);
    ok((await call(c, "lsp_go_to_definition", { file: join(project, "src/notes.txt"), line: 0, character: 0 })).text === JSON.stringify({ error: `Unsupported file type: ${join(project, "src/notes.txt")}` }), "an unsupported file type");
    ok((await call(c, "lsp_go_to_definition", { file: join(project, "src/m.go"), line: 0, character: 0 })).text === JSON.stringify({ error: "No LSP detected for language: go" }), "a language with no server");
    ok((await call(c, "lsp_go_to_definition", { file: good, line: "x" })).isError, "a bad argument was accepted");
  }
  finally {
    await c.close();
  }
});
await leg("check_exists, workspace_symbols and find_definition_by_name answer from workspace/symbol; kinds filter; limits hold", async () => {
  const c = await open(PATH_WITH);
  try {
    const yes = (await call(c, "lsp_check_exists", { symbol: "loadConfig" })).obj;
    ok(yes.exists === true && yes.matches === 1 && yes.samples[0].name === "loadConfig" && yes.samples[0].location === "file:///x/cfg.ts" && yes.language === "typescript" && typeof yes.elapsed_ms === "number", `exists: ${JSON.stringify(yes)}`);
    ok((await call(c, "lsp_check_exists", { symbol: "doesNotExist" })).obj.exists === false, "a missing name exists");
    const cls = (await call(c, "lsp_check_exists", { symbol: "config", kind: "class" })).obj;
    ok(cls.exists === true && cls.matches === 1 && cls.samples[0].name === "Config", `kind class: ${JSON.stringify(cls)}`);
    ok((await call(c, "lsp_check_exists", { symbol: "config", kind: "nonsense" })).obj.matches === 3, "an unknown kind must not filter");
    ok((await call(c, "lsp_check_exists", { symbol: "" })).obj.exists === null, "an empty symbol");
    ok((await call(c, "lsp_check_exists", { symbol: "config", kind: "toString" })).obj.matches === 3, "an inherited property name is an unknown kind");
    const st = (await call(c, "lsp_check_exists", { symbol: "helper", kind: "struct" })).obj;
    ok(st.matches === 1 && st.samples[0].name === "HelperShape", `a struct past the 20th symbol: ${JSON.stringify(st)}`);
    ok((await call(c, "lsp_check_exists", { symbol: "helper" })).obj.matches === 20, "the 20 cap");
    const noName = (await call(c, "lsp_find_definition_by_name", { symbol: "" })).obj;
    ok(noName.error && noName.location === null, `definition of an empty name: ${JSON.stringify(noName)}`);
    const ws = (await call(c, "lsp_workspace_symbols", { query: "cfg", limit: 5 })).obj;
    ok(ws.count === 5 && ws.matches[0].name === "cfgHelper0" && ws.matches[0].container === "h" && ws.language === "typescript", `workspace symbols: ${JSON.stringify(ws).slice(0, 300)}`);
    ok((await call(c, "lsp_workspace_symbols", { query: "cfg", limit: 500 })).obj.count === 30 && (await call(c, "lsp_workspace_symbols", { query: "cfg", limit: 0 })).obj.count === 20, "limit 500 must give all 30 (cap 100) and limit 0 must mean 20");
    const d = (await call(c, "lsp_find_definition_by_name", { symbol: "Config" })).obj;
    ok(d.name === "loadConfig" && d.location.uri === "file:///x/cfg.ts" && d.kind === 12, `definition by name: ${JSON.stringify(d)}`);
    const none = (await call(c, "lsp_find_definition_by_name", { symbol: "zzz" })).obj;
    ok(none.location === null && none.name === null, `no definition: ${JSON.stringify(none)}`);
  }
  finally {
    await c.close();
  }
});
await leg("diagnostics: errors and warnings are counted; an edited file is re-analyzed (not the first snapshot); a missing file is an error", async () => {
  const c = await open(PATH_WITH);
  try {
    const d1 = (await call(c, "lsp_get_diagnostics", { file: bad })).obj;
    ok(d1.count_errors === 1 && d1.count_warnings === 1 && d1.diagnostics.length === 2 && d1.language === "typescript", `first: ${JSON.stringify(d1)}`);
    writeFileSync(bad, "fine\n");
    const t = new Date(Date.now() + 5000);
    utimesSync(bad, t, t); // the edit must change the mtime the proxy compares
    const d2 = (await call(c, "lsp_get_diagnostics", { file: bad })).obj;
    ok(d2.count_errors === 0 && d2.count_warnings === 0, `after the edit the old diagnostics came back: ${JSON.stringify(d2)}`);
    ok((await call(c, "lsp_get_diagnostics", { file: join(project, "src/none.ts") })).obj.error?.startsWith("File not found"), "a missing file");
    ok((await call(c, "lsp_get_diagnostics", { file: join(project, "src/notes.txt") })).obj.error?.startsWith("Unsupported file type"), "an unsupported file");
  }
  finally {
    await c.close();
  }
});
await leg("a file the server says nothing about is an error, not a clean file; a position in a missing file is an error", async () => {
  const c = await open(PATH_WITH);
  try {
    const q = (await call(c, "lsp_get_diagnostics", { file: f("silent.ts", "SILENT\n") })).obj;
    ok(q.error && q.count_errors === undefined && q.language === "typescript", `no publish: ${JSON.stringify(q)}`);
    const gone = (await call(c, "lsp_go_to_definition", { file: join(project, "src/none.ts"), line: 0, character: 0 })).obj;
    ok(gone.error?.startsWith("File not found") && gone.result === undefined, `missing file: ${JSON.stringify(gone)}`);
  }
  finally {
    await c.close();
  }
});
await leg("every open document is re-synced before a request: an edit is sent, a deleted file is closed", async () => {
  const c = await open(PATH_WITH);
  try {
    const dep = f("dep.ts", "v1\n");
    await call(c, "lsp_get_diagnostics", { file: dep });
    writeFileSync(dep, "v2\n");
    const t = new Date(Date.now() + 5000);
    utimesSync(dep, t, t);
    const held = async (): Promise<string> => (await call(c, "lsp_workspace_symbols", { query: "open-docs" })).obj.matches.map((m: Rec) => m.name).join("|");
    const edited = await held();
    ok(edited.includes("dep.ts v2"), `after an edit the server holds: ${edited}`);
    rmSync(dep);
    const removed = await held();
    ok(!removed.includes("dep.ts"), `after a delete the server holds: ${removed}`);
    f("dep.ts", "SILENT\n");
    const again = (await call(c, "lsp_get_diagnostics", { file: dep })).obj;
    ok(again.error && again.count_errors === undefined, `the answer to the close stood for the new file: ${JSON.stringify(again)}`);
  }
  finally {
    await c.close();
  }
});
await leg("with only pylsp on PATH, .py files and language python are served", async () => {
  const pyBin = join(W, "pylsp-bin");
  mkdirSync(pyBin, { recursive: true });
  writeFileSync(join(pyBin, "pylsp"), readFileSync(join(stubBin, "typescript-language-server"), "utf8"));
  chmodSync(join(pyBin, "pylsp"), 0o755);
  const c = await open(`${pyBin}:${base}`);
  try {
    const py = f("a.py", "x = 1\n");
    const def = (await call(c, "lsp_go_to_definition", { file: py, line: 0, character: 0 })).obj;
    ok(def.result && def.language === "python", `definition: ${JSON.stringify(def)}`);
    const d = (await call(c, "lsp_get_diagnostics", { file: py })).obj;
    ok(d.count_errors === 0 && d.language === "python", `diagnostics: ${JSON.stringify(d)}`);
    ok((await call(c, "lsp_check_exists", { symbol: "loadConfig", language: "python" })).obj.exists === true, "check_exists with language python");
  }
  finally {
    await c.close();
  }
});
await leg("many requests at once each get their own answer", async () => {
  const c = await open(PATH_WITH);
  try {
    const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => call(c, "lsp_symbol_at_position", { file: good, line: i, character: i + 1 })));
    ok(rs.every((r, i) => r.obj.result?.contents?.value === `hover at ${i}:${i + 1}`), `answers crossed: ${rs.map((r) => r.obj.result?.contents?.value).join(" | ")}`);
    // The stand-in takes 1.5 s over the query "slow"; a question asked after it is answered first.
    let slowDone = false;
    const slow = call(c, "lsp_workspace_symbols", { query: "slow" }).then(() => { slowDone = true; });
    await call(c, "lsp_symbol_at_position", { file: good, line: 1, character: 1 });
    ok(!slowDone, "one slow request held up every other request");
    await slow;
  }
  finally {
    await c.close();
  }
});
await leg("the language server is recorded in .loki/lsp/pids.json and is gone, with the file, when the proxy stops", async () => {
  const c = await open(PATH_WITH);
  let p: number | null = null;
  try {
    await call(c, "lsp_check_exists", { symbol: "loadConfig" });
    p = pid();
    ok(p !== null && p > 0 && alive(p), `pid file: ${p}`);
  }
  finally {
    await c.close();
  }
  for (let i = 0; i < 40 && p !== null && alive(p); i++)
    await sleep(100);
  ok(p !== null && !alive(p), "the language server outlived the proxy");
  ok(!existsSync(join(project, ".loki/lsp/pids.json")), "the pid file was left behind");
});
await leg("a language server that cannot start is an answer, not the end of the proxy", async () => {
  const broken = join(W, "broken-bin");
  mkdirSync(broken, { recursive: true });
  writeFileSync(join(broken, "typescript-language-server"), "#!/no/such/interpreter\n");
  chmodSync(join(broken, "typescript-language-server"), 0o755);
  const c = await open(`${broken}:${base}`);
  try {
    ok((await call(c, "lsp_go_to_definition", { file: good, line: 0, character: 0 })).obj.error, "a server that cannot start gave no error");
    ok((await c.listTools()).tools.length === 7, "the proxy died with the server");
  }
  finally {
    await c.close();
  }
});
await leg("with no language server on PATH the proxy stays up and says so", async () => {
  const c = await open(PATH_WITHOUT);
  try {
    const e = (await call(c, "lsp_check_exists", { symbol: "x" })).obj;
    ok(e.exists === null && e.error?.includes("No language detected") && e.hint, `check_exists: ${JSON.stringify(e)}`);
    ok((await call(c, "lsp_get_diagnostics", { file: good })).obj.error === "No LSP detected for language: typescript", "diagnostics without a server");
    ok((await call(c, "lsp_workspace_symbols", { query: "x" })).obj.error?.includes("No language detected"), "workspace symbols without a server");
  }
  finally {
    await c.close();
  }
});
await leg("the proxy also serves loopback HTTP at /mcp, with the bearer token when LOKI_MCP_AUTH_TOKEN is set", async () => {
  const { StreamableHTTPClientTransport } = await import(join(SDK, "client/streamableHttp.js"));
  const { serveHttp } = await import(join(ROOT, "loki-ts/src/mcp/server.ts"));
  const { LSP_SERVER_OPTIONS } = await import(join(ROOT, "loki-ts/src/mcp/lsp_server.ts"));
  const here = process.cwd(), oldPath = process.env.PATH;
  process.chdir(project);
  process.env.PATH = PATH_WITH;
  const s = await serveHttp(0, LSP_SERVER_OPTIONS, { LOKI_MCP_AUTH_TOKEN: "lsp-token" });
  try {
    ok((await fetch(`http://127.0.0.1:${s.port}/mcp`, { method: "POST", body: "{}" })).status === 401, "no token was accepted");
    const c = new Client({ name: "lsp-http", version: "1" });
    try {
      await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${s.port}/mcp`), { requestInit: { headers: { authorization: "Bearer lsp-token" } } }));
      ok((await c.listTools()).tools.length === 7, "seven tools over http");
      ok((await call(c, "lsp_check_exists", { symbol: "loadConfig" })).obj.exists === true, "a call over http");
    }
    finally {
      await c.close();
    }
  }
  finally {
    await s.close();
    const { cleanupAllClients } = await import(join(ROOT, "loki-ts/src/mcp/lsp.ts"));
    await cleanupAllClients();
    process.chdir(here);
    process.env.PATH = oldPath;
  }
});
const oneShot = (path: string, args: string[], input = ""): Rec => {
  const r = spawnSync(join(ROOT, "bin/loki"), ["mcp", "lsp", ...args], { cwd: project, input, encoding: "utf8", timeout: 60000, env: { ...process.env, PATH: path, LOKI_TS_ENTRY: join(ROOT, "loki-ts/dist/loki.js"), LOKI_CONTROL: "0" } });
  let out: Rec = {};
  try {
    out = JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
  }
  catch {
    out = { unparsed: r.stdout + r.stderr };
  }
  return { status: r.status, ...out };
};
await leg("--write-diagnostics writes the gate artifact for the changed files, and writes nothing (and removes an old one) when nothing can be measured", async () => {
  const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: project, encoding: "utf8" });
  rmGit();
  g("init", "-q");
  g("add", "-A");
  g("commit", "-qm", "one");
  writeFileSync(bad, "BAD\nWARN here\n");
  g("add", "-A");
  g("commit", "-qm", "two");
  const r = oneShot(PATH_WITH, ["--write-diagnostics", "--root", project]);
  ok(r.measured === true && r.wrote_artifact === true && r.files_queried === 1 && r.count_errors === 1 && r.count_warnings === 1, `status: ${JSON.stringify(r)}`);
  const art = JSON.parse(readFileSync(join(project, ".loki/quality/lsp-diagnostics.json"), "utf8"));
  ok(art.count_errors === 1 && art.diagnostics.length === 2 && art.diagnostics[0].file.endsWith("bad.ts") && art.diagnostics[0].severity === 1 && Object.keys(art.diagnostics[0]).sort().join() === "file,message,severity", `artifact: ${JSON.stringify(art)}`);
  f("fine.ts", "fine\n");
  f("mute.ts", "SILENT\n");
  g("add", "-A");
  g("commit", "-qm", "three");
  const part = oneShot(PATH_WITH, ["--write-diagnostics", "--root", project]);
  ok(part.measured === false && part.reason === "some-files-yielded-no-diagnostics" && !existsSync(join(project, ".loki/quality/lsp-diagnostics.json")), `partial: ${JSON.stringify(part)}`);
  writeFileSync(join(project, ".loki/quality/lsp-diagnostics.json"), "{}");
  const none = oneShot(PATH_WITHOUT, ["--write-diagnostics", "--root", project]);
  ok(none.measured === false && none.reason === "no-language-server-on-path" && !existsSync(join(project, ".loki/quality/lsp-diagnostics.json")), `no server: ${JSON.stringify(none)}`);
});
await leg("--check-symbols answers true, false or (no server) null for each name on stdin", async () => {
  const r = oneShot(PATH_WITH, ["--check-symbols", "--root", project], "loadConfig\nnothingLikeThis\n");
  ok(r.available === true && r.results.loadConfig === true && r.results.nothingLikeThis === false, `symbols: ${JSON.stringify(r)}`);
  const n = oneShot(PATH_WITHOUT, ["--check-symbols", "--root", project], "loadConfig\n");
  ok(n.available === false && n.results.loadConfig === null, `no server: ${JSON.stringify(n)}`);
});

function rmGit(): void { spawnSync("rm", ["-rf", join(project, ".git")]); }
