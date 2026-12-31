// The language-server proxy: LSP questions from an MCP client, answered by the language servers already on PATH. A client is started the first time a
// language is asked for (the LSP initialize handshake, then one document sync per file), and every client is shut down when the server stops.
// A missing server is not an error of the proxy: the tool answers {"error": ...} and the proxy stays up. The wire is JSON-RPC 2.0 framed with
// Content-Length headers (the LSP spec; not line-delimited). Supported: .ts/.tsx, .js/.jsx/.mjs/.cjs (typescript-language-server), .py (pyright-langserver,
// else pylsp), .go (gopls), .rs (rust-analyzer), .java (jdtls).
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getVersion } from "../version.ts";
import { safePathJoin, type ToolDef } from "./contract.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Rec = Record<string, any>;

// ---- Languages ----
interface Lang {
  id: string;
  suffixes: readonly string[];
  bin: string;
  args: readonly string[];
}

export const LANG_MAP: Readonly<Record<string, Lang>> = {
  typescript: { id: "typescript", suffixes: [".ts", ".tsx"], bin: "typescript-language-server", args: ["--stdio"] },
  javascript: { id: "javascript", suffixes: [".js", ".jsx", ".mjs", ".cjs"], bin: "typescript-language-server", args: ["--stdio"] },
  // pyright-langserver is preferred (stricter types, better workspace/symbol, which lsp_check_exists depends on); pylsp is the fallback for those who have only it.
  python: { id: "python", suffixes: [".py"], bin: "pyright-langserver", args: ["--stdio"] },
  "python-pylsp": { id: "python", suffixes: [".py"], bin: "pylsp", args: [] },
  go: { id: "go", suffixes: [".go"], bin: "gopls", args: [] },
  rust: { id: "rust", suffixes: [".rs"], bin: "rust-analyzer", args: [] },
  java: { id: "java", suffixes: [".java"], bin: "jdtls", args: [] },
};

export function suffixToLanguage(file: string): string | null {
  const suffix = extname(file).toLowerCase();
  if (!suffix)
    return null;
  for (const [lang, l] of Object.entries(LANG_MAP))
    if (l.suffixes.includes(suffix))
      return lang;
  return null;
}

const which = (bin: string, env: NodeJS.ProcessEnv = process.env): string | null => {
  for (const dir of (env["PATH"] ?? "").split(delimiter).filter(Boolean)) {
    const p = join(dir, bin);
    try {
      if (statSync(p).isFile()) {
        accessSync(p, constants.X_OK);
        return p;
      }
    }
    catch { /* not here */ }
  }
  return null;
};

let detected: Record<string, string> | null = null;

/** {language: absolute binary} for each language whose server is on PATH; cached for the life of the process. */
export function detectLsps(): Record<string, string> {
  if (detected)
    return { ...detected };
  const r: Record<string, string> = {};
  for (const [lang, l] of Object.entries(LANG_MAP)) {
    const p = which(l.bin);
    if (p)
      r[lang] = p;
  }
  detected = r;
  return { ...r };
}

/** The LANG_MAP key that serves `language`: python is served by pylsp when that is the only python server detected. */
const serverFor = (language: string, have: Record<string, string> = detectLsps()): string =>
  language === "python" && !have["python"] && have["python-pylsp"] ? "python-pylsp" : language;

// ---- Wire ----
export function frame(msg: Rec): Buffer {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

/** Splits a byte stream into messages: headers up to a blank line, Content-Length required, other headers ignored. Malformed framing drops the buffer. */
export class Deframer {
  private buf = Buffer.alloc(0);
  push(chunk: Buffer): Rec[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: Rec[] = [];
    for (;;) {
      const end = this.buf.indexOf("\r\n\r\n");
      const nl = end >= 0 ? 4 : (() => {
        const e = this.buf.indexOf("\n\n");
        return e >= 0 ? 2 : -1;
      })();
      const at = end >= 0 ? end : this.buf.indexOf("\n\n");
      if (at < 0 || nl < 0)
        return out;
      const head = this.buf.subarray(0, at).toString("ascii");
      const m = /content-length\s*:\s*(\d+)/i.exec(head);
      if (!m) {
        this.buf = this.buf.subarray(at + nl);
        continue;
      }
      const len = Number(m[1]);
      if (this.buf.length < at + nl + len)
        return out;
      const body = this.buf.subarray(at + nl, at + nl + len);
      this.buf = this.buf.subarray(at + nl + len);
      try {
        out.push(JSON.parse(body.toString("utf8")));
      }
      catch { /* an undecodable body is skipped */ }
    }
  }
}

export const pathToUri = (p: string): string => pathToFileURL(resolve(p)).href;

// ---- One client per language ----
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class LSPClient {
  proc: ChildProcess | null = null;
  private nextId = 1;
  private docVersions = new Map<string, number>();
  private docMtimes = new Map<string, number>();
  private waiters = new Map<number, (m: Rec) => void>();
  pendingDiagnostics = new Map<string, Rec[]>();
  private closing = new Set<string>(); // closed, and the server's empty answer to that not yet seen
  private initialized = false;
  private deframer = new Deframer();
  constructor(readonly language: string, readonly binaryPath: string, readonly extraArgs: readonly string[]) { }
  get alive(): boolean { return this.proc !== null && this.proc.exitCode === null && this.proc.signalCode === null; }
  private write(msg: Rec): void { this.proc!.stdin!.write(frame(msg)); }
  /** Spawn and run the initialize handshake (up to 10 s). A no-op for a live, initialized client. */
  async start(): Promise<void> {
    if (this.initialized && this.alive)
      return;
    for (const w of this.waiters.values())
      w({ error: { message: "LSP restarted; request abandoned" } });
    this.waiters.clear();
    this.pendingDiagnostics.clear();
    this.closing.clear();
    this.docVersions.clear();
    this.docMtimes.clear();
    this.initialized = false;
    this.deframer = new Deframer();
    const proc = spawn(this.binaryPath, [...this.extraArgs], { stdio: ["pipe", "pipe", "ignore"], cwd: process.cwd() });
    this.proc = proc;
    proc.stdin!.on("error", () => { });
    proc.on("error", (e) => this.drain(`the language server could not start: ${e.message}`));
    const initId = this.nextId++;
    const ready = new Promise<void>((res) => this.waiters.set(initId, () => res()));
    proc.stdout!.on("data", (chunk: Buffer) => this.onData(chunk));
    proc.once("exit", () => this.drain("LSP reader exited: the server process ended"));
    this.write({ jsonrpc: "2.0", id: initId, method: "initialize", params: { processId: process.pid, rootUri: pathToUri(process.cwd()), capabilities: {}, clientInfo: { name: "loki-mode-lsp-proxy", version: getVersion() } } });
    await Promise.race([ready, sleep(10000)]);
    this.waiters.delete(initId);
    this.write({ jsonrpc: "2.0", method: "initialized", params: {} });
    this.initialized = true;
    recordPid(this.language, proc.pid ?? 0);
  }
  private onData(chunk: Buffer): void {
    for (const msg of this.deframer.push(chunk)) {
      const id = msg["id"];
      if (id !== undefined && id !== null && msg["method"] === undefined) {
        const w = this.waiters.get(id);
        if (w) {
          this.waiters.delete(id);
          w(msg);
        }
      }
      else if (msg["method"] === "textDocument/publishDiagnostics") {
        const p = msg["params"] ?? {};
        // the empty set that answers a close, even when it arrives after the file was opened again
        if (p["uri"] && !p["diagnostics"]?.length && this.closing.delete(p["uri"]))
          continue;
        // a publish that names another version is about content the server no longer holds
        if (p["uri"] && (p["version"] === undefined || p["version"] === null || p["version"] === this.docVersions.get(p["uri"])))
          this.pendingDiagnostics.set(p["uri"], p["diagnostics"] ?? []);
      }
    }
  }
  private drain(why: string): void {
    for (const [id, w] of this.waiters)
      w({ error: { message: why, request_id: id } });
    this.waiters.clear();
  }
  /** Make the server hold the CURRENT content of `file`: didOpen at version 1 the first time; didChange (full sync, next version) when the file's mtime moved,
     *  which also drops the stale diagnostics so the next poll waits for a fresh publish; nothing when unchanged. An unreadable file is silently skipped.
     *  Synchronous, so it is on the wire before the request that needs it, and requests of many callers may wait for their answers side by side. */
  didOpen(file: string): void {
    const uri = pathToUri(file);
    let m: number;
    let text: string;
    try {
      m = Number(statSync(file, { bigint: true }).mtimeNs);
      if (this.docVersions.has(uri) && this.docMtimes.get(uri) === m)
        return;
      text = readFileSync(file, "utf8");
    }
    catch {
      // what was said about the earlier content is no answer for a file that cannot be read now
      this.pendingDiagnostics.delete(uri);
      this.docMtimes.delete(uri);
      return;
    }
    const prev = this.docVersions.get(uri);
    if (prev === undefined) {
      this.write({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri, languageId: LANG_MAP[this.language]!.id, version: 1, text } } });
      this.docVersions.set(uri, 1);
      this.pendingDiagnostics.delete(uri); // a server answers a close with an empty set, which must not stand for the file opened again
    }
    else {
      this.write({ jsonrpc: "2.0", method: "textDocument/didChange", params: { textDocument: { uri, version: prev + 1 }, contentChanges: [{ text }] } });
      this.docVersions.set(uri, prev + 1);
      this.pendingDiagnostics.delete(uri);
    }
    this.docMtimes.set(uri, m);
  }
  /** Bring every open document up to date: an edited one is re-sent, a deleted one is closed and forgotten. */
  resync(): void {
    for (const uri of [...this.docVersions.keys()]) {
      const file = fileURLToPath(uri);
      if (existsSync(file)) {
        this.didOpen(file);
        continue;
      }
      this.write({ jsonrpc: "2.0", method: "textDocument/didClose", params: { textDocument: { uri } } });
      this.closing.add(uri);
      this.docVersions.delete(uri);
      this.docMtimes.delete(uri);
      this.pendingDiagnostics.delete(uri);
    }
  }
  /** One request; resolves with the response, or {error:{message}} on timeout, a write failure or the server ending. */
  request(method: string, params: Rec, timeoutMs = 5000): Promise<Rec> {
    if (!this.alive)
      return Promise.resolve({ error: { message: "LSP I/O failure on write: the server process is not running" } });
    const id = this.nextId++;
    return new Promise<Rec>((resolveReq) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        resolveReq({ error: { message: `LSP timeout after ${timeoutMs / 1000}s` } });
      }, timeoutMs);
      this.waiters.set(id, (m) => {
        clearTimeout(timer);
        resolveReq(m);
      });
      try {
        this.resync();
        this.write({ jsonrpc: "2.0", id, method, params });
      }
      catch (e) {
        clearTimeout(timer);
        this.waiters.delete(id);
        resolveReq({ error: { message: `LSP I/O failure on write: ${(e as Error).message}` } });
      }
    });
  }
  /** shutdown + exit, SIGTERM after 2 s, SIGKILL after 1 s more. */
  async shutdown(): Promise<void> {
    const p = this.proc;
    if (!p || !this.alive)
      return;
    try {
      this.write({ jsonrpc: "2.0", id: this.nextId++, method: "shutdown", params: null });
      this.write({ jsonrpc: "2.0", method: "exit", params: null });
    }
    catch { /* already gone */ }
    const gone = (ms: number): Promise<boolean> => new Promise((res) => {
      if (!this.alive)
        return res(true);
      const t = setTimeout(() => res(false), ms);
      p.once("exit", () => {
        clearTimeout(t);
        res(true);
      });
    });
    if (await gone(2000))
      return;
    try {
      p.kill("SIGTERM");
    }
    catch { /* gone */ }
    if (await gone(1000))
      return;
    try {
      p.kill("SIGKILL");
    }
    catch { /* gone */ }
  }
}

// ---- The clients, and the pid file `loki doctor` reads ----
const clients = new Map<string, LSPClient>();
const pidsFile = (): string => safePathJoin(".loki", "lsp", "pids.json");

function recordPid(language: string, pid: number): void {
  try {
    const f = pidsFile();
    mkdirSync(dirname(f), { recursive: true });
    let data: Rec = {};
    try {
      data = JSON.parse(readFileSync(f, "utf8")) ?? {};
    }
    catch {
      data = {};
    }
    data[language] = pid;
    writeFileSync(f, JSON.stringify(Object.fromEntries(Object.entries(data).sort()), null, 2));
  }
  catch { /* best effort */ }
}

const clearPidFile = (): void => { try {
  rmSync(pidsFile(), { force: true });
}
catch { /* best effort */ } };

export async function getOrSpawnClient(language: string): Promise<LSPClient | null> {
  const key = serverFor(language);
  const bin = detectLsps()[key];
  if (!bin)
    return null;
  const live = clients.get(key);
  if (live?.alive)
    return live;
  const client = new LSPClient(key, bin, LANG_MAP[key]!.args);
  try {
    await client.start();
  }
  catch {
    return null;
  }
  const raced = clients.get(key);
  if (raced?.alive) {
    await client.shutdown();
    return raced;
  } // a concurrent first call won: keep its client, never leak ours
  clients.set(key, client);
  return client;
}

/** Shut down every client this process started and remove the pid file. Safe to call twice. */
export async function cleanupAllClients(): Promise<void> {
  const all = [...clients.values()];
  clients.clear();
  await Promise.all(all.map((c) => c.shutdown().catch(() => { })));
  clearPidFile();
}

const errMsg = (e: unknown): string => (e && typeof e === "object" ? String((e as Rec)["message"] ?? e) : String(e));

/** Route a position question to the right client: {result, language} or {error}. */
export async function dispatchLsp(file: string, line: number, character: number, method: string, extra?: Rec): Promise<Rec> {
  if (!existsSync(file) || !statSync(file).isFile())
    return { error: `File not found: ${file}` };
  const language = suffixToLanguage(file);
  if (language === null)
    return { error: `Unsupported file type: ${file}` };
  const client = await getOrSpawnClient(language);
  if (client === null)
    return { error: `No LSP detected for language: ${language}` };
  client.didOpen(file);
  const resp = await client.request(method, { textDocument: { uri: pathToUri(file) }, position: { line: Math.trunc(line), character: Math.trunc(character) }, ...(extra ?? {}) });
  return resp["error"] !== undefined ? { error: errMsg(resp["error"]), language } : { result: resp["result"] ?? null, language };
}

// ---- Workspace-scoped questions ----
export function resolveWorkspaceRoot(fileOrDir?: string): string {
  let cur = resolve(fileOrDir ?? process.cwd());
  try {
    if (statSync(cur).isFile())
      cur = dirname(cur);
  }
  catch { /* a path that does not exist is judged as given */ }
  for (let i = 0; i < 20; i++) {
    if (existsSync(join(cur, ".git")))
      return cur;
    const parent = dirname(cur);
    if (parent === cur)
      break;
    cur = parent;
  }
  return cur;
}

export function pickLanguageForWorkspace(root: string): string | null {
  const have = detectLsps();
  for (const [file, lang] of [["package.json", "typescript"], ["tsconfig.json", "typescript"], ["Cargo.toml", "rust"], ["go.mod", "go"], ["pyproject.toml", "python"], ["requirements.txt", "python"], ["setup.py", "python"]] as const) {
    if (existsSync(join(root, file)) && serverFor(lang, have) in have)
      return lang;
  }
  const any = Object.keys(have).sort();
  return any[0] ?? null;
}

async function workspaceSymbols(language: string, query: string, limit: number): Promise<Rec> {
  const client = await getOrSpawnClient(language);
  if (client === null)
    return { error: `No LSP detected for language: ${language}` };
  const resp = await client.request("workspace/symbol", { query });
  if (resp["error"] !== undefined)
    return { error: errMsg(resp["error"]), language };
  const result = resp["result"];
  return { result: Array.isArray(result) ? result.slice(0, limit) : [], language };
}

const KIND: Record<string, number> = { class: 5, method: 6, property: 7, function: 12, variable: 13, constant: 14, enum: 10, interface: 11, module: 2, namespace: 3, package: 4, struct: 23, constructor: 9, field: 8 };
const ms = (t0: number): number => Math.round((performance.now() - t0) * 10) / 10;

export async function checkExists(symbol: string, kind: string | null, language: string | null): Promise<Rec> {
  const t0 = performance.now();
  if (!symbol || typeof symbol !== "string")
    return { error: "symbol must be a non-empty string", exists: null };
  const lang = language || pickLanguageForWorkspace(resolveWorkspaceRoot());
  if (!lang)
    return { error: "No language detected (no LSP server available on PATH for this workspace)", exists: null, hint: "Install one of: pyright, typescript-language-server, gopls, rust-analyzer" };
  const resp = await workspaceSymbols(lang, symbol, Infinity);
  if ("error" in resp)
    return { ...resp, exists: null, elapsed_ms: ms(t0) };
  let matches: Rec[] = resp["result"];
  if (kind) {
    const k = kind.toLowerCase();
    const want = Object.hasOwn(KIND, k) ? KIND[k] : undefined;
    if (want !== undefined)
      matches = matches.filter((m) => m["kind"] === want);
  }
  matches = matches.slice(0, 20);
  return { exists: matches.length > 0, matches: matches.length, samples: matches.slice(0, 5).map((m) => ({ name: m["name"], kind: m["kind"], location: m["location"]?.["uri"] })), language: lang, elapsed_ms: ms(t0) };
}

export async function getDiagnostics(file: string): Promise<Rec> {
  const t0 = performance.now();
  const abs = resolve(file);
  if (!existsSync(abs) || !statSync(abs).isFile())
    return { error: `File not found: ${file}` };
  const language = suffixToLanguage(abs);
  if (language === null)
    return { error: `Unsupported file type: ${file}` };
  const client = await getOrSpawnClient(language);
  if (client === null)
    return { error: `No LSP detected for language: ${language}`, hint: `Install the language server for ${language}` };
  const uri = pathToUri(abs);
  client.didOpen(abs);
  client.resync();
  // Servers publish asynchronously: poll up to 1 s for this file's set. No publish means unknown, never a clean file.
  let diagnostics: Rec[] | null = null;
  for (let i = 0; i < 20; i++) {
    const d = client.pendingDiagnostics.get(uri);
    if (d) {
      diagnostics = [...d];
      break;
    }
    await sleep(50);
  }
  if (diagnostics === null)
    return { error: `The language server published no diagnostics for ${file} within 1 s`, language };
  return { diagnostics: diagnostics.slice(0, 50), count_errors: diagnostics.filter((d) => d["severity"] === 1).length, count_warnings: diagnostics.filter((d) => d["severity"] === 2).length, language, elapsed_ms: ms(t0) };
}

export async function workspaceSymbolsTool(query: string, limit: number, language: string | null): Promise<Rec> {
  const t0 = performance.now();
  if (typeof query !== "string")
    return { error: "query must be a string" };
  const cap = Math.max(1, Math.min(Math.trunc(limit || 20), 100));
  const lang = language || pickLanguageForWorkspace(resolveWorkspaceRoot());
  if (!lang)
    return { error: "No language detected for workspace", hint: "Install pyright, typescript-language-server, gopls, or rust-analyzer" };
  const resp = await workspaceSymbols(lang, query, cap);
  if ("error" in resp)
    return { ...resp, elapsed_ms: ms(t0) };
  const result: Rec[] = resp["result"];
  return { matches: result.map((m) => ({ name: m["name"], kind: m["kind"], container: m["containerName"], location: m["location"] })), count: result.length, language: lang, elapsed_ms: ms(t0) };
}

export async function findDefinitionByName(symbol: string, language: string | null): Promise<Rec> {
  const t0 = performance.now();
  if (!symbol || typeof symbol !== "string")
    return { error: "symbol must be a non-empty string", location: null };
  const lang = language || pickLanguageForWorkspace(resolveWorkspaceRoot());
  if (!lang)
    return { error: "No language detected for workspace", location: null };
  const resp = await workspaceSymbols(lang, symbol, 5);
  if ("error" in resp)
    return { ...resp, location: null, elapsed_ms: ms(t0) };
  const first: Rec | undefined = resp["result"][0];
  return first ? { location: first["location"], name: first["name"], kind: first["kind"], language: lang, elapsed_ms: ms(t0) } : { location: null, name: null, language: lang, elapsed_ms: ms(t0) };
}

// ---- One-shot modes: the quality-gate artifact, and a symbol probe ----
const DIAG_ARTIFACT = join("quality", "lsp-diagnostics.json");

/** The files changed this iteration: HEAD~1..HEAD, else the staged diff, else every tracked file. An empty successful HEAD~1 diff is honored as "no changes". */
function changedFiles(root: string): string[] {
  const tryGit = (args: string[]): string | null => {
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 30000 });
    return r.status === 0 ? r.stdout : null;
  };
  let raw = tryGit(["diff", "--name-only", "HEAD~1", "HEAD"]);
  if (raw === null) {
    const cached = tryGit(["diff", "--name-only", "--cached"]);
    if (cached !== null && cached.trim())
      raw = cached;
    else {
      const ls = tryGit(["ls-files"]);
      raw = ls !== null && ls.trim() ? ls : "";
    }
  }
  return raw.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** Query LSP diagnostics for each changed file with a detected server and write the gate artifact. When there is nothing real to measure (no server, no file
 *  mapped to one, no file that answered) no artifact is written and a stale one is removed, so the gate says "did not run" instead of a clean verdict. */
export async function writeDiagnosticsArtifact(root: string = process.cwd(), lokiDir: string = process.env["LOKI_DIR"] || join(process.cwd(), ".loki")): Promise<Rec> {
  const artifact = join(lokiDir, DIAG_ARTIFACT);
  const stale = (): void => { try {
    rmSync(artifact, { force: true });
  }
  catch { /* fine */ } };
  const have = detectLsps();
  if (!Object.keys(have).length) {
    stale();
    return { measured: false, reason: "no-language-server-on-path", wrote_artifact: false };
  }
  const targets = changedFiles(root).map((rel) => (isAbsolute(rel) ? rel : join(root, rel))).filter((p) => { try {
    return statSync(p).isFile();
  }
  catch {
    return false;
  } }).filter((p) => {
    const l = suffixToLanguage(p);
    return l !== null && serverFor(l, have) in have;
  });
  if (!targets.length) {
    stale();
    return { measured: false, reason: "no-changed-file-with-detected-server", wrote_artifact: false, detected: Object.keys(have).sort() };
  }
  const all: Rec[] = [];
  let queried = 0, unanswered = 0;
  for (const p of targets) {
    const r = await getDiagnostics(p);
    if ("error" in r) {
      unanswered += 1;
      continue; // a server that failed on this file is skipped, never counted clean
    }
    queried += 1;
    for (const d of r["diagnostics"] ?? [])
      if (Number.isInteger(d["severity"]))
        all.push({ file: p, severity: d["severity"], message: String(d["message"] ?? "") });
  }
  if (!queried) {
    stale();
    return { measured: false, reason: "no-file-yielded-diagnostics", wrote_artifact: false, detected: Object.keys(have).sort() };
  }
  all.sort((a, b) => (a["file"] < b["file"] ? -1 : a["file"] > b["file"] ? 1 : a["severity"] - b["severity"] || (a["message"] < b["message"] ? -1 : a["message"] > b["message"] ? 1 : 0)));
  const countErrors = all.filter((d) => d["severity"] === 1).length;
  const countWarnings = all.filter((d) => d["severity"] === 2).length;
  if (unanswered && !countErrors) {
    stale(); // no error among the files that answered says nothing about the ones that did not
    return { measured: false, reason: "some-files-yielded-no-diagnostics", wrote_artifact: false, detected: Object.keys(have).sort() };
  }
  mkdirSync(dirname(artifact), { recursive: true });
  const tmp = `${artifact}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify({ count_errors: countErrors, count_warnings: countWarnings, diagnostics: all }, null, 2)}\n`);
  renameSync(tmp, artifact);
  return { measured: true, wrote_artifact: true, path: artifact, files_queried: queried, count_errors: countErrors, count_warnings: countWarnings };
}

/** For each symbol, true or false from the workspace's language server, null when none was reachable. available is false when no answer came at all. */
export async function checkSymbols(symbols: readonly string[], root: string): Promise<Rec> {
  const results: Record<string, boolean | null> = {};
  let available = false;
  const here = process.cwd();
  try {
    try {
      if (statSync(root).isDirectory())
        process.chdir(root);
    }
    catch { /* judged where we are */ }
    for (const s of symbols) {
      const r = await checkExists(s, null, null);
      results[s] = r["exists"] ?? null;
      if (r["exists"] !== null && r["exists"] !== undefined)
        available = true;
    }
  }
  finally {
    await cleanupAllClients();
    process.chdir(here);
  }
  return { available, results };
}

// ---- The seven tools ----
const pos = [
  { name: "file", type: "string", required: true, description: "Absolute or cwd-relative path to the source file" },
  { name: "line", type: "integer", required: true, description: "0-indexed line number (LSP convention)" },
  { name: "character", type: "integer", required: true, description: "0-indexed character offset within the line" },
] as const;
const tool = (name: string, description: string, params: ToolDef["params"], run: ToolDef["run"]): ToolDef => ({ name, description, params, run, trusted: true });
export const LSP_TOOLS: readonly ToolDef[] = [
  tool("lsp_find_references", "Find references to the symbol at the given file / line / character.\nUse it to see every place a symbol at a known file, line and character is used, for example before renaming it. Do not use it to jump to the definition (use lsp_go_to_definition) or when you only know the name (use lsp_workspace_symbols first).\nSuccess: {\"result\": [...], \"language\": ...}. Error: {\"error\": \"...\"}.", [...pos, { name: "include_declaration", type: "boolean", default: false, description: "If true, include the symbol declaration in results" }], (a) => dispatchLsp(String(a["file"]), Number(a["line"]), Number(a["character"]), "textDocument/references", { context: { includeDeclaration: Boolean(a["include_declaration"]) } })),
  tool("lsp_go_to_definition", "Resolve the definition location for the symbol at file / line / character.\nUse it when you have a file position and want the file and line where that symbol is defined. Do not use it when you only have a name (use lsp_find_definition_by_name) or want usages (use lsp_find_references). Returns `result` (LSP Location, Location[] or LocationLink[]) or `error`.", pos, (a) => dispatchLsp(String(a["file"]), Number(a["line"]), Number(a["character"]), "textDocument/definition")),
  tool("lsp_symbol_at_position", "Return the hover / symbol info at the given file / line / character (LSP textDocument/hover: a MarkupContent plus an optional range).\nUse it to read the type and documentation of the symbol at a known position without opening its definition. Do not use it to locate the definition (use lsp_go_to_definition) or to check that a name exists (use lsp_check_exists).", pos, (a) => dispatchLsp(String(a["file"]), Number(a["line"]), Number(a["character"]), "textDocument/hover")),
  tool("lsp_check_exists", "Cheap existence check for a symbol in the current workspace.\nCall it before writing a reference to a symbol you have not read, because it answers quickly and is cheap. Do not use it to find where the symbol lives (use lsp_find_definition_by_name) or to search by concept (use lsp_workspace_symbols). If it says false, resolve the name with find, grep or read before writing the call.\nReturns {\"exists\": bool, \"matches\": N, \"samples\": [...], \"language\": \"...\", \"elapsed_ms\": float}; with no language server {\"error\": \"...\", \"exists\": null}.", [{ name: "symbol", type: "string", required: true, description: "Symbol name to look for (substring match per LSP spec)" }, { name: "kind", type: "string", nullable: true, description: "Optional filter: function, class, method, variable, etc." }, { name: "language", type: "string", nullable: true, description: "Optional language override; detected from workspace markers (package.json, requirements.txt, etc.) otherwise" }], (a) => checkExists(String(a["symbol"]), a["kind"] as string | null, a["language"] as string | null)),
  tool("lsp_get_diagnostics", "Return current LSP diagnostics (errors and warnings) for a file.\nCall it after editing a file to see new errors and warnings before the next iteration. Do not use it to look up symbols (use lsp_check_exists or lsp_workspace_symbols); it reports problems in one file only. It opens the file (or re-syncs it if edited since first open) and waits up to 1 second for the server to publish.\nReturns {\"diagnostics\": [{severity, message, range, source}, ...], \"count_errors\": N, \"count_warnings\": M, \"language\": \"...\", \"elapsed_ms\": float}.", [{ name: "file", type: "string", required: true, description: "Absolute or cwd-relative path to the source file" }], (a) => getDiagnostics(String(a["file"]))),
  tool("lsp_workspace_symbols", "Fuzzy-search symbols across the entire workspace.\nUse it when you know the concept but not the identifier. Do not use it to verify a single known name (use lsp_check_exists) or to get one definition location (use lsp_find_definition_by_name).\nReturns {\"matches\": [...], \"count\": N, \"language\": \"...\", \"elapsed_ms\": float}.", [{ name: "query", type: "string", required: true, description: "Symbol query (substring or fuzzy per the language server)" }, { name: "limit", type: "integer", default: 20, description: "Max results to return (default 20, hard cap 100)" }, { name: "language", type: "string", nullable: true, description: "Optional language override" }], (a) => workspaceSymbolsTool(String(a["query"]), Number(a["limit"]), a["language"] as string | null)),
  tool("lsp_find_definition_by_name", "Find where a named symbol is defined, without needing a file position upfront. Runs workspace/symbol then returns the first result's location.\nUse it when you know the symbol name but have no file position. Do not use it when you already have a position (use lsp_go_to_definition) or only a fuzzy concept (use lsp_workspace_symbols).\nReturns {\"location\": {uri, range} | null, \"name\": str | null, \"language\": \"...\", \"elapsed_ms\": float}.", [{ name: "symbol", type: "string", required: true, description: "Symbol name to find" }, { name: "language", type: "string", nullable: true, description: "Optional language override" }], (a) => findDefinitionByName(String(a["symbol"]), a["language"] as string | null)),
];
